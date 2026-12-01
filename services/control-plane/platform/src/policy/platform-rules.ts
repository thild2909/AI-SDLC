/**
 * Former YAML rules of the v2 default bundle (aeip/packages/policy/bundles/default.yaml `rules:`), now typed policies.
 */
import type { PolicyPhase } from '../common/contracts.js';
import type { Policy, PolicyInput, PolicyOutcome } from './types.js';

/** Agents never publish packages or images; the release pipeline does. */
export class DenyPackagePublishPolicy implements Policy {
  readonly id = 'platform.deny-package-publish'; readonly scope = 'platform' as const; readonly phases: readonly PolicyPhase[] = ['TOOL_CALL']; readonly shellAware = true;
  readonly description = 'Agents never publish packages or images; the release pipeline does';
  evaluate({ shellPart }: PolicyInput): PolicyOutcome | null {
    const a = shellPart?.argv ?? [];
    if (a.length < 2) return null;
    const publish = (['npm', 'pnpm', 'yarn', 'cargo', 'gem', 'twine', 'poetry', 'uv'].includes(a[0]!) && ['publish', 'upload'].includes(a[1]!))
      || (['docker', 'podman'].includes(a[0]!) && a[1] === 'push') || (a[0] === 'helm' && a[1] === 'push');
    return publish ? { verdict: 'deny', reason: 'publishing packages/images is reserved for the release pipeline', labels: ['release:publish'] } : null;
  }
}

/** Infrastructure mutations always need a human. */
export class AskInfraApplyPolicy implements Policy {
  readonly id = 'platform.ask-infra-apply'; readonly scope = 'platform' as const; readonly phases: readonly PolicyPhase[] = ['TOOL_CALL']; readonly shellAware = true;
  readonly description = 'Infrastructure mutations (terraform/pulumi/cdk apply, kubectl mutate) need approval';
  evaluate({ shellPart }: PolicyInput): PolicyOutcome | null {
    const a = shellPart?.argv ?? [];
    if (a.length < 2) return null;
    const infra = (['terraform', 'tofu', 'pulumi', 'cdk'].includes(a[0]!) && ['apply', 'destroy', 'deploy', 'up', 'import'].includes(a[1]!))
      || (a[0] === 'kubectl' && ['apply', 'delete', 'replace', 'patch', 'scale', 'drain', 'create', 'edit'].includes(a[1]!))
      || (a[0] === 'helm' && ['install', 'upgrade', 'uninstall', 'rollback'].includes(a[1]!));
    return infra ? { verdict: 'ask', reason: 'infrastructure change requires approval', labels: ['infra:mutation'], stateUpdates: [{ op: 'risk', delta: 10, reason: this.id }] } : null;
  }
}

/** Destructive DDL only through reviewed migrations. */
export class DenyDbDropPolicy implements Policy {
  readonly id = 'platform.deny-db-drop'; readonly scope = 'platform' as const; readonly phases: readonly PolicyPhase[] = ['TOOL_CALL']; readonly shellAware = true;
  readonly description = 'Destructive DDL (DROP/TRUNCATE TABLE|DATABASE|SCHEMA) is only allowed through reviewed migrations';
  private static readonly RE = /\b(drop|truncate)\s+(table|database|schema)\b/i;
  evaluate({ ctx, shellPart }: PolicyInput): PolicyOutcome | null {
    const texts = [shellPart?.text ?? '', typeof ctx.args?.sql === 'string' ? ctx.args.sql : '', typeof ctx.args?.query === 'string' ? ctx.args.query : ''];
    return texts.some((t) => DenyDbDropPolicy.RE.test(t)) ? { verdict: 'deny', reason: 'destructive DDL is only allowed through reviewed migrations', labels: ['db:destructive'] } : null;
  }
}

/** Label gating (taint): once a secret was observed in the session, new egress needs approval. */
export class EgressAfterSecretPolicy implements Policy {
  readonly id = 'platform.egress-after-secret'; readonly scope = 'session' as const; readonly phases: readonly PolicyPhase[] = ['EGRESS'];
  readonly description = 'Once a secret was observed in this session, egress needs approval (taint)';
  evaluate({ state }: PolicyInput): PolicyOutcome | null {
    return state.labels.includes('secret_seen') ? { verdict: 'ask', reason: 'egress after a secret was observed in this session', labels: ['taint:secret'] } : null;
  }
}

/** Untrusted content may only become a memory candidate, never approved memory directly. */
export class MemoryWriteUntrustedPolicy implements Policy {
  readonly id = 'platform.memory-write-untrusted'; readonly scope = 'platform' as const; readonly phases: readonly PolicyPhase[] = ['MEMORY_WRITE'];
  readonly description = 'Untrusted content cannot be written as approved memory';
  evaluate({ ctx }: PolicyInput): PolicyOutcome | null {
    const trust = ctx.attrs?.trust ?? ctx.args?.trust;
    const target = ctx.attrs?.targetStatus ?? ctx.args?.targetStatus ?? ctx.args?.target_status;
    return trust === 'untrusted' && target === 'approved' ? { verdict: 'deny', reason: 'untrusted content cannot be written as approved memory', labels: ['memory:untrusted'] } : null;
  }
}
