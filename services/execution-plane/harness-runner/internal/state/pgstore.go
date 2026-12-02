package state

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/canon"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/herr"
)

// PgStore persists state in PostgreSQL (db/postgres/migrations 0009 + 0015). Every access runs in a transaction with
// set_config('app.tenant_id', tenant, true) and SET LOCAL ROLE aeip_app, so RLS isolates tenants.
type PgStore struct {
	Pool *pgxpool.Pool
	// AppRole is the RLS role (default aeip_app).
	AppRole string
}

// NewPgStore connects a pool.
func NewPgStore(ctx context.Context, url string) (*PgStore, error) {
	cfg, err := pgxpool.ParseConfig(url)
	if err != nil {
		return nil, err
	}
	// Fail fast instead of hanging a session: without a connect timeout a dial to an unresponsive server (paused
	// container / dead host behind a TCP-accepting proxy) only ends when the caller's long-lived context does.
	if cfg.ConnConfig.ConnectTimeout == 0 { // connect_timeout in the URL wins
		cfg.ConnConfig.ConnectTimeout = 5 * time.Second
	}
	if cfg.HealthCheckPeriod == 0 || cfg.HealthCheckPeriod > 30*time.Second {
		cfg.HealthCheckPeriod = 30 * time.Second
	}
	pool, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		return nil, err
	}
	return &PgStore{Pool: pool, AppRole: "aeip_app"}, nil
}

// Close closes the pool.
func (p *PgStore) Close() { p.Pool.Close() }

// Ping checks connectivity (readiness).
func (p *PgStore) Ping(ctx context.Context) error { return p.Pool.Ping(ctx) }

// WithTenant runs fn in a tenant-scoped RLS transaction.
func (p *PgStore) WithTenant(ctx context.Context, tenantID string, fn func(pgx.Tx) error) error {
	if tenantID == "" {
		return herr.New(herr.BadInput, "tenant_id is required")
	}
	tx, err := p.Pool.BeginTx(ctx, pgx.TxOptions{})
	if err != nil {
		return herr.Wrap(herr.UpstreamTransient, err, "begin")
	}
	defer func() { _ = tx.Rollback(context.Background()) }()
	if _, err := tx.Exec(ctx, `SELECT set_config('app.tenant_id', $1, true)`, tenantID); err != nil {
		return err
	}
	role := p.AppRole
	if role == "" {
		role = "aeip_app"
	}
	if _, err := tx.Exec(ctx, `SET LOCAL ROLE `+pgx.Identifier{role}.Sanitize()); err != nil {
		return err
	}
	if err := fn(tx); err != nil {
		return err
	}
	return tx.Commit(ctx)
}

func fenceTx(ctx context.Context, tx pgx.Tx, tenant, task string, token int64) (int64, error) {
	var cur int64
	err := tx.QueryRow(ctx, `INSERT INTO exec.task_fences (tenant_id, task_id, fencing_token) VALUES ($1,$2,$3)
		ON CONFLICT (tenant_id, task_id) DO UPDATE SET fencing_token = GREATEST(exec.task_fences.fencing_token, EXCLUDED.fencing_token), updated_at = now()
		RETURNING fencing_token`, tenant, task, token).Scan(&cur)
	if err != nil {
		return 0, err
	}
	if cur > token {
		return cur, staleErr(token, cur, task)
	}
	return cur, nil
}

func (p *PgStore) ClaimFence(ctx context.Context, tenant, task string, token int64) (int64, error) {
	var cur int64
	err := p.WithTenant(ctx, tenant, func(tx pgx.Tx) error { var e error; cur, e = fenceTx(ctx, tx, tenant, task, token); return e })
	return cur, err
}

func (p *PgStore) AdvanceFence(ctx context.Context, tenant, task string, token int64) error {
	return p.WithTenant(ctx, tenant, func(tx pgx.Tx) error {
		var cur int64
		err := tx.QueryRow(ctx, `SELECT fencing_token FROM exec.task_fences WHERE tenant_id=$1 AND task_id=$2 FOR UPDATE`, tenant, task).Scan(&cur)
		if errors.Is(err, pgx.ErrNoRows) {
			_, err = tx.Exec(ctx, `INSERT INTO exec.task_fences (tenant_id, task_id, fencing_token) VALUES ($1,$2,$3)`, tenant, task, token)
			return err
		}
		if err != nil {
			return err
		}
		if token <= cur {
			return herr.New(herr.StaleFencingToken, "resume requires a fencing token greater than %d (got %d)", cur, token)
		}
		_, err = tx.Exec(ctx, `UPDATE exec.task_fences SET fencing_token=$3, updated_at=now() WHERE tenant_id=$1 AND task_id=$2`, tenant, task, token)
		return err
	})
}

