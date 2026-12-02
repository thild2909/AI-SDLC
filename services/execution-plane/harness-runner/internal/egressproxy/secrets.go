package egressproxy

import (
	"bytes"
	"context"
	"errors"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strings"
)

// SecretProvider resolves a binding's secret_ref for a tenant. Implementations never log secret values.
type SecretProvider interface {
	Secret(ctx context.Context, tenantID, ref string) (string, error)
}

// ErrNoSecret: the reference does not resolve.
var ErrNoSecret = errors.New("secret not found")

var secretRefRe = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`)

func envKey(s string) string {
	return strings.Map(func(r rune) rune {
		switch {
		case r >= 'a' && r <= 'z':
			return r - 'a' + 'A'
		case (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9'):
			return r
		}
		return '_'
	}, s)
}

// EnvSecrets (dev): MSN_EGRESS_SECRET_<TENANT>__<REF>, then MSN_EGRESS_SECRET_<REF> (upper-cased, [-.] → _).
type EnvSecrets struct {
	Prefix string                          // default MSN_EGRESS_SECRET_
	Lookup func(key string) (string, bool) // default os.LookupEnv
}

func (e EnvSecrets) Secret(_ context.Context, tenantID, ref string) (string, error) {
	if !secretRefRe.MatchString(ref) {
		return "", ErrNoSecret
	}
	p, look := e.Prefix, e.Lookup
	if p == "" {
		p = "MSN_EGRESS_SECRET_"
	}
	if look == nil {
		look = os.LookupEnv
	}
	if tenantID != "" {
		if v, ok := look(p + envKey(tenantID) + "__" + envKey(ref)); ok && v != "" {
			return v, nil
		}
	}
	if v, ok := look(p + envKey(ref)); ok && v != "" {
		return v, nil
	}
	return "", ErrNoSecret
}

// DirSecrets reads mounted secret files (Kubernetes Secret volume / Vault agent sink): <Dir>/<tenant>/<ref>, then
// <Dir>/<ref>. Trailing newlines are trimmed.
type DirSecrets struct{ Dir string }

func (d DirSecrets) Secret(_ context.Context, tenantID, ref string) (string, error) {
	if d.Dir == "" || !secretRefRe.MatchString(ref) {
		return "", ErrNoSecret
	}
	var paths []string
	if tenantID != "" && secretRefRe.MatchString(tenantID) {
		paths = append(paths, filepath.Join(d.Dir, tenantID, ref))
	}
	paths = append(paths, filepath.Join(d.Dir, ref))
	for _, p := range paths {
		f, err := os.Open(p)
		if err != nil {
			continue
		}
		b, err := io.ReadAll(io.LimitReader(f, 64<<10))
		_ = f.Close()
		if err == nil {
			if s := strings.TrimRight(string(b), "\r\n"); s != "" {
				return s, nil
			}
		}
	}
	return "", ErrNoSecret
}

// ChainSecrets tries providers in order.
type ChainSecrets []SecretProvider

func (c ChainSecrets) Secret(ctx context.Context, tenantID, ref string) (string, error) {
	for _, p := range c {
		if s, err := p.Secret(ctx, tenantID, ref); err == nil && s != "" {
			return s, nil
		}
	}
	return "", ErrNoSecret
}

// ---------------------------------------------------------------- response scrubbing

// Redacted replaces any secret echoed back by an upstream.
const Redacted = "[msn:redacted]"

// scrubString replaces every secret in s.
func scrubString(s string, secrets []string) string {
	for _, x := range secrets {
		if x != "" {
			s = strings.ReplaceAll(s, x, Redacted)
		}
	}
	return s
}

// scrubWriter streams w with every secret replaced. It holds back len(longest)-1 bytes so a secret split across
// writes is still caught; Close flushes the tail.
type scrubWriter struct {
	w       io.Writer
	secrets [][]byte
	keep    int
	buf     []byte
}

func newScrubWriter(w io.Writer, secrets []string) *scrubWriter {
	s := &scrubWriter{w: w}
	for _, x := range secrets {
		if x == "" {
			continue
		}
		s.secrets = append(s.secrets, []byte(x))
		if len(x)-1 > s.keep {
			s.keep = len(x) - 1
		}
	}
	return s
}

func (s *scrubWriter) Write(p []byte) (int, error) {
	s.buf = append(s.buf, p...)
	s.replace()
	if len(s.buf) > s.keep {
		n := len(s.buf) - s.keep
		if _, err := s.w.Write(s.buf[:n]); err != nil {
			return 0, err
		}
		s.buf = append(s.buf[:0], s.buf[n:]...)
	}
	return len(p), nil
}

func (s *scrubWriter) replace() {
	for _, x := range s.secrets {
		if bytes.Contains(s.buf, x) {
			s.buf = bytes.ReplaceAll(s.buf, x, []byte(Redacted))
		}
	}
}

func (s *scrubWriter) Close() error {
	s.replace()
	_, err := s.w.Write(s.buf)
	s.buf = nil
	return err
}
