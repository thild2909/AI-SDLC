package visual

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// Store keeps baselines (and diff images) by object key.
type Store interface {
	Get(ctx context.Context, key string) ([]byte, error) // ErrNoBaseline when absent
	Put(ctx context.Context, key string, data []byte, contentType string) error
}

const maxObject = 32 << 20

// FSStore stores objects under Root (workspace / shared volume).
type FSStore struct{ Root string }

func (f FSStore) path(key string) (string, error) {
	if f.Root == "" || strings.Contains(key, "..") || strings.HasPrefix(key, "/") || strings.ContainsAny(key, "\\\x00:") {
		return "", fmt.Errorf("invalid object key %q", key)
	}
	return filepath.Join(f.Root, filepath.FromSlash(key)), nil
}

func (f FSStore) Get(_ context.Context, key string) ([]byte, error) {
	p, err := f.path(key)
	if err != nil {
		return nil, err
	}
	fh, err := os.Open(p)
	if errors.Is(err, os.ErrNotExist) {
		return nil, ErrNoBaseline
	}
	if err != nil {
		return nil, err
	}
	defer fh.Close()
	return io.ReadAll(io.LimitReader(fh, maxObject))
}

func (f FSStore) Put(_ context.Context, key string, data []byte, _ string) error {
	p, err := f.path(key)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		return err
	}
	tmp := p + ".tmp"
	if err := os.WriteFile(tmp, data, 0o644); err != nil {
		return err
	}
	return os.Rename(tmp, p)
}

// S3Store is a minimal S3 client (path-style, AWS SigV4) for baselines in object storage (SeaweedFS / MinIO / S3).
type S3Store struct {
	Endpoint  string // e.g. http://localhost:58333 or https://s3.eu-west-1.amazonaws.com
	Bucket    string
	Prefix    string // optional key prefix
	Region    string // default us-east-1
	AccessKey string
	SecretKey string
	Client    *http.Client
	Now       func() time.Time
}

func (s S3Store) objectURL(key string) (*url.URL, error) {
	if strings.Contains(key, "..") || strings.HasPrefix(key, "/") {
		return nil, fmt.Errorf("invalid object key %q", key)
	}
	u, err := url.Parse(strings.TrimRight(s.Endpoint, "/"))
	if err != nil || u.Host == "" {
		return nil, fmt.Errorf("invalid S3 endpoint %q", s.Endpoint)
	}
	full := strings.Trim(s.Prefix, "/")
	if full != "" {
		full += "/"
	}
	full += key
	u.Path = "/" + s.Bucket + "/" + full
	return u, nil
}

func (s S3Store) do(ctx context.Context, method, key string, body []byte, contentType string) (*http.Response, error) {
	u, err := s.objectURL(key)
	if err != nil {
		return nil, err
	}
	req, err := http.NewRequestWithContext(ctx, method, u.String(), bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	if contentType != "" {
		req.Header.Set("Content-Type", contentType)
	}
	if s.AccessKey != "" {
		now := time.Now
		if s.Now != nil {
			now = s.Now
		}
		signV4(req, body, s.AccessKey, s.SecretKey, s.region(), now().UTC())
	}
	c := s.Client
	if c == nil {
		c = &http.Client{Timeout: 30 * time.Second}
	}
	return c.Do(req)
}

func (s S3Store) region() string {
	if s.Region == "" {
		return "us-east-1"
	}
	return s.Region
}

func (s S3Store) Get(ctx context.Context, key string) ([]byte, error) {
	resp, err := s.do(ctx, http.MethodGet, key, nil, "")
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusNotFound {
		return nil, ErrNoBaseline
	}
	if resp.StatusCode/100 != 2 {
		return nil, fmt.Errorf("s3 GET %s: HTTP %d", key, resp.StatusCode)
	}
	return io.ReadAll(io.LimitReader(resp.Body, maxObject))
}

func (s S3Store) Put(ctx context.Context, key string, data []byte, contentType string) error {
	resp, err := s.do(ctx, http.MethodPut, key, data, contentType)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode/100 != 2 {
		b, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
		return fmt.Errorf("s3 PUT %s: HTTP %d: %s", key, resp.StatusCode, strings.TrimSpace(string(b)))
	}
	return nil
}

func hmacSHA(key []byte, s string) []byte {
	m := hmac.New(sha256.New, key)
	m.Write([]byte(s))
	return m.Sum(nil)
}

// signV4 signs req (header auth, unsigned query, payload hash in x-amz-content-sha256).
func signV4(req *http.Request, body []byte, ak, sk, region string, t time.Time) {
	amzDate := t.Format("20060102T150405Z")
	day := t.Format("20060102")
	ph := sha256.Sum256(body)
	payload := hex.EncodeToString(ph[:])
	req.Header.Set("X-Amz-Date", amzDate)
	req.Header.Set("X-Amz-Content-Sha256", payload)
	host := req.URL.Host
	signed := "host;x-amz-content-sha256;x-amz-date"
	canonHeaders := "host:" + host + "\nx-amz-content-sha256:" + payload + "\nx-amz-date:" + amzDate + "\n"
	if ct := req.Header.Get("Content-Type"); ct != "" {
		signed = "content-type;" + signed
		canonHeaders = "content-type:" + ct + "\n" + canonHeaders
	}
	canon := strings.Join([]string{req.Method, req.URL.EscapedPath(), req.URL.RawQuery, canonHeaders, signed, payload}, "\n")
	ch := sha256.Sum256([]byte(canon))
	scope := day + "/" + region + "/s3/aws4_request"
	sts := "AWS4-HMAC-SHA256\n" + amzDate + "\n" + scope + "\n" + hex.EncodeToString(ch[:])
	k := hmacSHA([]byte("AWS4"+sk), day)
	k = hmacSHA(k, region)
	k = hmacSHA(k, "s3")
	k = hmacSHA(k, "aws4_request")
	sig := hex.EncodeToString(hmacSHA(k, sts))
	req.Header.Set("Authorization", "AWS4-HMAC-SHA256 Credential="+ak+"/"+scope+", SignedHeaders="+signed+", Signature="+sig)
}

// StoreFromEnv configures the baseline store from MSN_HARNESS_VISUAL_BASELINES:
//
//	s3://<bucket>[/<prefix>]  with MSN_HARNESS_VISUAL_S3_ENDPOINT (default http://localhost:58333), AWS_REGION,
//	                          AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY (unset ⇒ unsigned, e.g. dev SeaweedFS)
//	file://<dir> or a plain directory path
//
// Empty ⇒ nil (visual checks report not_run).
func StoreFromEnv() (Store, error) {
	v := os.Getenv("MSN_HARNESS_VISUAL_BASELINES")
	if v == "" {
		return nil, nil
	}
	if rest, ok := strings.CutPrefix(v, "s3://"); ok {
		bucket, prefix, _ := strings.Cut(rest, "/")
		if bucket == "" {
			return nil, errors.New("MSN_HARNESS_VISUAL_BASELINES: s3://<bucket>[/<prefix>]")
		}
		ep := os.Getenv("MSN_HARNESS_VISUAL_S3_ENDPOINT")
		if ep == "" {
			ep = "http://localhost:58333"
		}
		return S3Store{Endpoint: ep, Bucket: bucket, Prefix: prefix, Region: os.Getenv("AWS_REGION"),
			AccessKey: os.Getenv("AWS_ACCESS_KEY_ID"), SecretKey: os.Getenv("AWS_SECRET_ACCESS_KEY")}, nil
	}
	return FSStore{Root: strings.TrimPrefix(v, "file://")}, nil
}