func (p *PgStore) CurrentFence(ctx context.Context, tenant, task string) (int64, error) {
	var cur int64
	err := p.WithTenant(ctx, tenant, func(tx pgx.Tx) error {
		e := tx.QueryRow(ctx, `SELECT fencing_token FROM exec.task_fences WHERE tenant_id=$1 AND task_id=$2`, tenant, task).Scan(&cur)
		if errors.Is(e, pgx.ErrNoRows) {
			return nil
		}
		return e
	})
	return cur, err
}

const journalCols = `entry_id, tenant_id, task_id, agent_run_id, seq, kind, payload, fencing_token, idempotency_key, prev_hash, entry_hash, at`

func scanEntry(row pgx.Row) (JournalEntry, error) {
	var e JournalEntry
	var idem *string
	var payload []byte
	var seq int32
	if err := row.Scan(&e.EntryID, &e.TenantID, &e.TaskID, &e.AgentRunID, &seq, &e.Kind, &payload, &e.FencingToken, &idem, &e.PrevHash, &e.EntryHash, &e.At); err != nil {
		return e, err
	}
	e.Seq = int64(seq)
	cp, err := canon.Canonicalize(payload)
	if err != nil {
		return e, err
	}
	e.Payload = cp
	if idem != nil {
		e.IdempotencyKey = *idem
	}
	e.At = NormTime(e.At)
	return e, nil
}

func (p *PgStore) AppendJournal(ctx context.Context, a JournalAppend, token int64, at time.Time, entryID string) (JournalEntry, error) {
	payload, err := canon.Marshal(a.Payload)
	if err != nil {
		return JournalEntry{}, herr.Wrap(herr.BadInput, err, "journal payload")
	}
	var out JournalEntry
	err = p.WithTenant(ctx, a.TenantID, func(tx pgx.Tx) error {
		if _, err := fenceTx(ctx, tx, a.TenantID, a.TaskID, token); err != nil { // row lock serializes appends per task
			return err
		}
		if a.IdempotencyKey != "" {
			e, err := scanEntry(tx.QueryRow(ctx, `SELECT `+journalCols+` FROM exec.journal WHERE tenant_id=$1 AND task_id=$2 AND idempotency_key=$3`, a.TenantID, a.TaskID, a.IdempotencyKey))
			if err == nil {
				out = e
				return nil
			}
			if !errors.Is(err, pgx.ErrNoRows) {
				return err
			}
		}
		prev := GenesisHash
		var last int32
		err := tx.QueryRow(ctx, `SELECT seq, entry_hash FROM exec.journal WHERE tenant_id=$1 AND task_id=$2 ORDER BY seq DESC LIMIT 1`, a.TenantID, a.TaskID).Scan(&last, &prev)
		if err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return err
		}
		if errors.Is(err, pgx.ErrNoRows) {
			prev = GenesisHash
		}
		e := JournalEntry{EntryID: entryID, TenantID: a.TenantID, TaskID: a.TaskID, AgentRunID: a.AgentRunID, Seq: int64(last) + 1, Kind: a.Kind,
			Payload: payload, FencingToken: token, IdempotencyKey: a.IdempotencyKey, PrevHash: prev, At: NormTime(at)}
		if e.EntryHash, err = EntryHash(prev, e); err != nil {
			return err
		}
		var idem any
		if e.IdempotencyKey != "" {
			idem = e.IdempotencyKey
		}
		_, err = tx.Exec(ctx, `INSERT INTO exec.journal (`+journalCols+`) VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,$10,$11,$12)`,
			e.EntryID, e.TenantID, e.TaskID, e.AgentRunID, int32(e.Seq), e.Kind, string(e.Payload), e.FencingToken, idem, e.PrevHash, e.EntryHash, e.At)
		out = e
		return err
	})
	return out, err
}

