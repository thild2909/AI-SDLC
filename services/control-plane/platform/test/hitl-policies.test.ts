/** Human-in-the-loop builtins (permission/IAM changes, bulk messaging) and TOOL_RESULT prompt-injection screening. */
import { describe, expect, it } from 'vitest';
import { FakeGuardClient } from '../src/clients/guard.client.js';
import { buildBundle, defaultSettings, PolicySettings } from '../src/policy/bundle.js';
import { InMemoryDecisionLog } from '../src/policy/decision-log.js';
import { PolicyEngine } from '../src/policy/engine.js';
import { classifyPermissionChange, isMessagingCapability, messagingFanout } from '../src/policy/platform-rules.js';
import { DEFAULT_PROTECTED_PATHS } from '../src/policy/builtins.js';
import { InMemoryPolicySettingsStore, PolicyService } from '../src/policy/policy.service.js';
import { InMemoryPolicyStateStore } from '../src/policy/state.js';
import type { PolicyContext } from '../src/policy/types.js';

function engine(settings = defaultSettings()) {
  const guard = new FakeGuardClient();
  const b = buildBundle(guard, settings);
  const stateStore = new InMemoryPolicyStateStore();
  const e = new PolicyEngine({ policies: b.policies, bundleVersion: b.bundleVersion, guard, stateStore, decisionLog: new InMemoryDecisionLog(), protectedPaths: () => b.protectedPaths, guardTimeoutMs: 500 });
  return { e, stateStore };
}
const shellCtx = (command: string, over: Partial<PolicyContext> = {}): PolicyContext => ({
  tenantId: 't1', sessionId: 's1', actor: 'agent:devops', role: 'devops', autonomy: 'L2', riskTier: 'T1', resource: 'shell', action: 'exec', command,
  tool: { toolId: 'shell', capability: 'shell.exec', sideEffectClass: 'SE2', effects: ['launches_process'] }, ...over,
});
const toolCtx = (capability: string, args: Record<string, unknown>, over: Partial<PolicyContext> = {}): PolicyContext => ({
  tenantId: 't1', sessionId: 's2', actor: 'agent:developer', autonomy: 'L2', riskTier: 'T1', resource: capability, action: 'invoke', args,
  tool: { toolId: capability, capability, sideEffectClass: 'SE2', effects: ['network', 'mutates_target'] }, ...over,
});

describe('HITL: permission / IAM changes ask for approval', () => {
  const asks = [
    'chmod 777 .github/workflows/ci.yml', 'chown -R nobody /etc/nginx', 'chmod 600 ~/.ssh/id_rsa', 'chmod u+s ./tool', 'chmod 4755 bin/helper', 'chmod -R 777 .',
    'kubectl create rolebinding dev-admin --clusterrole=admin --user=bob -n team', 'kubectl -n prod create clusterrolebinding x --clusterrole=cluster-admin --user=eve',
    'kubectl create clusterrole reader --verb=get --resource=pods', 'kubectl patch rolebinding dev -p {}', 'kubectl delete clusterrolebinding.rbac.authorization.k8s.io/foo',
    'aws iam attach-user-policy --user-name bob --policy-arn arn:aws:iam::aws:policy/AdministratorAccess', 'aws iam create-access-key --user-name bob',
    'aws s3api put-bucket-policy --bucket b --policy file://p.json',
    'gcloud projects add-iam-policy-binding my-proj --member=user:eve@example.com --role=roles/owner', 'gcloud iam service-accounts keys create k.json --iam-account=sa@p.iam.gserviceaccount.com',
    'az role assignment create --assignee bob --role Owner --scope /subscriptions/1', 'az ad sp create-for-rbac --name x',
  ];
  for (const cmd of asks) {
    it(`asks: ${cmd}`, async () => {
      const r = await engine().e.evaluate('TOOL_CALL', shellCtx(cmd));
      expect(r.verdict).toBe('ask');
      expect(r.decision.decidingPolicies).toContain('platform.ask-permission-change');
      expect(r.decision.labels).toContain('iam:change');
    });
  }
  const benign = [
    'chmod +x scripts/build.sh', 'chmod 644 src/index.ts', 'chown dev:dev build/out.txt', 'kubectl get rolebindings -n team', 'kubectl describe clusterrole admin',
    'aws iam list-users', 'aws iam get-role --role-name x', 'gcloud projects get-iam-policy my-proj', 'az role assignment list --assignee bob', 'aws s3 ls',
  ];
  for (const cmd of benign) {
    it(`does not interfere: ${cmd}`, async () => {
      const r = await engine().e.evaluate('TOOL_CALL', shellCtx(cmd));
      expect(r.decision.decidingPolicies).not.toContain('platform.ask-permission-change');
    });
  }
  it('classifies compound commands per segment (the strictest part wins)', async () => {
    const r = await engine().e.evaluate('TOOL_CALL', shellCtx('make build && kubectl create rolebinding x --clusterrole=edit --user=a'));
    expect(r.verdict).toBe('ask');
    expect(classifyPermissionChange(['chmod', '755', 'tsconfig.json'], DEFAULT_PROTECTED_PATHS)).toMatch(/protected path/);
    expect(classifyPermissionChange(['chown', 'root', '/usr/local/bin/x'], [])).toMatch(/system path/);
    expect(classifyPermissionChange(['chmod', '+x', 'run.sh'], DEFAULT_PROTECTED_PATHS)).toBeNull();
  });
  it('writing tool capabilities touching roles/permissions ask; read-only ones do not', async () => {
    for (const cap of ['repo.collaborator.add', 'cloud.iam.bind', 'admin.roles.assign', 'github.team.permission_set', 'k8s.rbac.apply']) {
      const r = await engine().e.evaluate('TOOL_CALL', toolCtx(cap, {}));
      expect(r.verdict, cap).toBe('ask');
      expect(r.decision.labels).toContain('iam:change');
    }
    const read = await engine().e.evaluate('TOOL_CALL', toolCtx('cloud.iam.list', {}, { tool: { toolId: 'cloud.iam.list', capability: 'cloud.iam.list', sideEffectClass: 'SE0' } }));
    expect(read.decision.decidingPolicies).not.toContain('platform.ask-permission-change');
    const code = await engine().e.evaluate('TOOL_CALL', toolCtx('pr.open', { title: 'Add role-based docs' }));
    expect(code.decision.decidingPolicies).not.toContain('platform.ask-permission-change');
  });
  it('can be switched off per tenant (typed setting)', async () => {
    const s = PolicySettings.parse({ humanInTheLoop: { permissionChanges: false } });
    const r = await engine(s).e.evaluate('TOOL_CALL', shellCtx('kubectl create rolebinding x --clusterrole=edit --user=a'));
    expect(r.decision.decidingPolicies).not.toContain('platform.ask-permission-change');
  });
});

