package state

import (
	"context"
	"encoding/json"
	"errors"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/herr"
)

// Operator read models and resume requests (HarnessAdminService, migration 0020_harness_ops.sql).

// SessionFilter selects sessions of ONE tenant (the tenant is always a separate, mandatory argument).
type SessionFilter struct {
	States     []string
	TaskID     string
	WorkItemID string
	// Role is the TaskContract.role enum name (AGENT_ROLE_DEVELOPER …).
	Role    string
	Adapter string
	Limit   int
	Offset  int
}

// Resume request statuses.
const (
	RRPending    = "pending"
	RRHonoured   = "honoured"
	RRSuperseded = "superseded"
	RRCancelled  = "cancelled"
)

// ResumeRequest mirrors exec.harness_resume_requests.
type ResumeRequest struct {
	RequestID            string     `json:"request_id"`
	TenantID             string     `json:"tenant_id"`
	SessionID            string     `json:"session_id"`
	TaskID               string     `json:"task_id"`
	CheckpointID         string     `json:"checkpoint_id"`
	RequestedBy          string     `json:"requested_by"`
	Reason               string     `json:"reason"`
	Status               string     `json:"status"`
	HonouredFencingToken int64      `json:"honoured_fencing_token,omitempty"`
	Note                 string     `json:"note,omitempty"`
	CreatedAt            time.Time  `json:"created_at"`
	ResolvedAt           *time.Time `json:"resolved_at,omitempty"`
}

// AdminStore is implemented by every Store (MemStore, PgStore).
type AdminStore interface {
	// ListSessions returns sessions of tenantID, newest first, honouring Limit/Offset (Limit 0 = all).
	ListSessions(ctx context.Context, tenantID string, f SessionFilter) ([]SessionRecord, error)
	// SaveResumeRequest inserts or updates (by request_id) a resume request; a second pending request for the same
	// session is a CONFLICT.
	SaveResumeRequest(ctx context.Context, r ResumeRequest) error
	// ListResumeRequests returns the session's resume requests, newest first.
	ListResumeRequests(ctx context.Context, tenantID, sessionID string) ([]ResumeRequest, error)
}

func roleOf(contract json.RawMessage) string {
	var c struct {
		Role string `json:"role"`
	}
	_ = json.Unmarshal(contract, &c)
	return c.Role
}

func matchSession(s SessionRecord, f SessionFilter) bool {
	if len(f.States) > 0 {
		ok := false
		for _, st := range f.States {
			if st == s.State {
				ok = true
				break
			}
		}
		if !ok {
			return false
		}
	}
	if f.TaskID != "" && s.TaskID != f.TaskID {
		return false
	}
	if f.WorkItemID != "" && s.WorkItemID != f.WorkItemID {
		return false
	}
	if f.Adapter != "" && s.Adapter != f.Adapter {
		return false
	}
	if f.Role != "" && roleOf(s.Contract) != f.Role {
		return false
	}
	return true
}

// ---------------------------------------------------------------- MemStore

func (m *MemStore) ListSessions(_ context.Context, tenant string, f SessionFilter) ([]SessionRecord, error) {
	if tenant == "" {
		return nil, herr.New(herr.BadInput, "tenant_id is required")
	}
	m.mu.Lock()
	var out []SessionRecord
	for _, s := range m.sessions {
		if s.TenantID == tenant && matchSession(s, f) {
			out = append(out, s)
		}
	}
	m.mu.Unlock()
	sort.Slice(out, func(i, j int) bool {
		if !out[i].CreatedAt.Equal(out[j].CreatedAt) {
			return out[i].CreatedAt.After(out[j].CreatedAt)
		}
		return out[i].SessionID > out[j].SessionID
	})
	if f.Offset > 0 {
		if f.Offset >= len(out) {
			return nil, nil
		}
		out = out[f.Offset:]
	}
	if f.Limit > 0 && len(out) > f.Limit {
		out = out[:f.Limit]
	}
	return out, nil
}