func (p *PgStore) ReadJournal(ctx context.Context, tenant, task string, after int64) ([]JournalEntry, error) {
	var out []JournalEntry
	err := p.WithTenant(ctx, tenant, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `SELECT `+journalCols+` FROM exec.journal WHERE tenant_id=$1 AND task_id=$2 AND seq > $3 ORDER BY seq`, tenant, task, after)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			e, err := scanEntry(rows)
			if err != nil {
				return err
			}
			out = append(out, e)
		}
		return rows.Err()
	})
	return out, err
}

func (p *PgStore) UpsertRun(ctx context.Context, r AgentRun) error {
	reasons, _ := json.Marshal(r.RoutingReasons)
	return p.WithTenant(ctx, r.TenantID, func(tx pgx.Tx) error {
		_, err := tx.Exec(ctx, `INSERT INTO exec.agent_runs (agent_run_id, tenant_id, task_id, adapter, adapter_version, harness_version, model, model_tier, routing_reasons,
			sandbox_attestation, context_digest, contract_hash, status, tokens_in, tokens_out, usd, started_at, ended_at)
			VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,$11,$12,$13,$14,$15,$16,$17,$18)
			ON CONFLICT (agent_run_id) DO UPDATE SET model=EXCLUDED.model, model_tier=EXCLUDED.model_tier, routing_reasons=EXCLUDED.routing_reasons,
			  sandbox_attestation=EXCLUDED.sandbox_attestation, context_digest=EXCLUDED.context_digest, status=EXCLUDED.status, tokens_in=EXCLUDED.tokens_in,
			  tokens_out=EXCLUDED.tokens_out, usd=EXCLUDED.usd, ended_at=EXCLUDED.ended_at`,
			r.AgentRunID, r.TenantID, r.TaskID, r.Adapter, r.AdapterVersion, r.HarnessVersion, r.Model, r.ModelTier, string(reasons),
			r.SandboxAttestation, nullStr(r.ContextDigest), r.ContractHash, r.Status, r.TokensIn, r.TokensOut, r.USD, NormTime(r.StartedAt), r.EndedAt)
		return mapPgErr(err)
	})
}

func (p *PgStore) GetRun(ctx context.Context, tenant, id string) (*AgentRun, error) {
	var out *AgentRun
	err := p.WithTenant(ctx, tenant, func(tx pgx.Tx) error {
		var r AgentRun
		var reasons []byte
		var cd *string
		err := tx.QueryRow(ctx, `SELECT agent_run_id, tenant_id, task_id, adapter, adapter_version, harness_version, model, model_tier, routing_reasons,
			sandbox_attestation, context_digest, contract_hash, status, tokens_in, tokens_out, usd::float8, started_at, ended_at FROM exec.agent_runs WHERE agent_run_id=$1`, id).
			Scan(&r.AgentRunID, &r.TenantID, &r.TaskID, &r.Adapter, &r.AdapterVersion, &r.HarnessVersion, &r.Model, &r.ModelTier, &reasons,
				&r.SandboxAttestation, &cd, &r.ContractHash, &r.Status, &r.TokensIn, &r.TokensOut, &r.USD, &r.StartedAt, &r.EndedAt)
		if errors.Is(err, pgx.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		_ = json.Unmarshal(reasons, &r.RoutingReasons)
		if cd != nil {
			r.ContextDigest = *cd
		}
		out = &r
		return nil
	})
	return out, err
}

func (p *PgStore) RecordToolInvocation(ctx context.Context, r ToolInvocation, task string, token int64) error {
	var attempts any
	if r.Attempts != nil {
		b, _ := json.Marshal(r.Attempts)
		attempts = string(b)
	}
	return p.WithTenant(ctx, r.TenantID, func(tx pgx.Tx) error {
		if _, err := fenceTx(ctx, tx, r.TenantID, task, token); err != nil {
			return err
		}
		var lat any
		if r.LatencyMs > 0 {
			lat = r.LatencyMs
		}
		_, err := tx.Exec(ctx, `INSERT INTO exec.tool_invocations (tool_call_id, tenant_id, agent_run_id, tool_id, capability, backend, side_effect_class, input_hash, output_ref,
			status, error_code, retryable, attempts, latency_ms, policy_decision_id, fencing_token, created_at)
			VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb,$14,$15,$16,$17)
			ON CONFLICT (tool_call_id) DO UPDATE SET backend=EXCLUDED.backend, output_ref=EXCLUDED.output_ref, status=EXCLUDED.status, error_code=EXCLUDED.error_code,
			  retryable=EXCLUDED.retryable, attempts=EXCLUDED.attempts, latency_ms=EXCLUDED.latency_ms, policy_decision_id=EXCLUDED.policy_decision_id, fencing_token=EXCLUDED.fencing_token`,
			r.ToolCallID, r.TenantID, r.AgentRunID, r.ToolID, r.Capability, nullStr(r.Backend), r.SideEffectClass, r.InputHash, nullStr(r.OutputRef),
			r.Status, nullStr(r.ErrorCode), r.Retryable, attempts, lat, nullStr(r.PolicyDecisionID), token, NormTime(r.CreatedAt))
		return mapPgErr(err)
	})
}

func (p *PgStore) ListToolInvocations(ctx context.Context, tenant, run string) ([]ToolInvocation, error) {
	var out []ToolInvocation
	err := p.WithTenant(ctx, tenant, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `SELECT tool_call_id, tenant_id, agent_run_id, tool_id, capability, coalesce(backend,''), side_effect_class, input_hash, coalesce(output_ref,''),
			status, coalesce(error_code,''), retryable, coalesce(latency_ms,0), coalesce(policy_decision_id,''), fencing_token, created_at
			FROM exec.tool_invocations WHERE agent_run_id=$1 ORDER BY created_at, tool_call_id`, run)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			var t ToolInvocation
			var lat int32
			if err := rows.Scan(&t.ToolCallID, &t.TenantID, &t.AgentRunID, &t.ToolID, &t.Capability, &t.Backend, &t.SideEffectClass, &t.InputHash, &t.OutputRef,
				&t.Status, &t.ErrorCode, &t.Retryable, &lat, &t.PolicyDecisionID, &t.FencingToken, &t.CreatedAt); err != nil {
				return err
			}
			t.LatencyMs = int(lat)
			out = append(out, t)
		}
		return rows.Err()
	})
	return out, err
}