describe('HITL: bulk messaging is SE3', () => {
  it('recognises messaging capabilities', () => {
    for (const c of ['email.send', 'slack.post_message', 'slack.chat.post', 'notify.broadcast', 'issue.comment', 'jira.issue.bulk_create', 'issue.create', 'sms.send', 'teams.message.send']) expect(isMessagingCapability(c), c).toBe(true);
    for (const c of ['code.search', 'repo.read', 'issue.get', 'issue.search', 'pr.files', 'web.fetch', 'git.commit']) expect(isMessagingCapability(c), c).toBe(false);
  });
  it('counts messages and recipients from args', () => {
    expect(messagingFanout({ to: ['a', 'b'], cc: 'c, d', bcc: [] })).toEqual({ messages: 1, recipients: 4 });
    expect(messagingFanout({ issues: Array.from({ length: 12 }, (_, i) => ({ key: `X-${i}` })) })).toEqual({ messages: 12, recipients: 0 });
  });
  it('a single comment / small mail passes; many recipients or many messages ask (SE3 at L2) and deny below L2', async () => {
    const one = await engine().e.evaluate('TOOL_CALL', toolCtx('issue.comment', { issueKey: 'X-1', body: 'done' }));
    expect(one.decision.decidingPolicies).not.toContain('platform.bulk-messaging');
    const small = await engine().e.evaluate('TOOL_CALL', toolCtx('email.send', { to: ['a@x.io', 'b@x.io'], subject: 's', body: 'b' }));
    expect(small.decision.decidingPolicies).not.toContain('platform.bulk-messaging');

    const many = await engine().e.evaluate('TOOL_CALL', toolCtx('email.send', { to: Array.from({ length: 25 }, (_, i) => `u${i}@x.io`), subject: 's', body: 'b' }));
    expect(many.verdict).toBe('ask');
    expect(many.decision.labels).toEqual(expect.arrayContaining(['messaging:bulk', 'se:SE3']));
    const bulkJira = await engine().e.evaluate('TOOL_CALL', toolCtx('jira.comment.bulk_create', { comments: Array.from({ length: 30 }, () => ({ body: 'x' })) }));
    expect(bulkJira.verdict).toBe('ask');
    const l1 = await engine().e.evaluate('TOOL_CALL', toolCtx('slack.post_message', { channels: Array.from({ length: 20 }, (_, i) => `c${i}`), text: 'hi' }, { autonomy: 'L1' }));
    expect(l1.verdict).toBe('deny');
  });
  it('thresholds are tenant settings', async () => {
    const s = PolicySettings.parse({ humanInTheLoop: { bulkMessaging: { maxRecipients: 50 } } });
    const r = await engine(s).e.evaluate('TOOL_CALL', toolCtx('email.send', { to: Array.from({ length: 25 }, (_, i) => `u${i}@x.io`) }));
    expect(r.decision.decidingPolicies).not.toContain('platform.bulk-messaging');
  });
});

