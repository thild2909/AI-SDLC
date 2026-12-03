import { describe, expect, it } from 'vitest';
import { ProjectPurgeService, type PurgeDeps } from '../src/work/project-purge.js';

/** Fake Db: answers the purge's queries from a tiny in-memory model. */
function fakeDb(state: { status: string; name: string; deleted: boolean; runsActive: number }) {
  const exec = {
    async query(sql: string) {
      if (sql.includes('FROM core.projects WHERE project_id') && sql.includes('FOR UPDATE')) return { rows: state.deleted ? [] : [{ name: state.name, status: state.status }] };
      if (sql.startsWith("UPDATE core.projects SET status = 'deleting'")) { state.status = 'deleting'; return { rows: [] }; }
      if (sql.includes('FROM work.work_items w')) return { rows: [{ id: 'wi1', status: 'running', workflow_id: 'wi-t1-wi1', run_id: 'r1' }, { id: 'wi2', status: 'done', workflow_id: 'wi-t1-wi2', run_id: 'r2' }] };
      if (sql.includes('FROM work.tasks')) return { rows: [{ id: 'tk1' }] };
      if (sql.includes('FROM review.change_sets')) return { rows: [{ id: 'cs1' }] };
      if (sql.includes('FROM work.project_runs WHERE project_id = $1') && sql.startsWith('SELECT run_id')) return { rows: [{ id: 'run1', status: 'running', workflow_id: 'prj-t1-run1', workflow_run_id: 'x' }] };
      if (sql.includes('count(*) AS n FROM work.project_runs')) return { rows: [{ n: String(state.runsActive) }] };
      if (sql.includes('core.purge_project')) { state.deleted = true; return { rows: [{ r: { counts: { 'work.work_items': 2 }, orphanBlobs: ['a'.repeat(64)] } }] }; }
      return { rows: [] };
    },
  };
  return { withTenant: async <T>(_t: string, fn: (tx: typeof exec) => Promise<T>) => fn(exec), system: async <T>(fn: (tx: typeof exec) => Promise<T>) => fn(exec) } as unknown as PurgeDeps['db'];
}

const admin = { id: 'u1', kind: 'human' as const, roles: ['admin'] };

describe('ProjectPurgeService', () => {
  it('requires the typed project name', async () => {
    const state = { status: 'active', name: 'Shop', deleted: false, runsActive: 0 };
    const svc = new ProjectPurgeService({ db: fakeDb(state), events: { emit: async () => {} } });
    await expect(svc.start('t1', admin, 'p1', 'shop!')).rejects.toThrow(/does not match/);
    expect(state.status).toBe('active');
  });

  it('stops work, cleans every service, purges rows, deletes orphan blobs and records the deletion', async () => {
    const state = { status: 'active', name: 'Shop', deleted: false, runsActive: 1 };
    const calls: string[] = []; const events: string[] = [];
    const svc = new ProjectPurgeService({
      db: fakeDb(state), events: { emit: async (e) => { events.push(e.eventType); } },
      signal: async (ref) => { calls.push(`signal ${ref.workflowId}`); state.runsActive = 0; },
      harnessSessions: { list: async () => ({ items: [{ sessionId: 's1', workItemId: 'wi1', projectId: 'p1', taskId: 'tk1', state: 'running' }, { sessionId: 's0', workItemId: 'other', projectId: 'p2', taskId: 'x', state: 'running' }] }), cancel: async (r) => { calls.push(`cancel ${r.sessionId}`); } },
      harnessFiles: { purge: async (_t, tasks, wis) => { calls.push(`harness ${tasks.join()} ${wis.join()}`); return { containers: 1, workspaces: 1, integrations: 2 }; } },
      previews: { purge: async (_t, cs) => { calls.push(`previews ${cs.join()}`); return { previews: 1, containers: 0 }; } },
      deployments: { footprint: async () => ({ inFlight: 0, live: [] }), undeploy: async () => { calls.push('undeploy'); return { started: ['staging'], manual: ['vm'] }; } },
      memory: { forgetProject: async () => { calls.push('forget'); return { affected: 3 }; } },
      blobs: { delete: async (_t: string, sha: string) => { calls.push(`blob ${sha.slice(0, 4)}`); } } as unknown as PurgeDeps['blobs'],
      sleep: async () => {}, pollMs: 1, drainTimeoutMs: 50,
    });
    const v = await svc.start('t1', admin, 'p1', ' Shop ');
    expect(v.status).toBe('running');
    await svc.settled('t1', 'p1');
    const done = svc.status('t1', 'p1')!;
    expect(done.status).toBe('done');
    expect(done.steps.every((s) => s.state === 'done')).toBe(true);
    // only the running work item's lifecycle + the active project run are signalled; only this project's session
    expect(calls).toContain('signal prj-t1-run1');
    expect(calls).toContain('signal wi-t1-wi1');
    expect(calls).not.toContain('signal wi-t1-wi2');
    expect(calls).toContain('cancel s1');
    expect(calls).not.toContain('cancel s0');
    expect(calls).toEqual(expect.arrayContaining(['undeploy', 'previews cs1', 'harness tk1 wi1,wi2', 'forget', 'blob aaaa']));
    // order: files and memory are removed before the rows that name them
    expect(calls.indexOf('forget')).toBeLessThan(calls.indexOf('blob aaaa'));
    expect(state.deleted).toBe(true);
    expect(done.warnings.join()).toMatch(/vm/);
    expect(events).toEqual(['project.deletion_started', 'project.purged']);
  });

  it('skips unconfigured services with a warning and still deletes the rows', async () => {
    const state = { status: 'deleting', name: 'Shop', deleted: false, runsActive: 0 };
    const svc = new ProjectPurgeService({ db: fakeDb(state), events: { emit: async () => {} }, sleep: async () => {}, pollMs: 1 });
    await svc.start('t1', admin, 'p1', null);
    await svc.settled('t1', 'p1');
    const v = svc.status('t1', 'p1')!;
    expect(v.status).toBe('done');
    expect(v.steps.filter((s) => s.state === 'skipped').map((s) => s.key)).toEqual(['undeploy', 'previews', 'harness', 'memory', 'blobs']);
    expect(state.deleted).toBe(true);
  });
});