const cpCols = `checkpoint_id, tenant_id, task_id, coalesce(agent_run_id,''), sequence, kind, state_ref, workspace_fingerprint, journal_seq, fencing_token, state, created_at`

func scanCP(row pgx.Row) (Checkpoint, error) {
	var c Checkpoint
	var seq, js int32
	var st []byte
	err := row.Scan(&c.CheckpointID, &c.TenantID, &c.TaskID, &c.AgentRunID, &seq, &c.Kind, &c.StateRef, &c.WorkspaceFingerprint, &js, &c.FencingToken, &st, &c.CreatedAt)
	c.Sequence, c.JournalSeq, c.State = int(seq), int64(js), st
	return c, err
}

func (p *PgStore) SaveCheckpoint(ctx context.Context, cp Checkpoint, token int64) error {
	return p.WithTenant(ctx, cp.TenantID, func(tx pgx.Tx) error {
		if _, err := fenceTx(ctx, tx, cp.TenantID, cp.TaskID, token); err != nil {
			return err
		}
		_, err := tx.Exec(ctx, `INSERT INTO exec.checkpoints (checkpoint_id, tenant_id, task_id, agent_run_id, sequence, kind, state_ref, workspace_fingerprint, journal_seq, fencing_token, state, created_at)
			VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12)`,
			cp.CheckpointID, cp.TenantID, cp.TaskID, nullStr(cp.AgentRunID), int32(cp.Sequence), cp.Kind, cp.StateRef, cp.WorkspaceFingerprint, int32(cp.JournalSeq), token, string(cp.State), NormTime(cp.CreatedAt))
		return mapPgErr(err)
	})
}

func (p *PgStore) oneCP(ctx context.Context, tenant, q string, args ...any) (*Checkpoint, error) {
	var out *Checkpoint
	err := p.WithTenant(ctx, tenant, func(tx pgx.Tx) error {
		c, err := scanCP(tx.QueryRow(ctx, q, args...))
		if errors.Is(err, pgx.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		out = &c
		return nil
	})
	return out, err
}

func (p *PgStore) LatestCheckpoint(ctx context.Context, tenant, task string) (*Checkpoint, error) {
	return p.oneCP(ctx, tenant, `SELECT `+cpCols+` FROM exec.checkpoints WHERE tenant_id=$1 AND task_id=$2 ORDER BY sequence DESC LIMIT 1`, tenant, task)
}

func (p *PgStore) GetCheckpoint(ctx context.Context, tenant, id string) (*Checkpoint, error) {
	return p.oneCP(ctx, tenant, `SELECT `+cpCols+` FROM exec.checkpoints WHERE checkpoint_id=$1`, id)
}

func (p *PgStore) ListCheckpoints(ctx context.Context, tenant, task string) ([]Checkpoint, error) {
	var out []Checkpoint
	err := p.WithTenant(ctx, tenant, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `SELECT `+cpCols+` FROM exec.checkpoints WHERE tenant_id=$1 AND task_id=$2 ORDER BY sequence`, tenant, task)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			c, err := scanCP(rows)
			if err != nil {
				return err
			}
			out = append(out, c)
		}
		return rows.Err()
	})
	return out, err
}