func (m *MemStore) SaveResumeRequest(_ context.Context, r ResumeRequest) error {
	if r.TenantID == "" || r.RequestID == "" {
		return herr.New(herr.BadInput, "tenant_id and request_id are required")
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.resumeReqs == nil {
		m.resumeReqs = map[string]ResumeRequest{}
	}
	if r.Status == RRPending {
		for _, x := range m.resumeReqs {
			if x.TenantID == r.TenantID && x.SessionID == r.SessionID && x.Status == RRPending && x.RequestID != r.RequestID {
				return herr.New(herr.Conflict, "session %s already has a pending resume request %s", r.SessionID, x.RequestID)
			}
		}
	}
	m.resumeReqs[k2(r.TenantID, r.RequestID)] = r
	return nil
}

func (m *MemStore) ListResumeRequests(_ context.Context, tenant, session string) ([]ResumeRequest, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	var out []ResumeRequest
	for _, r := range m.resumeReqs {
		if r.TenantID == tenant && r.SessionID == session {
			out = append(out, r)
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].CreatedAt.After(out[j].CreatedAt) })
	return out, nil
}

// ---------------------------------------------------------------- PgStore

func (p *PgStore) ListSessions(ctx context.Context, tenant string, f SessionFilter) ([]SessionRecord, error) {
	conds := []string{"tenant_id = $1"}
	args := []any{tenant}
	add := func(cond string, v any) {
		args = append(args, v)
		conds = append(conds, strings.ReplaceAll(cond, "?", "$"+strconv.Itoa(len(args))))
	}
	if len(f.States) > 0 {
		add("state = ANY(?)", f.States)
	}
	if f.TaskID != "" {
		add("task_id = ?", f.TaskID)
	}
	if f.WorkItemID != "" {
		add("work_item_id = ?", f.WorkItemID)
	}
	if f.Adapter != "" {
		add("adapter = ?", f.Adapter)
	}
	if f.Role != "" {
		add("contract->>'role' = ?", f.Role)
	}
	q := `SELECT ` + sessCols + ` FROM exec.harness_sessions WHERE ` + strings.Join(conds, " AND ") + ` ORDER BY created_at DESC, session_id DESC`
	if f.Limit > 0 {
		args = append(args, f.Limit)
		q += " LIMIT $" + strconv.Itoa(len(args))
	}
	if f.Offset > 0 {
		args = append(args, f.Offset)
		q += " OFFSET $" + strconv.Itoa(len(args))
	}
	var out []SessionRecord
	err := p.WithTenant(ctx, tenant, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, q, args...)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			s, err := scanSess(rows)
			if err != nil {
				return err
			}
			out = append(out, s)
		}
		return rows.Err()
	})
	return out, mapPgErr(err)
}

func (p *PgStore) SaveResumeRequest(ctx context.Context, r ResumeRequest) error {
	var resolved any
	if r.ResolvedAt != nil {
		resolved = NormTime(*r.ResolvedAt)
	}
	var tok any
	if r.HonouredFencingToken > 0 {
		tok = r.HonouredFencingToken
	}
	return p.WithTenant(ctx, r.TenantID, func(tx pgx.Tx) error {
		_, err := tx.Exec(ctx, `INSERT INTO exec.harness_resume_requests (request_id, tenant_id, session_id, task_id, checkpoint_id, requested_by, reason, status,
			honoured_fencing_token, note, created_at, resolved_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
			ON CONFLICT (request_id) DO UPDATE SET status = EXCLUDED.status, honoured_fencing_token = EXCLUDED.honoured_fencing_token,
			  note = EXCLUDED.note, resolved_at = EXCLUDED.resolved_at`,
			r.RequestID, r.TenantID, r.SessionID, r.TaskID, r.CheckpointID, r.RequestedBy, r.Reason, r.Status, tok, nullStr(r.Note), NormTime(r.CreatedAt), resolved)
		return mapPgErr(err)
	})
}

func (p *PgStore) ListResumeRequests(ctx context.Context, tenant, session string) ([]ResumeRequest, error) {
	var out []ResumeRequest
	err := p.WithTenant(ctx, tenant, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `SELECT request_id, tenant_id, session_id, task_id, checkpoint_id, requested_by, reason, status, coalesce(honoured_fencing_token,0),
			coalesce(note,''), created_at, resolved_at FROM exec.harness_resume_requests WHERE session_id = $1 ORDER BY created_at DESC, request_id DESC`, session)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			var r ResumeRequest
			if err := rows.Scan(&r.RequestID, &r.TenantID, &r.SessionID, &r.TaskID, &r.CheckpointID, &r.RequestedBy, &r.Reason, &r.Status, &r.HonouredFencingToken,
				&r.Note, &r.CreatedAt, &r.ResolvedAt); err != nil {
				return err
			}
			out = append(out, r)
		}
		return rows.Err()
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	return out, mapPgErr(err)
}
