/** Minimal Docker Engine API client over the unix socket (create / start / inspect / logs / stop / remove / list). */
import http from 'node:http';

export interface ContainerSpec {
  name: string; image: string; cmd: string[]; env: Record<string, string>; workingDir: string; user: string;
  labels: Record<string, string>; network: string; binds: string[]; tmpfs: Record<string, string>;
  memoryMb: number; cpus: number; pids: number;
}
export interface ContainerState { running: boolean; exitCode: number | null; ip: string | null; status: string }

export interface DockerApi {
  create(spec: ContainerSpec): Promise<string>;
  start(id: string): Promise<void>;
  inspect(id: string): Promise<ContainerState | null>;
  logs(id: string, tail: number): Promise<string>;
  remove(id: string): Promise<void>;
  listByLabel(label: string): Promise<string[]>;
}

export class DockerClient implements DockerApi {
  constructor(private readonly socketPath = '/var/run/docker.sock', private readonly timeoutMs = 60_000) {}

  private call(method: string, path: string, body?: unknown): Promise<{ status: number; text: string }> {
    return new Promise((resolve, reject) => {
      const data = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
      const req = http.request({ socketPath: this.socketPath, method, path: `/v1.43${path}`, timeout: this.timeoutMs,
        headers: data ? { 'content-type': 'application/json', 'content-length': data.length } : {} }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') }));
      });
      req.on('timeout', () => req.destroy(new Error(`docker ${method} ${path}: timeout`)));
      req.on('error', reject);
      if (data) req.write(data);
      req.end();
    });
  }
  private async ok(method: string, path: string, body?: unknown, okStatus: number[] = [200, 201, 204, 304]) {
    const r = await this.call(method, path, body);
    if (!okStatus.includes(r.status)) throw new Error(`docker ${method} ${path}: ${r.status} ${r.text.slice(0, 300)}`);
    return r.text;
  }

  async create(s: ContainerSpec): Promise<string> {
    const text = await this.ok('POST', `/containers/create?name=${encodeURIComponent(s.name)}`, {
      Image: s.image, Cmd: s.cmd, Env: Object.entries(s.env).map(([k, v]) => `${k}=${v}`), WorkingDir: s.workingDir, User: s.user,
      Labels: s.labels, Tty: true, AttachStdout: false, AttachStderr: false,
      HostConfig: {
        Binds: s.binds, Tmpfs: s.tmpfs, NetworkMode: s.network, ReadonlyRootfs: true, CapDrop: ['ALL'], SecurityOpt: ['no-new-privileges:true'],
        Memory: s.memoryMb * 1024 * 1024, MemorySwap: s.memoryMb * 1024 * 1024, NanoCpus: Math.round(s.cpus * 1e9), PidsLimit: s.pids,
        AutoRemove: false, Init: true,
        // bounded logs: a chatty app must not fill the host disk (the runner only ever reads the tail)
        LogConfig: { Type: 'json-file', Config: { 'max-size': '10m', 'max-file': '2' } },
      },
    });
    return (JSON.parse(text) as { Id: string }).Id;
  }
  async start(id: string) { await this.ok('POST', `/containers/${id}/start`); }
  async inspect(id: string): Promise<ContainerState | null> {
    const r = await this.call('GET', `/containers/${id}/json`);
    if (r.status === 404) return null;
    if (r.status !== 200) throw new Error(`docker inspect: ${r.status}`);
    const j = JSON.parse(r.text) as { State: { Running: boolean; ExitCode: number; Status: string }; NetworkSettings: { Networks: Record<string, { IPAddress: string }> } };
    const ip = Object.values(j.NetworkSettings.Networks ?? {}).map((n) => n.IPAddress).find(Boolean) ?? null;
    return { running: j.State.Running, exitCode: j.State.Running ? null : j.State.ExitCode, ip, status: j.State.Status };
  }
  async logs(id: string, tail: number) {
    const r = await this.call('GET', `/containers/${id}/logs?stdout=1&stderr=1&tail=${tail}`);
    return r.status === 200 ? r.text : '';
  }
  async remove(id: string) { await this.ok('DELETE', `/containers/${id}?force=1&v=1`, undefined, [200, 204, 404]); }
  async listByLabel(label: string) {
    const text = await this.ok('GET', `/containers/json?all=1&filters=${encodeURIComponent(JSON.stringify({ label: [label] }))}`);
    return (JSON.parse(text) as { Id: string }[]).map((c) => c.Id);
  }
}