const seCols = `tenant_id, task_id, idempotency_key, agent_run_id, call_id, capability, side_effect_class, args_hash, coalesce(policy_decision_id,''), status, result, fencing_token, started_at, committed_at`

func scanSE(row pgx.Row) (SideEffect, error) {
	var s SideEffect
	var res []byte
	err := row.Scan(&s.TenantID, &s.TaskID, &s.IdempotencyKey, &s.AgentRunID, &s.CallID, &s.Capability, &s.SideEffectClass, &s.ArgsHash, &s.PolicyDecisionID,
		&s.Status, &res, &s.FencingToken, &s.StartedAt, &s.CommittedAt)
	if res != nil {
		s.Result = res
	}
	return s, err
}

func (p *PgStore) LedgerBegin(ctx context.Context, se SideEffect, token int64) (*SideEffect, error) {
	var out *SideEffect
	err := p.WithTenant(ctx, se.TenantID, func(tx pgx.Tx) error {
		if _, err := fenceTx(ctx, tx, se.TenantID, se.TaskID, token); err != nil {
			return err
		}
		_, err := tx.Exec(ctx, `INSERT INTO exec.side_effects (tenant_id, task_id, idempotency_key, agent_run_id, call_id, capability, side_effect_class, args_hash, policy_decision_id, status, fencing_token, started_at)
			VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'pending',$10,$11) ON CONFLICT (tenant_id, task_id, idempotency_key) DO NOTHING`,
			se.TenantID, se.TaskID, se.IdempotencyKey, se.AgentRunID, se.CallID, se.Capability, se.SideEffectClass, se.ArgsHash, nullStr(se.PolicyDecisionID), token, NormTime(se.StartedAt))
		if err != nil {
			return mapPgErr(err)
		}
		s, err := scanSE(tx.QueryRow(ctx, `SELECT `+seCols+` FROM exec.side_effects WHERE tenant_id=$1 AND task_id=$2 AND idempotency_key=$3`, se.TenantID, se.TaskID, se.IdempotencyKey))
		if err != nil {
			return err
		}
		out = &s
		return nil
	})
	return out, err
}

func (p *PgStore) LedgerFinish(ctx context.Context, tenant, task, key, status string, result json.RawMessage, at time.Time, token int64) error {
	return p.WithTenant(ctx, tenant, func(tx pgx.Tx) error {
		if _, err := fenceTx(ctx, tx, tenant, task, token); err != nil {
			return err
		}
		ct, err := tx.Exec(ctx, `UPDATE exec.side_effects SET status=$4, result=$5::jsonb, committed_at=$6, fencing_token=$7 WHERE tenant_id=$1 AND task_id=$2 AND idempotency_key=$3`,
			tenant, task, key, status, string(result), NormTime(at), token)
		if err != nil {
			return mapPgErr(err)
		}
		if ct.RowsAffected() == 0 {
			return herr.New(herr.NotFound, "side effect %s not in ledger", key)
		}
		return nil
	})
}

func (p *PgStore) LedgerGet(ctx context.Context, tenant, task, key string) (*SideEffect, error) {
	var out *SideEffect
	err := p.WithTenant(ctx, tenant, func(tx pgx.Tx) error {
		s, err := scanSE(tx.QueryRow(ctx, `SELECT `+seCols+` FROM exec.side_effects WHERE tenant_id=$1 AND task_id=$2 AND idempotency_key=$3`, tenant, task, key))
		if errors.Is(err, pgx.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		out = &s
		return nil
	})
	return out, err
}

func (p *PgStore) LedgerPending(ctx context.Context, tenant, task string) ([]SideEffect, error) {
	var out []SideEffect
	err := p.WithTenant(ctx, tenant, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `SELECT `+seCols+` FROM exec.side_effects WHERE tenant_id=$1 AND task_id=$2 AND status='pending' ORDER BY idempotency_key`, tenant, task)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			s, err := scanSE(rows)
			if err != nil {
				return err
			}
			out = append(out, s)
		}
		return rows.Err()
	})
	return out, err
}

