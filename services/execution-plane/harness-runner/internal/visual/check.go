package visual

import (
	"context"
	"errors"
	"fmt"
)

// Spec asks for a visual regression check of one screenshot.
type Spec struct {
	TenantID       string
	CheckID        string // hard-check id (default "visual")
	BaselineKey    string // e.g. "product-card" ⇒ <tenant>/product-card/<viewport>.png
	Threshold      float64
	PixelTolerance int
	// UpdateBaseline stores the screenshot as the new baseline when none exists (never overwrites, never a pass).
	UpdateBaseline bool
}

// Check compares screenshot against the stored baseline and stores the diff image under
// <tenant>/<key>/<viewport>.diff.png. It never returns a pass without a comparison.
func Check(ctx context.Context, st Store, s Spec, viewport int, screenshot []byte) Result {
	if s.CheckID == "" {
		s.CheckID = "visual"
	}
	o := Options{Threshold: s.Threshold, PixelTolerance: s.PixelTolerance, WantDiffImage: true}
	if o.Threshold == 0 {
		o.Threshold = DefaultThreshold
	}
	r := Result{CheckID: s.CheckID, BaselineKey: s.BaselineKey, Viewport: viewport, Status: StatusNotRun, Threshold: o.Threshold, PixelTolerance: s.PixelTolerance}
	if r.PixelTolerance == 0 {
		r.PixelTolerance = DefaultPixelTolerance
	}
	path, err := BaselinePath(s.TenantID, s.BaselineKey, viewport)
	if err != nil {
		r.Message = err.Error()
		return r
	}
	if len(screenshot) == 0 {
		r.Message = "no screenshot captured"
		return r
	}
	r.CurrentSHA256 = SHA256(screenshot)
	if st == nil {
		r.Message = "no baseline store configured (MSN_HARNESS_VISUAL_BASELINES)"
		return r
	}
	base, err := st.Get(ctx, path)
	switch {
	case errors.Is(err, ErrNoBaseline):
		r.Status, r.Message = StatusNoBaseline, "no baseline at "+path
		if s.UpdateBaseline {
			if perr := st.Put(ctx, path, screenshot, "image/png"); perr != nil {
				r.Message = "baseline store failed: " + perr.Error()
				return r
			}
			r.Status, r.Message = StatusBaselineCreated, "baseline created at "+path+" (compare on the next run)"
		}
		return r
	case err != nil:
		r.Message = "baseline read failed: " + err.Error()
		return r
	}
	r.BaselineSHA256 = SHA256(base)
	d, err := Compare(base, screenshot, o)
	if err != nil {
		r.Message = err.Error()
		return r
	}
	r.DiffRatio, r.DiffPixels, r.TotalPixels, r.SizeMismatch = d.Ratio, d.DiffPixels, d.TotalPixels, d.SizeMismatch
	passed := d.Passed
	r.Passed = &passed
	if passed {
		r.Status = StatusPassed
	} else {
		r.Status = StatusFailed
		r.Message = fmt.Sprintf("%.4f%% of pixels differ (threshold %.4f%%)", d.Ratio*100, o.Threshold*100)
		if d.SizeMismatch {
			r.Message += fmt.Sprintf("; size %dx%d vs baseline %dx%d", d.Width, d.Height, d.BaselineWidth, d.BaselineHt)
		}
	}
	if len(d.DiffPNG) > 0 && !passed {
		dk := fmt.Sprintf("%s/%s/%d.diff.png", s.TenantID, s.BaselineKey, viewport)
		if err := st.Put(ctx, dk, d.DiffPNG, "image/png"); err == nil {
			r.DiffRef = dk
		}
	}
	return r
}
