// Package canon produces canonical JSON (sorted keys, normalized numbers, no HTML escaping, NUL-free strings)
// and sha256 digests over it. The encoding is stable across a PostgreSQL jsonb round-trip, so hash chains
// computed before an INSERT can be re-verified after a SELECT.
package canon

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"math"
	"sort"
	"strconv"
	"strings"
)

// Marshal returns the canonical JSON encoding of v (any value encodable by encoding/json).
func Marshal(v any) ([]byte, error) {
	raw, err := json.Marshal(v)
	if err != nil {
		return nil, err
	}
	return Canonicalize(raw)
}

// Canonicalize re-encodes arbitrary JSON bytes canonically.
func Canonicalize(raw []byte) ([]byte, error) {
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	var x any
	if err := dec.Decode(&x); err != nil {
		return nil, fmt.Errorf("canon: decode: %w", err)
	}
	var b bytes.Buffer
	if err := encode(&b, x); err != nil {
		return nil, err
	}
	return b.Bytes(), nil
}

// Normalize returns v as a generic JSON value (map[string]any / []any / json.Number / string / bool / nil)
// after canonicalization, i.e. what a reader gets back from storage.
func Normalize(v any) (any, error) {
	b, err := Marshal(v)
	if err != nil {
		return nil, err
	}
	dec := json.NewDecoder(bytes.NewReader(b))
	dec.UseNumber()
	var x any
	if err := dec.Decode(&x); err != nil {
		return nil, err
	}
	return x, nil
}

// MustMarshal panics on error (only for values known to be encodable).
func MustMarshal(v any) []byte {
	b, err := Marshal(v)
	if err != nil {
		panic(err)
	}
	return b
}

// SHA256Hex returns the lowercase hex sha256 of b.
func SHA256Hex(b []byte) string {
	s := sha256.Sum256(b)
	return hex.EncodeToString(s[:])
}

// Hash returns sha256(canonical JSON of v) as hex.
func Hash(v any) (string, error) {
	b, err := Marshal(v)
	if err != nil {
		return "", err
	}
	return SHA256Hex(b), nil
}

// MustHash is Hash that panics on encoding errors.
func MustHash(v any) string {
	h, err := Hash(v)
	if err != nil {
		panic(err)
	}
	return h
}

func encode(b *bytes.Buffer, v any) error {
	switch t := v.(type) {
	case nil:
		b.WriteString("null")
	case bool:
		if t {
			b.WriteString("true")
		} else {
			b.WriteString("false")
		}
	case json.Number:
		s, err := normalizeNumber(string(t))
		if err != nil {
			return err
		}
		b.WriteString(s)
	case string:
		encodeString(b, t)
	case []any:
		b.WriteByte('[')
		for i, e := range t {
			if i > 0 {
				b.WriteByte(',')
			}
			if err := encode(b, e); err != nil {
				return err
			}
		}
		b.WriteByte(']')
	case map[string]any:
		keys := make([]string, 0, len(t))
		for k := range t {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		b.WriteByte('{')
		for i, k := range keys {
			if i > 0 {
				b.WriteByte(',')
			}
			encodeString(b, k)
			b.WriteByte(':')
			if err := encode(b, t[k]); err != nil {
				return err
			}
		}
		b.WriteByte('}')
	default:
		return fmt.Errorf("canon: unexpected type %T", v)
	}
	return nil
}

// normalizeNumber: integer literals are kept verbatim; other numbers are printed in plain (non-exponent)
// shortest form, which is what PostgreSQL numeric/jsonb returns for them.
func normalizeNumber(s string) (string, error) {
	if !strings.ContainsAny(s, ".eE") {
		if s == "-0" {
			return "0", nil
		}
		return s, nil
	}
	f, err := strconv.ParseFloat(s, 64)
	if err != nil || math.IsInf(f, 0) || math.IsNaN(f) {
		return "", fmt.Errorf("canon: invalid number %q", s)
	}
	if f == math.Trunc(f) && math.Abs(f) < 1e15 {
		return strconv.FormatInt(int64(f), 10), nil
	}
	return strconv.FormatFloat(f, 'f', -1, 64), nil
}

func encodeString(b *bytes.Buffer, s string) {
	// jsonb cannot store U+0000: replace with U+FFFD before hashing so storage and hash agree.
	if strings.ContainsRune(s, 0) {
		s = strings.ReplaceAll(s, "\x00", "�")
	}
	s = strings.ToValidUTF8(s, "�")
	var tmp bytes.Buffer
	enc := json.NewEncoder(&tmp)
	enc.SetEscapeHTML(false)
	_ = enc.Encode(s)
	out := bytes.TrimRight(tmp.Bytes(), "\n")
	b.Write(out)
}