const sessCols = `session_id, tenant_id, task_id, work_item_id, idempotency_key, fencing_token, state, adapter, sandbox_profile, contract, contract_hash,
	coalesce(agent_run_id,''), coalesce(last_checkpoint_id,''), outcome, coalesce(runner_id,''), created_at, updated_at`

func scanSess(row pgx.Row) (SessionRecord, error) {
	var s SessionRecord
	var contract, outcome []byte
	err := row.Scan(&s.SessionID, &s.TenantID, &s.TaskID, &s.WorkItemID, &s.IdempotencyKey, &s.FencingToken, &s.State, &s.Adapter, &s.SandboxProfile,
		&contract, &s.ContractHash, &s.AgentRunID, &s.LastCheckpointID, &outcome, &s.RunnerID, &s.CreatedAt, &s.UpdatedAt)
	s.Contract = contract
	if outcome != nil {
		s.Outcome = outcome
	}
	return s, err
}

func (p *PgStore) UpsertSession(ctx context.Context, s SessionRecord) error {
	var outcome any
	if len(s.Outcome) > 0 {
		outcome = string(s.Outcome)
	}
	return p.WithTenant(ctx, s.TenantID, func(tx pgx.Tx) error {
		_, err := tx.Exec(ctx, `INSERT INTO exec.harness_sessions (session_id, tenant_id, task_id, work_item_id, idempotency_key, fencing_token, state, adapter, sandbox_profile,
			contract, contract_hash, agent_run_id, last_checkpoint_id, outcome, runner_id, created_at, updated_at)
			VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11,$12,$13,$14::jsonb,$15,$16,$17)
			ON CONFLICT (session_id) DO UPDATE SET fencing_token=EXCLUDED.fencing_token, state=EXCLUDED.state, contract=EXCLUDED.contract, contract_hash=EXCLUDED.contract_hash,
			  agent_run_id=EXCLUDED.agent_run_id, last_checkpoint_id=EXCLUDED.last_checkpoint_id, outcome=EXCLUDED.outcome, runner_id=EXCLUDED.runner_id, updated_at=EXCLUDED.updated_at`,
			s.SessionID, s.TenantID, s.TaskID, s.WorkItemID, s.IdempotencyKey, s.FencingToken, s.State, s.Adapter, s.SandboxProfile,
			string(s.Contract), s.ContractHash, nullStr(s.AgentRunID), nullStr(s.LastCheckpointID), outcome, nullStr(s.RunnerID), NormTime(s.CreatedAt), NormTime(s.UpdatedAt))
		return mapPgErr(err)
	})
}

func (p *PgStore) oneSess(ctx context.Context, tenant, q string, args ...any) (*SessionRecord, error) {
	var out *SessionRecord
	err := p.WithTenant(ctx, tenant, func(tx pgx.Tx) error {
		s, err := scanSess(tx.QueryRow(ctx, q, args...))
		if errors.Is(err, pgx.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		out = &s
		return nil
	})
	return out, err
}

func (p *PgStore) GetSession(ctx context.Context, tenant, id string) (*SessionRecord, error) {
	return p.oneSess(ctx, tenant, `SELECT `+sessCols+` FROM exec.harness_sessions WHERE session_id=$1`, id)
}

func (p *PgStore) FindSessionByIdempotency(ctx context.Context, tenant, key string) (*SessionRecord, error) {
	return p.oneSess(ctx, tenant, `SELECT `+sessCols+` FROM exec.harness_sessions WHERE tenant_id=$1 AND idempotency_key=$2`, tenant, key)
}

func nullStr(s string) any {
	if s == "" {
		return nil
	}
	return s
}

func mapPgErr(err error) error {
	if err == nil {
		return nil
	}
	var pe *pgconn.PgError
	if errors.As(err, &pe) {
		switch pe.Code {
		case "23505":
			return herr.Wrap(herr.Conflict, err, "duplicate")
		case "23514":
			return herr.Wrap(herr.BadInput, err, "constraint violated")
		case "42501":
			return herr.Wrap(herr.PermissionDenied, err, "row-level security / privilege")
		}
	}
	return err
}
