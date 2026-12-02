// Package visual is screenshot regression checking (bench hard-check kind `visual_diff`, docs/11 §14.5): a pixel diff
// of a current screenshot against a stored baseline with a tolerance per pixel and a threshold on the fraction of
// differing pixels, baselines in object storage (S3) or a directory, and the evidence/result shape the grader reads.
//
// Invariant: no baseline, no screenshot or an undecodable image is NOT a pass (Passed == nil ⇒ not_run).
package visual

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"image"
	"image/color"
	"image/png"
	"math"
	"regexp"
	"strings"
)

// Defaults.
const (
	DefaultThreshold      = 0.001 // fraction of pixels allowed to differ
	DefaultPixelTolerance = 16    // max per-channel delta (0–255) still counted as equal (anti-aliasing / gamma noise)
	MaxPixels             = 40_000_000
)

// Options of one comparison.
type Options struct {
	Threshold      float64 // 0 ⇒ DefaultThreshold; must be in [0, 1)
	PixelTolerance int     // 0 ⇒ DefaultPixelTolerance; -1 ⇒ exact
	WantDiffImage  bool    // render a diff PNG (changed pixels red over a faded baseline)
}

// Diff is the comparison result.
type Diff struct {
	Width, Height             int // of the current image
	BaselineWidth, BaselineHt int
	DiffPixels, TotalPixels   int
	Ratio                     float64
	SizeMismatch              bool
	Passed                    bool
	DiffPNG                   []byte
}

func decode(b []byte, what string) (image.Image, error) {
	cfg, err := png.DecodeConfig(bytes.NewReader(b))
	if err != nil {
		return nil, fmt.Errorf("%s is not a PNG: %w", what, err)
	}
	if cfg.Width <= 0 || cfg.Height <= 0 || cfg.Width*cfg.Height > MaxPixels {
		return nil, fmt.Errorf("%s has unsupported dimensions %dx%d", what, cfg.Width, cfg.Height)
	}
	img, err := png.Decode(bytes.NewReader(b))
	if err != nil {
		return nil, fmt.Errorf("%s: %w", what, err)
	}
	return img, nil
}

func chanDelta(a, b uint32) int {
	d := int(a>>8) - int(b>>8)
	if d < 0 {
		return -d
	}
	return d
}

// Compare diffs current against baseline. Pixels outside the overlap of two differently sized images count as
// different (a layout that grew or shrank is a regression, not noise).
func Compare(baseline, current []byte, o Options) (Diff, error) {
	if o.Threshold == 0 {
		o.Threshold = DefaultThreshold
	}
	if o.Threshold < 0 || o.Threshold >= 1 || math.IsNaN(o.Threshold) {
		return Diff{}, fmt.Errorf("threshold %v outside [0, 1)", o.Threshold)
	}
	tol := o.PixelTolerance
	switch {
	case tol == 0:
		tol = DefaultPixelTolerance
	case tol < 0:
		tol = 0
	}
	bi, err := decode(baseline, "baseline")
	if err != nil {
		return Diff{}, err
	}
	ci, err := decode(current, "screenshot")
	if err != nil {
		return Diff{}, err
	}
	bb, cb := bi.Bounds(), ci.Bounds()
	w, h := max(bb.Dx(), cb.Dx()), max(bb.Dy(), cb.Dy())
	d := Diff{Width: cb.Dx(), Height: cb.Dy(), BaselineWidth: bb.Dx(), BaselineHt: bb.Dy(), TotalPixels: w * h,
		SizeMismatch: bb.Dx() != cb.Dx() || bb.Dy() != cb.Dy()}
	var out *image.NRGBA
	if o.WantDiffImage {
		out = image.NewNRGBA(image.Rect(0, 0, w, h))
	}
	red := color.NRGBA{R: 255, A: 255}
	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			inB := x < bb.Dx() && y < bb.Dy()
			inC := x < cb.Dx() && y < cb.Dy()
			differs := !inB || !inC
			var faded color.NRGBA
			if inB && inC {
				r1, g1, b1, a1 := bi.At(bb.Min.X+x, bb.Min.Y+y).RGBA()
				r2, g2, b2, a2 := ci.At(cb.Min.X+x, cb.Min.Y+y).RGBA()
				differs = chanDelta(r1, r2) > tol || chanDelta(g1, g2) > tol || chanDelta(b1, b2) > tol || chanDelta(a1, a2) > tol
				if out != nil {
					grey := uint8((r1>>8 + g1>>8 + b1>>8) / 3)
					faded = color.NRGBA{R: grey, G: grey, B: grey, A: 64}
				}
			}
			if differs {
				d.DiffPixels++
				if out != nil {
					out.SetNRGBA(x, y, red)
				}
			} else if out != nil {
				out.SetNRGBA(x, y, faded)
			}
		}
	}
	d.Ratio = float64(d.DiffPixels) / float64(d.TotalPixels)
	d.Passed = d.Ratio <= o.Threshold
	if out != nil {
		var buf bytes.Buffer
		if err := png.Encode(&buf, out); err == nil {
			d.DiffPNG = buf.Bytes()
		}
	}
	return d, nil
}

