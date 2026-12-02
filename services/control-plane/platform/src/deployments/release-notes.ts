/**
 * Release notes + result artifacts (SDLC stage 7 "Deployment & Release").
 *
 * A release used to carry only what a human typed: notes were optional free text and artifacts were whatever digests
 * were pasted. Now, when a release is created without notes, the notes are generated from its work items (title,
 * kind, risk tier, result commit / branch, files changed, acceptance criteria and their tests), and each work item's
 * published result (work-item `workspace_diff` evidence recorded by the harness when the result is published) is
 * attached as an artifact `wi/<workItemId>@<commit12>` whose digest is the sha256 of the result diff — so a deployed
 * release is traceable to the exact commits it ships.
 */
import type { Artifact } from './types.js';

export interface WorkItemResult { headCommit: string; branch: string; files: number; diffSha256: string; evidenceId: string }
export interface ReleaseNoteItem {
  workItemId: string; title: string; kind?: string; tier: string;
  result?: WorkItemResult | null;
  acceptance?: Array<{ acId: string; tests: string[] }>;
}

const MAX_NOTES = 10_000;

export function buildReleaseNotes(p: { version: string; title: string; items: ReleaseNoteItem[] }): string {
  const lines = [`# ${p.title} (${p.version})`, '', `${p.items.length} work item(s).`, ''];
  for (const it of p.items) {
    lines.push(`## ${it.title} — ${it.workItemId}`);
    lines.push(`- ${it.kind ? `${it.kind}, ` : ''}risk tier ${it.tier}`);
    if (it.result) {
      lines.push(`- result: ${it.result.headCommit ? `commit ${it.result.headCommit.slice(0, 12)}` : 'no commit'}${it.result.branch ? ` on ${it.result.branch}` : ''}, ${it.result.files} file(s) changed`);
    } else {
      lines.push('- result: not published');
    }
    for (const ac of it.acceptance ?? []) lines.push(`- ${ac.acId}: ${ac.tests.length ? `verified by ${ac.tests.slice(0, 5).join(', ')}` : 'no test recorded'}`);
    lines.push('');
  }
  const out = lines.join('\n').trimEnd() + '\n';
  return out.length > MAX_NOTES ? out.slice(0, MAX_NOTES - 20) + '\n… (truncated)\n' : out;
}

/** Result artifacts of the items, appended to the given artifacts (no duplicate digest or name). */
export function resultArtifacts(given: Artifact[], items: ReleaseNoteItem[]): Artifact[] {
  const out = [...given];
  for (const it of items) {
    const r = it.result;
    if (!r || !/^[0-9a-f]{64}$/.test(r.diffSha256)) continue;
    const a: Artifact = { name: `wi/${it.workItemId}${r.headCommit ? `@${r.headCommit.slice(0, 12)}` : ''}`, digest: `sha256:${r.diffSha256}` };
    if (!out.some((x) => x.digest === a.digest || x.name === a.name) && out.length < 100) out.push(a);
  }
  return out;
}
