/** gRPC handlers of msn.platform.v1.ProjectRunService (api/proto/msn/platform/v1/project.proto): ProjectLifecycle steps. */
import { PlatformError } from '../common/errors.js';
import { jsonToStruct, structToJson, type ProtoStruct } from '../grpc/codec.js';
import type { UnaryWrap } from '../grpc/server.js';
import type { ProjectRunService } from './project-runs.service.js';

export function projectRunServiceHandlers(runs: Pick<ProjectRunService, 'step'>, wrap: UnaryWrap): Record<string, unknown> {
  return {
    Step: wrap('Step', async (req) => {
      const scope = (req.scope ?? {}) as { tenantId?: string };
      const tenantId = typeof scope.tenantId === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(scope.tenantId) ? scope.tenantId : '';
      if (!tenantId) throw new PlatformError('BAD_INPUT', 'scope.tenant_id is required');
      const runId = typeof req.runId === 'string' ? req.runId : '';
      const step = typeof req.step === 'string' ? req.step : '';
      if (!runId || !step) throw new PlatformError('BAD_INPUT', 'run_id and step are required');
      const out = await runs.step(tenantId, runId, step, structToJson(req.input as ProtoStruct | undefined));
      return { output: jsonToStruct(JSON.parse(JSON.stringify(out)) as Record<string, unknown>) };
    }),
  };
}