// ---------------------------------------------------------------- result shape (evidence kind visual_diff)

// Status of one viewport's visual check.
type Status string

const (
	StatusPassed          Status = "passed"
	StatusFailed          Status = "failed"
	StatusNoBaseline      Status = "no_baseline"      // nothing to compare against: not_run
	StatusBaselineCreated Status = "baseline_created" // baseline stored from this run: not_run (never a pass)
	StatusNotRun          Status = "not_run"          // no screenshot / undecodable / store error
)

// Result is one viewport's `visual_diff` result. Passed is nil unless a comparison ran (not_run ≠ passed).
type Result struct {
	CheckID        string  `json:"check_id"`
	BaselineKey    string  `json:"baseline_key"`
	Viewport       int     `json:"viewport"`
	Status         Status  `json:"status"`
	Passed         *bool   `json:"passed"`
	DiffRatio      float64 `json:"diff_ratio"`
	DiffPixels     int     `json:"diff_pixels"`
	TotalPixels    int     `json:"total_pixels"`
	Threshold      float64 `json:"threshold"`
	PixelTolerance int     `json:"pixel_tolerance"`
	SizeMismatch   bool    `json:"size_mismatch,omitempty"`
	CurrentSHA256  string  `json:"current_sha256,omitempty"`
	BaselineSHA256 string  `json:"baseline_sha256,omitempty"`
	DiffRef        string  `json:"diff_ref,omitempty"`
	Message        string  `json:"message,omitempty"`
}

// HardCheck folds per-viewport results into the grader's hard-check value (FixtureGradingRecord.hard_checks[id]):
// false if any viewport failed, nil if any did not run (or none exist), true only when every viewport passed.
func HardCheck(results []Result) *bool {
	if len(results) == 0 {
		return nil
	}
	allPass := true
	for _, r := range results {
		if r.Passed == nil {
			allPass = false
			continue
		}
		if !*r.Passed {
			f := false
			return &f
		}
	}
	if !allPass {
		return nil
	}
	t := true
	return &t
}

// SHA256 hex of b.
func SHA256(b []byte) string {
	s := sha256.Sum256(b)
	return hex.EncodeToString(s[:])
}

var keyRe = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,127}(/[A-Za-z0-9][A-Za-z0-9._-]{0,127}){0,7}$`)

// ErrNoBaseline is returned by stores when the baseline does not exist.
var ErrNoBaseline = errors.New("no baseline")

// BaselinePath is the tenant-scoped object key of a baseline: <tenant>/<key>/<viewport>.png.
func BaselinePath(tenantID, key string, viewport int) (string, error) {
	if !keyRe.MatchString(tenantID) || strings.Contains(tenantID, "/") {
		return "", fmt.Errorf("invalid tenant id")
	}
	if !keyRe.MatchString(key) || strings.Contains(key, "..") {
		return "", fmt.Errorf("invalid baseline key %q", key)
	}
	if viewport <= 0 || viewport > 100_000 {
		return "", fmt.Errorf("invalid viewport")
	}
	return fmt.Sprintf("%s/%s/%d.png", tenantID, key, viewport), nil
}

// ValidKey reports whether key is a usable baseline key.
func ValidKey(key string) bool { return keyRe.MatchString(key) && !strings.Contains(key, "..") }
