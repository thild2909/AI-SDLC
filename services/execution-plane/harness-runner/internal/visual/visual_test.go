package visual

import (
	"bytes"
	"context"
	"image"
	"image/color"
	"image/png"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"
)

func pngOf(t *testing.T, w, h int, f func(x, y int) color.NRGBA) []byte {
	t.Helper()
	img := image.NewNRGBA(image.Rect(0, 0, w, h))
	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			img.SetNRGBA(x, y, f(x, y))
		}
	}
	var b bytes.Buffer
	if err := png.Encode(&b, img); err != nil {
		t.Fatal(err)
	}
	return b.Bytes()
}

var white = func(int, int) color.NRGBA { return color.NRGBA{255, 255, 255, 255} }

func TestCompare(t *testing.T) {
	base := pngOf(t, 100, 100, white)
	// identical
	d, err := Compare(base, base, Options{})
	if err != nil || !d.Passed || d.DiffPixels != 0 {
		t.Fatal(d, err)
	}
	// sub-tolerance noise is equal
	noisy := pngOf(t, 100, 100, func(x, y int) color.NRGBA { return color.NRGBA{250, 252, 255, 255} })
	if d, _ := Compare(base, noisy, Options{}); !d.Passed || d.DiffPixels != 0 {
		t.Fatal("noise counted", d.DiffPixels)
	}
	if d, _ := Compare(base, noisy, Options{PixelTolerance: -1}); d.DiffPixels != 10000 {
		t.Fatal("exact mode", d.DiffPixels)
	}
	// a 10x10 red box = 1% of pixels
	box := pngOf(t, 100, 100, func(x, y int) color.NRGBA {
		if x < 10 && y < 10 {
			return color.NRGBA{255, 0, 0, 255}
		}
		return white(x, y)
	})
	d, _ = Compare(base, box, Options{Threshold: 0.005, WantDiffImage: true})
	if d.Passed || d.DiffPixels != 100 || d.Ratio != 0.01 || len(d.DiffPNG) == 0 {
		t.Fatal(d.Passed, d.DiffPixels, d.Ratio)
	}
	if d, _ := Compare(base, box, Options{Threshold: 0.02}); !d.Passed {
		t.Fatal("within threshold")
	}
	// size change: extra rows count as differences
	taller := pngOf(t, 100, 110, white)
	d, _ = Compare(base, taller, Options{})
	if !d.SizeMismatch || d.DiffPixels != 1000 || d.TotalPixels != 11000 || d.Passed {
		t.Fatal(d)
	}
	if _, err := Compare([]byte("nope"), base, Options{}); err == nil {
		t.Fatal("garbage baseline accepted")
	}
	if _, err := Compare(base, base, Options{Threshold: 1.5}); err == nil {
		t.Fatal("bad threshold accepted")
	}
}

type memStore struct {
	mu sync.Mutex
	m  map[string][]byte
}

func (s *memStore) Get(_ context.Context, k string) ([]byte, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	b, ok := s.m[k]
	if !ok {
		return nil, ErrNoBaseline
	}
	return b, nil
}

func (s *memStore) Put(_ context.Context, k string, b []byte, _ string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.m == nil {
		s.m = map[string][]byte{}
	}
	s.m[k] = b
	return nil
}

