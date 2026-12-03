-- 0063 Delete a project and everything it created (console Projects → Delete; platform ProjectService.purge).
--   core.purge_project(tenant, project) removes, in ONE transaction, every row the project owns in every module:
--   work items and their specs / workflows / tasks / runs, evidence, reviews, architecture, deployments, monitoring,
--   knowledge, memory, LLM usage and prompt logs, inbox, harness sessions, agent checkpoints, budgets, repositories…
--   KEPT on purpose: the tenant audit chain (events.event_log, chain_heads, audit_exports, idempotency_keys,
--   admin.audit_log, memory.audit_log). It is one hash chain per tenant: removing entries from its middle would make
--   the whole tenant's audit unverifiable. The platform appends a `project.purged` event after the purge.
--
--   Append-only tables (evidence, review files / comments / decisions, versions, baselines) still reject UPDATE /
--   DELETE from the application role. Their guard functions now let a DELETE through only inside this SECURITY DEFINER
--   function (msn.purge_project = the row's project, and current_user is not the application role).
--
--   Returns { counts: {table: rows}, orphanArtifacts: [s3 keys of deleted evidence.artifacts rows],
--   orphanBlobs: [sha256 of blobs nothing of the tenant references any more] }: the caller deletes those objects from
--   the blob store (BlobStore.delete) after COMMIT.

-- ---------------------------------------------------------------- guards: allow the purge's deletes
CREATE OR REPLACE FUNCTION public.msn_purging() RETURNS boolean LANGUAGE sql STABLE AS
$$ SELECT coalesce(current_setting('msn.purge_project', true), '') <> '' AND current_user <> 'aeip_app' $$;

CREATE OR REPLACE FUNCTION evidence.forbid_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' AND public.msn_purging() THEN RETURN OLD; END IF;
  RAISE EXCEPTION 'evidence.% is append-only (% rejected)', TG_TABLE_NAME, TG_OP USING ERRCODE = 'insufficient_privilege';
END $$;

CREATE OR REPLACE FUNCTION review.forbid_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' AND public.msn_purging() THEN RETURN OLD; END IF;
  RAISE EXCEPTION 'review.% is append-only (% rejected)', TG_TABLE_NAME, TG_OP USING ERRCODE = 'insufficient_privilege';
END $$;

CREATE OR REPLACE FUNCTION evidence.reject_version_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' AND public.msn_purging() THEN RETURN OLD; END IF;
  RAISE EXCEPTION '% is append-only (versions and baselines are immutable)', TG_TABLE_SCHEMA || '.' || TG_TABLE_NAME USING ERRCODE = 'insufficient_privilege';
END $$;

-- ---------------------------------------------------------------- the purge
CREATE OR REPLACE FUNCTION core.purge_project(p_tenant text, p_project text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public SET client_min_messages = warning AS $$
DECLARE
  counts jsonb := '{}'::jsonb;
  n bigint;
  orphans jsonb;
  blobs jsonb;
BEGIN
  IF p_tenant IS NULL OR p_project IS NULL OR p_tenant = '' OR p_project = '' THEN RAISE EXCEPTION 'tenant and project are required'; END IF;
  -- Called from a tenant transaction: never purge another tenant's project.
  IF public.aeip_tenant() IS DISTINCT FROM p_tenant THEN RAISE EXCEPTION 'purge_project: tenant mismatch' USING ERRCODE = '42501'; END IF;
  PERFORM 1 FROM core.projects WHERE tenant_id = p_tenant AND project_id = p_project FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'project % not found', p_project USING ERRCODE = 'no_data_found'; END IF;
  -- RLS (FORCE on some modules) keeps applying to the owner: scope it to the tenant; open the append-only guards.
  PERFORM set_config('app.tenant_id', p_tenant, true);
  PERFORM set_config('msn.purge_project', p_project, true);

  -- ── ids owned by the project ──
  DROP TABLE IF EXISTS _p_wi, _p_wf, _p_tk, _p_spec, _p_ar, _p_cs, _p_ev, _p_rel, _p_env, _p_dep, _p_inc, _p_doc, _p_adr, _p_fin, _p_appr, _p_hs, _p_inv, _p_mem, _p_ret, _p_ks, _p_ki, _p_node, _p_repo, _p_run, _p_thr, _p_runs, _p_sha, _p_blob;
  CREATE TEMP TABLE _p_wi ON COMMIT DROP AS SELECT work_item_id AS id FROM work.work_items WHERE tenant_id = p_tenant AND project_id = p_project;
  CREATE TEMP TABLE _p_wf ON COMMIT DROP AS SELECT workflow_id AS id FROM work.workflows WHERE tenant_id = p_tenant AND work_item_id IN (SELECT id FROM _p_wi);
  CREATE TEMP TABLE _p_tk ON COMMIT DROP AS SELECT task_id AS id FROM work.tasks WHERE tenant_id = p_tenant AND (workflow_id IN (SELECT id FROM _p_wf) OR work_item_id IN (SELECT id FROM _p_wi));
  CREATE TEMP TABLE _p_spec ON COMMIT DROP AS SELECT spec_id AS id FROM work.specs WHERE tenant_id = p_tenant AND work_item_id IN (SELECT id FROM _p_wi);
  CREATE TEMP TABLE _p_ar ON COMMIT DROP AS SELECT agent_run_id AS id FROM exec.agent_runs WHERE tenant_id = p_tenant AND task_id IN (SELECT id FROM _p_tk);
  CREATE TEMP TABLE _p_hs ON COMMIT DROP AS SELECT session_id AS id FROM exec.harness_sessions WHERE tenant_id = p_tenant AND (task_id IN (SELECT id FROM _p_tk) OR work_item_id IN (SELECT id FROM _p_wi));
  CREATE TEMP TABLE _p_cs ON COMMIT DROP AS SELECT change_set_id AS id FROM review.change_sets WHERE tenant_id = p_tenant AND project_id = p_project;
  CREATE TEMP TABLE _p_ev ON COMMIT DROP AS SELECT evidence_id AS id FROM evidence.evidence WHERE tenant_id = p_tenant AND project_id = p_project;
  CREATE TEMP TABLE _p_rel ON COMMIT DROP AS SELECT release_id AS id FROM deploy.releases WHERE tenant_id = p_tenant AND project_id = p_project;
  CREATE TEMP TABLE _p_env ON COMMIT DROP AS SELECT environment_id AS id FROM deploy.environments WHERE tenant_id = p_tenant AND project_id = p_project;
  CREATE TEMP TABLE _p_dep ON COMMIT DROP AS SELECT deployment_id AS id FROM deploy.deployments WHERE tenant_id = p_tenant AND (release_id IN (SELECT id FROM _p_rel) OR environment_id IN (SELECT id FROM _p_env));
  CREATE TEMP TABLE _p_inc ON COMMIT DROP AS SELECT incident_id AS id FROM monitoring.incidents WHERE tenant_id = p_tenant AND project_id = p_project;
  CREATE TEMP TABLE _p_doc ON COMMIT DROP AS SELECT document_id AS id FROM arch.documents WHERE tenant_id = p_tenant AND project_id = p_project;
  CREATE TEMP TABLE _p_adr ON COMMIT DROP AS SELECT adr_id AS id FROM arch.adrs WHERE tenant_id = p_tenant AND (project_id = p_project OR document_id IN (SELECT id FROM _p_doc));
  CREATE TEMP TABLE _p_fin ON COMMIT DROP AS SELECT finding_id AS id FROM evidence.findings WHERE tenant_id = p_tenant AND (work_item_id IN (SELECT id FROM _p_wi) OR task_id IN (SELECT id FROM _p_tk));
  CREATE TEMP TABLE _p_appr ON COMMIT DROP AS
    SELECT approval_id AS id FROM evidence.approvals WHERE tenant_id = p_tenant AND (work_item_id IN (SELECT id FROM _p_wi) OR task_id IN (SELECT id FROM _p_tk))
    UNION SELECT approval_id FROM work.plan_approvals WHERE tenant_id = p_tenant AND workflow_id IN (SELECT id FROM _p_wf) AND approval_id IS NOT NULL
    UNION SELECT approval_id FROM work.spec_requirements WHERE tenant_id = p_tenant AND project_id = p_project AND approval_id IS NOT NULL
    UNION SELECT approval_id FROM arch.document_versions WHERE tenant_id = p_tenant AND document_id IN (SELECT id FROM _p_doc) AND approval_id IS NOT NULL
    UNION SELECT approval_id FROM deploy.deployments WHERE tenant_id = p_tenant AND deployment_id IN (SELECT id FROM _p_dep) AND approval_id IS NOT NULL
    UNION SELECT approval_id FROM exec.inbox_items WHERE tenant_id = p_tenant AND (project_id = p_project OR work_item_id IN (SELECT id FROM _p_wi) OR task_id IN (SELECT id FROM _p_tk)) AND approval_id IS NOT NULL;
  CREATE TEMP TABLE _p_inv ON COMMIT DROP AS SELECT invocation_id AS id FROM tools.invocations WHERE tenant_id = p_tenant AND (project_id = p_project OR task_id IN (SELECT id FROM _p_tk) OR agent_run_id IN (SELECT id FROM _p_ar));
  CREATE TEMP TABLE _p_mem ON COMMIT DROP AS SELECT memory_id AS id FROM memory.memory_units WHERE tenant_id = p_tenant AND project_id = p_project;
  CREATE TEMP TABLE _p_ret ON COMMIT DROP AS SELECT retrieval_id AS id FROM memory.retrievals WHERE tenant_id = p_tenant AND (project_id = p_project OR task_id IN (SELECT id FROM _p_tk));
  CREATE TEMP TABLE _p_ks ON COMMIT DROP AS SELECT source_id AS id FROM knowledge.sources WHERE tenant_id = p_tenant AND project_id = p_project;
  CREATE TEMP TABLE _p_ki ON COMMIT DROP AS SELECT item_id AS id FROM knowledge.items WHERE tenant_id = p_tenant AND project_id = p_project;
  CREATE TEMP TABLE _p_node ON COMMIT DROP AS SELECT node_id AS id FROM kg.nodes WHERE tenant_id = p_tenant AND project_id = p_project;
  CREATE TEMP TABLE _p_repo ON COMMIT DROP AS SELECT repo_id AS id FROM core.repositories WHERE tenant_id = p_tenant AND project_id = p_project;
  CREATE TEMP TABLE _p_run ON COMMIT DROP AS SELECT run_id AS id FROM work.project_runs WHERE tenant_id = p_tenant AND project_id = p_project;
  CREATE TEMP TABLE _p_thr ON COMMIT DROP AS SELECT thread_id AS id FROM review.threads WHERE tenant_id = p_tenant AND change_set_id IN (SELECT id FROM _p_cs);
  CREATE TEMP TABLE _p_sha ON COMMIT DROP AS SELECT DISTINCT sha256 AS id FROM evidence.evidence_artifacts WHERE tenant_id = p_tenant AND evidence_id IN (SELECT id FROM _p_ev);
  -- review analysis runs
  -- every blob the project's rows point to (attachments, knowledge sources / versions, evidence)
  CREATE TEMP TABLE _p_blob ON COMMIT DROP AS
    SELECT sha256 AS id FROM work.work_item_attachments WHERE tenant_id = p_tenant AND work_item_id IN (SELECT id FROM _p_wi)
    UNION SELECT blob_sha256 FROM knowledge.sources WHERE tenant_id = p_tenant AND project_id = p_project AND blob_sha256 IS NOT NULL
    UNION SELECT blob_sha256 FROM knowledge.item_versions WHERE tenant_id = p_tenant AND item_id IN (SELECT id FROM _p_ki) AND blob_sha256 IS NOT NULL
    UNION SELECT id FROM _p_sha;
  CREATE TEMP TABLE _p_runs ON COMMIT DROP AS SELECT run_id AS id FROM review.analysis_runs WHERE tenant_id = p_tenant AND change_set_id IN (SELECT id FROM _p_cs);

  -- ── delete, children first ──
  -- reviews
  DELETE FROM review.comments WHERE tenant_id = p_tenant AND thread_id IN (SELECT id FROM _p_thr); GET DIAGNOSTICS n = ROW_COUNT; counts := counts || jsonb_build_object('review.comments', n);
  DELETE FROM review.security_checks WHERE tenant_id = p_tenant AND change_set_id IN (SELECT id FROM _p_cs); GET DIAGNOSTICS n = ROW_COUNT; counts := counts || jsonb_build_object('review.security_checks', n);
  DELETE FROM review.threads WHERE tenant_id = p_tenant AND change_set_id IN (SELECT id FROM _p_cs); GET DIAGNOSTICS n = ROW_COUNT; counts := counts || jsonb_build_object('review.threads', n);
  DELETE FROM review.findings WHERE tenant_id = p_tenant AND change_set_id IN (SELECT id FROM _p_cs); GET DIAGNOSTICS n = ROW_COUNT; counts := counts || jsonb_build_object('review.findings', n);
  DELETE FROM review.analysis_runs WHERE tenant_id = p_tenant AND change_set_id IN (SELECT id FROM _p_cs); GET DIAGNOSTICS n = ROW_COUNT; counts := counts || jsonb_build_object('review.analysis_runs', n);
  DELETE FROM review.decisions WHERE tenant_id = p_tenant AND change_set_id IN (SELECT id FROM _p_cs); GET DIAGNOSTICS n = ROW_COUNT; counts := counts || jsonb_build_object('review.decisions', n);
  DELETE FROM review.files WHERE tenant_id = p_tenant AND change_set_id IN (SELECT id FROM _p_cs); GET DIAGNOSTICS n = ROW_COUNT; counts := counts || jsonb_build_object('review.files', n);
  DELETE FROM review.revisions WHERE tenant_id = p_tenant AND change_set_id IN (SELECT id FROM _p_cs); GET DIAGNOSTICS n = ROW_COUNT; counts := counts || jsonb_build_object('review.revisions', n);
  DELETE FROM review.change_sets WHERE tenant_id = p_tenant AND change_set_id IN (SELECT id FROM _p_cs); GET DIAGNOSTICS n = ROW_COUNT; counts := counts || jsonb_build_object('review.change_sets', n);

  -- architecture
  DELETE FROM arch.adr_work_items WHERE tenant_id = p_tenant AND (adr_id IN (SELECT id FROM _p_adr) OR work_item_id IN (SELECT id FROM _p_wi)); GET DIAGNOSTICS n = ROW_COUNT; counts := counts || jsonb_build_object('arch.adr_work_items', n);
  UPDATE arch.adrs SET supersedes_adr_id = NULL, superseded_by_adr_id = NULL WHERE tenant_id = p_tenant AND adr_id IN (SELECT id FROM _p_adr);
  DELETE FROM arch.adrs WHERE tenant_id = p_tenant AND adr_id IN (SELECT id FROM _p_adr); GET DIAGNOSTICS n = ROW_COUNT; counts := counts || jsonb_build_object('arch.adrs', n);
  DELETE FROM arch.diagrams WHERE tenant_id = p_tenant AND document_id IN (SELECT id FROM _p_doc); GET DIAGNOSTICS n = ROW_COUNT; counts := counts || jsonb_build_object('arch.diagrams', n);
  DELETE FROM arch.document_versions WHERE tenant_id = p_tenant AND document_id IN (SELECT id FROM _p_doc); GET DIAGNOSTICS n = ROW_COUNT; counts := counts || jsonb_build_object('arch.document_versions', n);
  DELETE FROM arch.documents WHERE tenant_id = p_tenant AND document_id IN (SELECT id FROM _p_doc); GET DIAGNOSTICS n = ROW_COUNT; counts := counts || jsonb_build_object('arch.documents', n);
  DELETE FROM arch.component_links WHERE tenant_id = p_tenant AND project_id = p_project; GET DIAGNOSTICS n = ROW_COUNT; counts := counts || jsonb_build_object('arch.component_links', n);

  -- monitoring
  DELETE FROM monitoring.incident_events WHERE tenant_id = p_tenant AND incident_id IN (SELECT id FROM _p_inc); GET DIAGNOSTICS n = ROW_COUNT; counts := counts || jsonb_build_object('monitoring.incident_events', n);
  DELETE FROM monitoring.signals WHERE tenant_id = p_tenant AND (project_id = p_project OR incident_id IN (SELECT id FROM _p_inc)); GET DIAGNOSTICS n = ROW_COUNT; counts := counts || jsonb_build_object('monitoring.signals', n);
  DELETE FROM monitoring.remediations WHERE tenant_id = p_tenant AND (project_id = p_project OR incident_id IN (SELECT id FROM _p_inc)); GET DIAGNOSTICS n = ROW_COUNT; counts := counts || jsonb_build_object('monitoring.remediations', n);
  DELETE FROM monitoring.incidents WHERE tenant_id = p_tenant AND incident_id IN (SELECT id FROM _p_inc); GET DIAGNOSTICS n = ROW_COUNT; counts := counts || jsonb_build_object('monitoring.incidents', n);
  DELETE FROM monitoring.ingest_tokens WHERE tenant_id = p_tenant AND project_id = p_project; GET DIAGNOSTICS n = ROW_COUNT; counts := counts || jsonb_build_object('monitoring.ingest_tokens', n);
  DELETE FROM monitoring.remediation_settings WHERE tenant_id = p_tenant AND project_id = p_project; GET DIAGNOSTICS n = ROW_COUNT; counts := counts || jsonb_build_object('monitoring.remediation_settings', n);

  -- deployments
  DELETE FROM deploy.rollbacks WHERE tenant_id = p_tenant AND (release_id IN (SELECT id FROM _p_rel) OR environment_id IN (SELECT id FROM _p_env) OR deployment_id IN (SELECT id FROM _p_dep)); GET DIAGNOSTICS n = ROW_COUNT; counts := counts || jsonb_build_object('deploy.rollbacks', n);
  DELETE FROM deploy.release_baselines WHERE tenant_id = p_tenant AND (project_id = p_project OR release_id IN (SELECT id FROM _p_rel)); GET DIAGNOSTICS n = ROW_COUNT; counts := counts || jsonb_build_object('deploy.release_baselines', n);
  DELETE FROM deploy.deployment_logs WHERE tenant_id = p_tenant AND deployment_id IN (SELECT id FROM _p_dep); GET DIAGNOSTICS n = ROW_COUNT; counts := counts || jsonb_build_object('deploy.deployment_logs', n);
  DELETE FROM deploy.deployments WHERE tenant_id = p_tenant AND deployment_id IN (SELECT id FROM _p_dep); GET DIAGNOSTICS n = ROW_COUNT; counts := counts || jsonb_build_object('deploy.deployments', n);
  DELETE FROM deploy.release_items WHERE tenant_id = p_tenant AND (release_id IN (SELECT id FROM _p_rel) OR work_item_id IN (SELECT id FROM _p_wi)); GET DIAGNOSTICS n = ROW_COUNT; counts := counts || jsonb_build_object('deploy.release_items', n);
  DELETE FROM deploy.releases WHERE tenant_id = p_tenant AND release_id IN (SELECT id FROM _p_rel); GET DIAGNOSTICS n = ROW_COUNT; counts := counts || jsonb_build_object('deploy.releases', n);
  DELETE FROM deploy.environments WHERE tenant_id = p_tenant AND environment_id IN (SELECT id FROM _p_env); GET DIAGNOSTICS n = ROW_COUNT; counts := counts || jsonb_build_object('deploy.environments', n);
  DELETE FROM deploy.cost_policies WHERE tenant_id = p_tenant AND project_id = p_project; GET DIAGNOSTICS n = ROW_COUNT; counts := counts || jsonb_build_object('deploy.cost_policies', n);

  -- GitHub branches / PRs the project's agents created: expire them now, the tool-gateway GC (MSN_TOOL_GC_INTERVAL_S,
  -- default 15 min) deletes the branch / closes the PR with the GitHub App, then marks the record released.
  UPDATE tools.resource_ownership SET ttl_until = now() WHERE tenant_id = p_tenant AND released_at IS NULL AND owner_task_id IN (SELECT id FROM _p_tk)
    AND (ttl_until IS NULL OR ttl_until > now()); GET DIAGNOSTICS n = ROW_COUNT; counts := counts || jsonb_build_object('tools.resource_ownership(expired)', n);

  -- tools / LLM / context
  DELETE FROM tools.output_overflow WHERE tenant_id = p_tenant AND invocation_id IN (SELECT id FROM _p_inv); GET DIAGNOSTICS n = ROW_COUNT; counts := counts || jsonb_build_object('tools.output_overflow', n);
  DELETE FROM tools.invocations WHERE tenant_id = p_tenant AND invocation_id IN (SELECT id FROM _p_inv); GET DIAGNOSTICS n = ROW_COUNT; counts := counts || jsonb_build_object('tools.invocations', n);
  DELETE FROM tools.policy_token_uses WHERE tenant_id = p_tenant AND task_id IN (SELECT id FROM _p_tk); GET DIAGNOSTICS n = ROW_COUNT; counts := counts || jsonb_build_object('tools.policy_token_uses', n);
  DELETE FROM llm.prompt_logs WHERE tenant_id = p_tenant AND (project_id = p_project OR task_id IN (SELECT id FROM _p_tk)); GET DIAGNOSTICS n = ROW_COUNT; counts := counts || jsonb_build_object('llm.prompt_logs', n);
  DELETE FROM llm.usage WHERE tenant_id = p_tenant AND (project_id = p_project OR task_id IN (SELECT id FROM _p_tk)); GET DIAGNOSTICS n = ROW_COUNT; counts := counts || jsonb_build_object('llm.usage', n);
  DELETE FROM ctx.manifests WHERE tenant_id = p_tenant AND (project_id = p_project OR task_id IN (SELECT id FROM _p_tk)); GET DIAGNOSTICS n = ROW_COUNT; counts := counts || jsonb_build_object('ctx.manifests', n);

  -- policy (harness sessions)
  DELETE FROM policy.held_state_updates WHERE tenant_id = p_tenant AND session_id IN (SELECT id FROM _p_hs); GET DIAGNOSTICS n = ROW_COUNT; counts := counts || jsonb_build_object('policy.held_state_updates', n);
  DELETE FROM policy.decisions WHERE tenant_id = p_tenant AND session_id IN (SELECT id FROM _p_hs); GET DIAGNOSTICS n = ROW_COUNT; counts := counts || jsonb_build_object('policy.decisions', n);
  DELETE FROM policy.session_state WHERE tenant_id = p_tenant AND session_id IN (SELECT id FROM _p_hs); GET DIAGNOSTICS n = ROW_COUNT; counts := counts || jsonb_build_object('policy.session_state', n);
  DELETE FROM policy.judgments WHERE tenant_id = p_tenant AND ((subject_kind = 'task' AND subject_id IN (SELECT id FROM _p_tk)) OR (subject_kind LIKE 'work_item%' AND subject_id IN (SELECT id FROM _p_wi)) OR (subject_kind = 'release' AND subject_id IN (SELECT id FROM _p_rel)) OR subject_id IN (SELECT id FROM _p_wi)); GET DIAGNOSTICS n = ROW_COUNT; counts := counts || jsonb_build_object('policy.judgments', n);

  -- execution / harness
  DELETE FROM exec.harness_resume_requests WHERE tenant_id = p_tenant AND (task_id IN (SELECT id FROM _p_tk) OR session_id IN (SELECT id FROM _p_hs)); GET DIAGNOSTICS n = ROW_COUNT; counts := counts || jsonb_build_object('exec.harness_resume_requests', n);
  DELETE FROM exec.harness_budget_requests WHERE tenant_id = p_tenant AND ((scope_kind = 'project' AND scope_id = p_project) OR (scope_kind = 'work_item' AND scope_id IN (SELECT id FROM _p_wi)) OR (scope_kind = 'task' AND scope_id IN (SELECT id FROM _p_tk))); GET DIAGNOSTICS n = ROW_COUNT; counts := counts || jsonb_build_object('exec.harness_budget_requests', n);
  DELETE FROM exec.harness_sessions WHERE tenant_id = p_tenant AND session_id IN (SELECT id FROM _p_hs); GET DIAGNOSTICS n = ROW_COUNT; counts := counts || jsonb_build_object('exec.harness_sessions', n);
  DELETE FROM exec.tool_invocations WHERE tenant_id = p_tenant AND agent_run_id IN (SELECT id FROM _p_ar); GET DIAGNOSTICS n = ROW_COUNT; counts := counts || jsonb_build_object('exec.tool_invocations', n);
  DELETE FROM exec.side_effects WHERE tenant_id = p_tenant AND (task_id IN (SELECT id FROM _p_tk) OR agent_run_id IN (SELECT id FROM _p_ar)); GET DIAGNOSTICS n = ROW_COUNT; counts := counts || jsonb_build_object('exec.side_effects', n);
  DELETE FROM exec.journal WHERE tenant_id = p_tenant AND (task_id IN (SELECT id FROM _p_tk) OR agent_run_id IN (SELECT id FROM _p_ar)); GET DIAGNOSTICS n = ROW_COUNT; counts := counts || jsonb_build_object('exec.journal', n);
  DELETE FROM exec.checkpoints WHERE tenant_id = p_tenant AND (task_id IN (SELECT id FROM _p_tk) OR agent_run_id IN (SELECT id FROM _p_ar)); GET DIAGNOSTICS n = ROW_COUNT; counts := counts || jsonb_build_object('exec.checkpoints', n);
  DELETE FROM exec.agent_runs WHERE tenant_id = p_tenant AND agent_run_id IN (SELECT id FROM _p_ar); GET DIAGNOSTICS n = ROW_COUNT; counts := counts || jsonb_build_object('exec.agent_runs', n);
  DELETE FROM exec.entropy_reports WHERE tenant_id = p_tenant AND (project_id = p_project OR task_id IN (SELECT id FROM _p_tk)); GET DIAGNOSTICS n = ROW_COUNT; counts := counts || jsonb_build_object('exec.entropy_reports', n);
  DELETE FROM exec.failure_attributions WHERE tenant_id = p_tenant AND task_id IN (SELECT id FROM _p_tk); GET DIAGNOSTICS n = ROW_COUNT; counts := counts || jsonb_build_object('exec.failure_attributions', n);
  DELETE FROM exec.interventions WHERE tenant_id = p_tenant AND (task_id IN (SELECT id FROM _p_tk) OR work_item_id IN (SELECT id FROM _p_wi)); GET DIAGNOSTICS n = ROW_COUNT; counts := counts || jsonb_build_object('exec.interventions', n);
  DELETE FROM exec.task_fences WHERE tenant_id = p_tenant AND task_id IN (SELECT id FROM _p_tk); GET DIAGNOSTICS n = ROW_COUNT; counts := counts || jsonb_build_object('exec.task_fences', n);
  DELETE FROM exec.inbox_items WHERE tenant_id = p_tenant AND (project_id = p_project OR work_item_id IN (SELECT id FROM _p_wi) OR task_id IN (SELECT id FROM _p_tk)); GET DIAGNOSTICS n = ROW_COUNT; counts := counts || jsonb_build_object('exec.inbox_items', n);
  DELETE FROM exec.budgets WHERE tenant_id = p_tenant AND ((scope_kind = 'project' AND scope_id = p_project) OR (scope_kind = 'work_item' AND scope_id IN (SELECT id FROM _p_wi)) OR (scope_kind = 'task' AND scope_id IN (SELECT id FROM _p_tk))); GET DIAGNOSTICS n = ROW_COUNT; counts := counts || jsonb_build_object('exec.budgets', n);

  -- agent (LangGraph) checkpoints: thread ids start with the work item id
  DELETE FROM langgraph.checkpoint_writes WHERE split_part(thread_id, ':', 1) IN (SELECT id FROM _p_wi); GET DIAGNOSTICS n = ROW_COUNT; counts := counts || jsonb_build_object('langgraph.checkpoint_writes', n);
  DELETE FROM langgraph.checkpoint_blobs WHERE split_part(thread_id, ':', 1) IN (SELECT id FROM _p_wi); GET DIAGNOSTICS n = ROW_COUNT; counts := counts || jsonb_build_object('langgraph.checkpoint_blobs', n);
  DELETE FROM langgraph.checkpoints WHERE split_part(thread_id, ':', 1) IN (SELECT id FROM _p_wi); GET DIAGNOSTICS n = ROW_COUNT; counts := counts || jsonb_build_object('langgraph.checkpoints', n);

  -- memory
  DELETE FROM memory.memory_usage WHERE tenant_id = p_tenant AND (retrieval_id IN (SELECT id FROM _p_ret) OR memory_id IN (SELECT id FROM _p_mem)); GET DIAGNOSTICS n = ROW_COUNT; counts := counts || jsonb_build_object('memory.memory_usage', n);
  DELETE FROM memory.retrievals WHERE tenant_id = p_tenant AND retrieval_id IN (SELECT id FROM _p_ret); GET DIAGNOSTICS n = ROW_COUNT; counts := counts || jsonb_build_object('memory.retrievals', n);
  DELETE FROM memory.memory_links WHERE tenant_id = p_tenant AND (from_id IN (SELECT id FROM _p_mem) OR to_id IN (SELECT id FROM _p_mem)); GET DIAGNOSTICS n = ROW_COUNT; counts := counts || jsonb_build_object('memory.memory_links', n);
  DELETE FROM memory.memory_evidence WHERE tenant_id = p_tenant AND (memory_id IN (SELECT id FROM _p_mem) OR evidence_id IN (SELECT id FROM _p_ev)); GET DIAGNOSTICS n = ROW_COUNT; counts := counts || jsonb_build_object('memory.memory_evidence', n);
  DELETE FROM memory.memory_units WHERE tenant_id = p_tenant AND memory_id IN (SELECT id FROM _p_mem); GET DIAGNOSTICS n = ROW_COUNT; counts := counts || jsonb_build_object('memory.memory_units', n);
  DELETE FROM memory.consolidation_jobs WHERE tenant_id = p_tenant AND project_id = p_project; GET DIAGNOSTICS n = ROW_COUNT; counts := counts || jsonb_build_object('memory.consolidation_jobs', n);

  -- knowledge graph + knowledge base
  DELETE FROM kg.anchors WHERE tenant_id = p_tenant AND (evidence_node_id IN (SELECT id FROM _p_node) OR knowledge_node_id IN (SELECT id FROM _p_node)); GET DIAGNOSTICS n = ROW_COUNT; counts := counts || jsonb_build_object('kg.anchors', n);
  DELETE FROM kg.edges WHERE tenant_id = p_tenant AND (from_id IN (SELECT id FROM _p_node) OR to_id IN (SELECT id FROM _p_node)); GET DIAGNOSTICS n = ROW_COUNT; counts := counts || jsonb_build_object('kg.edges', n);
  DELETE FROM kg.nodes WHERE tenant_id = p_tenant AND node_id IN (SELECT id FROM _p_node); GET DIAGNOSTICS n = ROW_COUNT; counts := counts || jsonb_build_object('kg.nodes', n);
  DELETE FROM knowledge.chunks WHERE tenant_id = p_tenant AND (project_id = p_project OR source_id IN (SELECT id FROM _p_ks)); GET DIAGNOSTICS n = ROW_COUNT; counts := counts || jsonb_build_object('knowledge.chunks', n);
  DELETE FROM knowledge.code_chunks WHERE tenant_id = p_tenant AND repo_id IN (SELECT id FROM _p_repo); GET DIAGNOSTICS n = ROW_COUNT; counts := counts || jsonb_build_object('knowledge.code_chunks', n);
  DELETE FROM knowledge.sources WHERE tenant_id = p_tenant AND source_id IN (SELECT id FROM _p_ks); GET DIAGNOSTICS n = ROW_COUNT; counts := counts || jsonb_build_object('knowledge.sources', n);
  DELETE FROM knowledge.item_versions WHERE tenant_id = p_tenant AND item_id IN (SELECT id FROM _p_ki); GET DIAGNOSTICS n = ROW_COUNT; counts := counts || jsonb_build_object('knowledge.item_versions', n);
  DELETE FROM knowledge.items WHERE tenant_id = p_tenant AND item_id IN (SELECT id FROM _p_ki); GET DIAGNOSTICS n = ROW_COUNT; counts := counts || jsonb_build_object('knowledge.items', n);

  -- evidence (append-only: allowed by the purge guard)
  DELETE FROM evidence.finding_retests WHERE tenant_id = p_tenant AND finding_id IN (SELECT id FROM _p_fin); GET DIAGNOSTICS n = ROW_COUNT; counts := counts || jsonb_build_object('evidence.finding_retests', n);
  DELETE FROM evidence.findings WHERE tenant_id = p_tenant AND finding_id IN (SELECT id FROM _p_fin); GET DIAGNOSTICS n = ROW_COUNT; counts := counts || jsonb_build_object('evidence.findings', n);
  DELETE FROM evidence.gate_results WHERE tenant_id = p_tenant AND (task_id IN (SELECT id FROM _p_tk) OR work_item_id IN (SELECT id FROM _p_wi)); GET DIAGNOSTICS n = ROW_COUNT; counts := counts || jsonb_build_object('evidence.gate_results', n);
  DELETE FROM evidence.unknowns WHERE tenant_id = p_tenant AND (task_id IN (SELECT id FROM _p_tk) OR work_item_id IN (SELECT id FROM _p_wi)); GET DIAGNOSTICS n = ROW_COUNT; counts := counts || jsonb_build_object('evidence.unknowns', n);
  DELETE FROM evidence.coverage_ledger WHERE tenant_id = p_tenant AND (spec_id IN (SELECT id FROM _p_spec) OR evidence_id IN (SELECT id FROM _p_ev)); GET DIAGNOSTICS n = ROW_COUNT; counts := counts || jsonb_build_object('evidence.coverage_ledger', n);
  DELETE FROM evidence.verification_ledger WHERE tenant_id = p_tenant AND ((subject_kind = 'project' AND subject_id = p_project) OR (subject_kind LIKE 'work_item%' AND subject_id IN (SELECT id FROM _p_wi)) OR (subject_kind = 'task' AND subject_id IN (SELECT id FROM _p_tk)) OR (subject_kind = 'release' AND subject_id IN (SELECT id FROM _p_rel)) OR (subject_kind = 'clarify' AND subject_id IN (SELECT id FROM _p_wi))); GET DIAGNOSTICS n = ROW_COUNT; counts := counts || jsonb_build_object('evidence.verification_ledger', n);
  DELETE FROM evidence.design_version_evidence WHERE tenant_id = p_tenant AND evidence_id IN (SELECT id FROM _p_ev); GET DIAGNOSTICS n = ROW_COUNT; counts := counts || jsonb_build_object('evidence.design_version_evidence', n);
  DELETE FROM evidence.design_version_evidence d WHERE d.tenant_id = p_tenant AND EXISTS (SELECT 1 FROM evidence.design_versions v WHERE v.tenant_id = p_tenant AND v.project_id = p_project AND v.design_key = d.design_key AND v.version = d.version);
  DELETE FROM evidence.design_versions WHERE tenant_id = p_tenant AND project_id = p_project; GET DIAGNOSTICS n = ROW_COUNT; counts := counts || jsonb_build_object('evidence.design_versions', n);
  DELETE FROM evidence.approval_decisions WHERE tenant_id = p_tenant AND approval_id IN (SELECT id FROM _p_appr); GET DIAGNOSTICS n = ROW_COUNT; counts := counts || jsonb_build_object('evidence.approval_decisions', n);
  DELETE FROM work.plan_approvals WHERE tenant_id = p_tenant AND workflow_id IN (SELECT id FROM _p_wf); GET DIAGNOSTICS n = ROW_COUNT; counts := counts || jsonb_build_object('work.plan_approvals', n);
  DELETE FROM evidence.approvals WHERE tenant_id = p_tenant AND approval_id IN (SELECT id FROM _p_appr); GET DIAGNOSTICS n = ROW_COUNT; counts := counts || jsonb_build_object('evidence.approvals', n);
  DELETE FROM tools.backend_health WHERE tenant_id = p_tenant AND evidence_id IN (SELECT id FROM _p_ev);
  DELETE FROM evidence.bindings WHERE tenant_id = p_tenant AND (evidence_id IN (SELECT id FROM _p_ev) OR (target_kind = 'task' AND target_id IN (SELECT id FROM _p_tk)) OR (target_kind = 'work_item' AND target_id IN (SELECT id FROM _p_wi)) OR (target_kind = 'release' AND target_id IN (SELECT id FROM _p_rel))); GET DIAGNOSTICS n = ROW_COUNT; counts := counts || jsonb_build_object('evidence.bindings', n);
  DELETE FROM evidence.evidence_artifacts WHERE tenant_id = p_tenant AND evidence_id IN (SELECT id FROM _p_ev); GET DIAGNOSTICS n = ROW_COUNT; counts := counts || jsonb_build_object('evidence.evidence_artifacts', n);
  DELETE FROM evidence.evidence WHERE tenant_id = p_tenant AND evidence_id IN (SELECT id FROM _p_ev); GET DIAGNOSTICS n = ROW_COUNT; counts := counts || jsonb_build_object('evidence.evidence', n);
  -- this project's blobs that no other evidence of the tenant references (content-addressed, shared across projects)
  WITH gone AS (
    DELETE FROM evidence.artifacts a WHERE a.tenant_id = p_tenant AND a.sha256 IN (SELECT id FROM _p_sha)
      AND NOT EXISTS (SELECT 1 FROM evidence.evidence_artifacts ea WHERE ea.tenant_id = a.tenant_id AND ea.sha256 = a.sha256)
      AND NOT a.object_lock
    RETURNING a.s3_key)
  SELECT coalesce(jsonb_agg(s3_key), '[]'::jsonb) INTO orphans FROM gone;
  counts := counts || jsonb_build_object('evidence.artifacts', jsonb_array_length(orphans));

  -- work
  DELETE FROM work.deliverables WHERE tenant_id = p_tenant AND (project_id = p_project OR work_item_id IN (SELECT id FROM _p_wi)); GET DIAGNOSTICS n = ROW_COUNT; counts := counts || jsonb_build_object('work.deliverables', n);
  DELETE FROM work.autonomy_decisions WHERE tenant_id = p_tenant AND (project_id = p_project OR work_item_id IN (SELECT id FROM _p_wi)); GET DIAGNOSTICS n = ROW_COUNT; counts := counts || jsonb_build_object('work.autonomy_decisions', n);
  DELETE FROM work.orchestrations WHERE tenant_id = p_tenant AND work_item_id IN (SELECT id FROM _p_wi); GET DIAGNOSTICS n = ROW_COUNT; counts := counts || jsonb_build_object('work.orchestrations', n);
  DELETE FROM work.project_runs WHERE tenant_id = p_tenant AND run_id IN (SELECT id FROM _p_run); GET DIAGNOSTICS n = ROW_COUNT; counts := counts || jsonb_build_object('work.project_runs', n);
  DELETE FROM work.task_leases WHERE tenant_id = p_tenant AND task_id IN (SELECT id FROM _p_tk); GET DIAGNOSTICS n = ROW_COUNT; counts := counts || jsonb_build_object('work.task_leases', n);
  DELETE FROM work.task_deps WHERE tenant_id = p_tenant AND (task_id IN (SELECT id FROM _p_tk) OR depends_on IN (SELECT id FROM _p_tk)); GET DIAGNOSTICS n = ROW_COUNT; counts := counts || jsonb_build_object('work.task_deps', n);
  DELETE FROM work.tasks WHERE tenant_id = p_tenant AND task_id IN (SELECT id FROM _p_tk); GET DIAGNOSTICS n = ROW_COUNT; counts := counts || jsonb_build_object('work.tasks', n);
  DELETE FROM work.workflows WHERE tenant_id = p_tenant AND workflow_id IN (SELECT id FROM _p_wf); GET DIAGNOSTICS n = ROW_COUNT; counts := counts || jsonb_build_object('work.workflows', n);
  DELETE FROM work.spec_requirements WHERE tenant_id = p_tenant AND (project_id = p_project OR spec_id IN (SELECT id FROM _p_spec)); GET DIAGNOSTICS n = ROW_COUNT; counts := counts || jsonb_build_object('work.spec_requirements', n);
  DELETE FROM work.ac_amendments WHERE tenant_id = p_tenant AND spec_id IN (SELECT id FROM _p_spec); GET DIAGNOSTICS n = ROW_COUNT; counts := counts || jsonb_build_object('work.ac_amendments', n);
  DELETE FROM work.acceptance_criteria WHERE tenant_id = p_tenant AND spec_id IN (SELECT id FROM _p_spec); GET DIAGNOSTICS n = ROW_COUNT; counts := counts || jsonb_build_object('work.acceptance_criteria', n);
  DELETE FROM work.spec_versions WHERE tenant_id = p_tenant AND spec_id IN (SELECT id FROM _p_spec); GET DIAGNOSTICS n = ROW_COUNT; counts := counts || jsonb_build_object('work.spec_versions', n);
  DELETE FROM work.specs WHERE tenant_id = p_tenant AND spec_id IN (SELECT id FROM _p_spec); GET DIAGNOSTICS n = ROW_COUNT; counts := counts || jsonb_build_object('work.specs', n);
  DELETE FROM work.decomposition_proposals WHERE tenant_id = p_tenant AND work_item_id IN (SELECT id FROM _p_wi); GET DIAGNOSTICS n = ROW_COUNT; counts := counts || jsonb_build_object('work.decomposition_proposals', n);
  DELETE FROM work.work_item_attachments WHERE tenant_id = p_tenant AND work_item_id IN (SELECT id FROM _p_wi); GET DIAGNOSTICS n = ROW_COUNT; counts := counts || jsonb_build_object('work.work_item_attachments', n);
  DELETE FROM work.work_item_deps WHERE tenant_id = p_tenant AND (work_item_id IN (SELECT id FROM _p_wi) OR depends_on IN (SELECT id FROM _p_wi)); GET DIAGNOSTICS n = ROW_COUNT; counts := counts || jsonb_build_object('work.work_item_deps', n);
  -- a work item of another project can never point into this one, but clear defensively
  UPDATE work.work_items SET parent_work_item_id = NULL WHERE tenant_id = p_tenant AND parent_work_item_id IN (SELECT id FROM _p_wi) AND project_id <> p_project;
  DELETE FROM work.work_items WHERE tenant_id = p_tenant AND work_item_id IN (SELECT id FROM _p_wi); GET DIAGNOSTICS n = ROW_COUNT; counts := counts || jsonb_build_object('work.work_items', n);

  -- outbox copies of the project's events (the audit entries themselves stay in events.event_log)
  DELETE FROM events.outbox o WHERE o.tenant_id = p_tenant AND o.event_id IN (SELECT e.event_id FROM events.event_log e WHERE e.tenant_id = p_tenant AND e.project_id = p_project); GET DIAGNOSTICS n = ROW_COUNT; counts := counts || jsonb_build_object('events.outbox', n);
  DELETE FROM events.outbox_dead_letters o WHERE o.tenant_id = p_tenant AND o.event_id IN (SELECT e.event_id FROM events.event_log e WHERE e.tenant_id = p_tenant AND e.project_id = p_project); GET DIAGNOSTICS n = ROW_COUNT; counts := counts || jsonb_build_object('events.outbox_dead_letters', n);

  -- access + the project
  DELETE FROM admin.role_bindings WHERE tenant_id = p_tenant AND project_id = p_project; GET DIAGNOSTICS n = ROW_COUNT; counts := counts || jsonb_build_object('admin.role_bindings', n);
  DELETE FROM core.repositories WHERE tenant_id = p_tenant AND repo_id IN (SELECT id FROM _p_repo); GET DIAGNOSTICS n = ROW_COUNT; counts := counts || jsonb_build_object('core.repositories', n);
  DELETE FROM core.projects WHERE tenant_id = p_tenant AND project_id = p_project; GET DIAGNOSTICS n = ROW_COUNT; counts := counts || jsonb_build_object('core.projects', n);

  PERFORM set_config('msn.purge_project', '', true);
  -- blobs nothing of the tenant references any more (content-addressed: another project may share one)
  SELECT coalesce(jsonb_agg(b.id), '[]'::jsonb) INTO blobs FROM _p_blob b
   WHERE NOT EXISTS (SELECT 1 FROM work.work_item_attachments x WHERE x.tenant_id = p_tenant AND x.sha256 = b.id)
     AND NOT EXISTS (SELECT 1 FROM knowledge.sources x WHERE x.tenant_id = p_tenant AND x.blob_sha256 = b.id)
     AND NOT EXISTS (SELECT 1 FROM knowledge.item_versions x WHERE x.tenant_id = p_tenant AND x.blob_sha256 = b.id)
     AND NOT EXISTS (SELECT 1 FROM evidence.evidence_artifacts x WHERE x.tenant_id = p_tenant AND x.sha256 = b.id)
     AND NOT EXISTS (SELECT 1 FROM evidence.artifacts x WHERE x.tenant_id = p_tenant AND x.sha256 = b.id);
  RETURN jsonb_build_object('counts', counts, 'orphanArtifacts', orphans, 'orphanBlobs', blobs);
END $$;
REVOKE ALL ON FUNCTION core.purge_project(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION core.purge_project(text, text) TO aeip_app;