describe('TOOL_RESULT: prompt-injection findings from the Tool Gateway', () => {
  const resultCtx = (sev: 'high' | 'medium' | 'low', se: 'SE0' | 'SE2' | 'SE3', tier?: 'T0' | 'T1' | 'T2' | 'T3' | 'T4'): PolicyContext => ({
    tenantId: 't1', sessionId: 's3', actor: 'svc:tool-gateway', autonomy: 'L2', resource: 'jira.issue_comment', action: 'result', ...(tier ? { riskTier: tier } : {}),
    tool: { toolId: 'jira.issue_comment', capability: 'issue.comment', sideEffectClass: se },
    attrs: { injection: { score: sev === 'high' ? 9 : sev === 'medium' ? 5 : 2, severity: sev, findings: [{ kind: 'override_instructions', severity: sev }] } },
  });
  it('per risk tier on SE≥2: T0 allow, T1/T2 ask (human review), T3/T4 deny', async () => {
    expect((await engine().e.evaluate('TOOL_RESULT', resultCtx('high', 'SE2', 'T0'))).verdict).toBe('allow');
    expect((await engine().e.evaluate('TOOL_RESULT', resultCtx('high', 'SE2', 'T1'))).verdict).toBe('ask');
    expect((await engine().e.evaluate('TOOL_RESULT', resultCtx('high', 'SE3', 'T2'))).verdict).toBe('ask');
    const t3 = await engine().e.evaluate('TOOL_RESULT', resultCtx('high', 'SE2', 'T3'));
    expect(t3.verdict).toBe('deny');
    expect(t3.decision.labels).toEqual(expect.arrayContaining(['injection:flagged', 'injection:high', 'injection:override_instructions']));
    expect((await engine().e.evaluate('TOOL_RESULT', resultCtx('medium', 'SE2', 'T4'))).verdict).toBe('ask');
    expect((await engine().e.evaluate('TOOL_RESULT', resultCtx('medium', 'SE2', 'T1'))).verdict).toBe('allow');
  });
  it('unknown tier assumes T2; SE0/SE1 results are only flagged and taint the session', async () => {
    expect((await engine().e.evaluate('TOOL_RESULT', resultCtx('high', 'SE2'))).verdict).toBe('ask');
    const { e, stateStore } = engine();
    const r = await e.evaluate('TOOL_RESULT', resultCtx('high', 'SE0', 'T4'));
    expect(r.verdict).toBe('allow');
    expect(r.decision.labels).toContain('injection:flagged');
    expect((await stateStore.get('t1', 's3')).labels).toContain('untrusted_instructions_seen');
  });
  it('low severity or no screening ⇒ abstain', async () => {
    const r = await engine().e.evaluate('TOOL_RESULT', resultCtx('low', 'SE3', 'T4'));
    expect(r.decision.decidingPolicies).not.toContain('platform.tool-result-injection');
  });
  it('per-tier actions are tenant settings', async () => {
    const s = PolicySettings.parse({ toolResultScreening: { tiers: { T1: { high: 'deny', medium: 'ask' } } } });
    expect((await engine(s).e.evaluate('TOOL_RESULT', resultCtx('high', 'SE2', 'T1'))).verdict).toBe('deny');
    expect((await engine(s).e.evaluate('TOOL_RESULT', resultCtx('high', 'SE2', 'T2'))).verdict).toBe('ask');
  });
  it('PolicyService resolves the task risk tier for TOOL_RESULT and reads the screening from args', async () => {
    const svc = new PolicyService({
      guard: new FakeGuardClient(), stateStore: new InMemoryPolicyStateStore(), decisionLog: new InMemoryDecisionLog(), settingsStore: new InMemoryPolicySettingsStore(),
      riskTierResolver: async (_t, taskId) => (taskId === 'task_t3' ? 'T3' : undefined),
    });
    const ev = await svc.evaluate({
      phase: 'TOOL_RESULT', tenantId: 't1', principal: 'svc:tool-gateway', sessionId: 's9', taskId: 'task_t3', action: 'result', resource: 'jira.issue_comment', capability: 'issue.comment', sideEffectClass: 'SE2',
      args: { tool_id: 'jira.issue_comment', injection: { score: 9, severity: 'high', findings: [{ kind: 'exfiltration', severity: 'high' }] } },
    });
    expect(ev.verdict).toBe('deny');
    expect(ev.decision.reason).toMatch(/risk tier T3/);
  });
});