func TestCheckNeverPassesWithoutComparison(t *testing.T) {
	ctx := context.Background()
	st := &memStore{}
	shot := pngOf(t, 50, 50, white)
	spec := Spec{TenantID: "t_acme", BaselineKey: "product-card", Threshold: 0.005}
	r := Check(ctx, st, spec, 390, shot)
	if r.Status != StatusNoBaseline || r.Passed != nil {
		t.Fatal("no baseline must be not_run", r)
	}
	spec.UpdateBaseline = true
	r = Check(ctx, st, spec, 390, shot)
	if r.Status != StatusBaselineCreated || r.Passed != nil || st.m["t_acme/product-card/390.png"] == nil {
		t.Fatal("baseline creation", r)
	}
	r = Check(ctx, st, spec, 390, shot)
	if r.Status != StatusPassed || r.Passed == nil || !*r.Passed || r.BaselineSHA256 != r.CurrentSHA256 {
		t.Fatal("identical", r)
	}
	changed := pngOf(t, 50, 50, func(x, y int) color.NRGBA { return color.NRGBA{0, 0, 0, 255} })
	r = Check(ctx, st, spec, 390, changed)
	if r.Status != StatusFailed || *r.Passed || r.DiffRef != "t_acme/product-card/390.diff.png" || st.m[r.DiffRef] == nil {
		t.Fatal("regression", r)
	}
	// baseline never overwritten by UpdateBaseline
	if !bytes.Equal(st.m["t_acme/product-card/390.png"], shot) {
		t.Fatal("baseline overwritten")
	}
	if r := Check(ctx, st, spec, 390, nil); r.Passed != nil || r.Status != StatusNotRun {
		t.Fatal("no screenshot", r)
	}
	if r := Check(ctx, nil, spec, 390, shot); r.Passed != nil {
		t.Fatal("no store", r)
	}
	bad := spec
	bad.BaselineKey = "../other-tenant/x"
	if r := Check(ctx, st, bad, 390, shot); r.Passed != nil {
		t.Fatal("traversal key", r)
	}
	// tenant isolation: another tenant does not see the baseline
	other := spec
	other.TenantID, other.UpdateBaseline = "t_other", false
	if r := Check(ctx, st, other, 390, shot); r.Status != StatusNoBaseline {
		t.Fatal("cross-tenant baseline", r)
	}
}

func TestHardCheck(t *testing.T) {
	tr, fa := true, false
	if HardCheck(nil) != nil {
		t.Fatal("empty")
	}
	if v := HardCheck([]Result{{Passed: &tr}, {Passed: &tr}}); v == nil || !*v {
		t.Fatal("all pass")
	}
	if v := HardCheck([]Result{{Passed: &tr}, {Passed: nil}}); v != nil {
		t.Fatal("not_run must not pass")
	}
	if v := HardCheck([]Result{{Passed: nil}, {Passed: &fa}}); v == nil || *v {
		t.Fatal("failure dominates")
	}
}

func TestFSStore(t *testing.T) {
	st := FSStore{Root: t.TempDir()}
	ctx := context.Background()
	if _, err := st.Get(ctx, "t/k/1.png"); err != ErrNoBaseline {
		t.Fatal(err)
	}
	if err := st.Put(ctx, "t/k/1.png", []byte("x"), ""); err != nil {
		t.Fatal(err)
	}
	if b, _ := st.Get(ctx, "t/k/1.png"); string(b) != "x" {
		t.Fatal(string(b))
	}
	if err := st.Put(ctx, "../escape", []byte("x"), ""); err == nil {
		t.Fatal("escape")
	}
}

func TestS3StoreSigV4(t *testing.T) {
	var mu sync.Mutex
	objs := map[string][]byte{}
	var auth, sha string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		auth, sha = r.Header.Get("Authorization"), r.Header.Get("X-Amz-Content-Sha256")
		switch r.Method {
		case http.MethodPut:
			b, _ := io.ReadAll(r.Body)
			objs[r.URL.Path] = b
		case http.MethodGet:
			b, ok := objs[r.URL.Path]
			if !ok {
				http.NotFound(w, r)
				return
			}
			_, _ = w.Write(b)
		}
	}))
	defer srv.Close()
	st := S3Store{Endpoint: srv.URL, Bucket: "msn-visual", Prefix: "baselines", AccessKey: "AKID", SecretKey: "secret",
		Now: func() time.Time { return time.Date(2026, 12, 1, 0, 0, 0, 0, time.UTC) }}
	ctx := context.Background()
	if _, err := st.Get(ctx, "t/k/390.png"); err != ErrNoBaseline {
		t.Fatal(err)
	}
	if err := st.Put(ctx, "t/k/390.png", []byte("png"), "image/png"); err != nil {
		t.Fatal(err)
	}
	if objs["/msn-visual/baselines/t/k/390.png"] == nil {
		t.Fatal("path-style key", objs)
	}
	if !strings.HasPrefix(auth, "AWS4-HMAC-SHA256 Credential=AKID/20261201/us-east-1/s3/aws4_request, SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date, Signature=") || sha == "" {
		t.Fatal(auth)
	}
	if b, err := st.Get(ctx, "t/k/390.png"); err != nil || string(b) != "png" {
		t.Fatal(b, err)
	}
}
