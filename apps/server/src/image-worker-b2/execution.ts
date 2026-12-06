import { createHash } from 'node:crypto';
import type { RequestResult, WorkerConfig } from '../image-worker/contracts';
import { EvidenceStore } from '../image-worker/storage';
import type { ImageWorkerRequest } from '../image-worker/protocol';
import { fail, readPrivate } from './isolation';

export const HTTP_BODY_MAX_BYTES = 65536;
const FAKE_SEED = 123;
const FAKE_TIMEOUT_MS = 1000;
const FAKE_POLL_MS = 10;
const FAKE_REQUEST_TIMEOUT_MS = 2000;
export function sha256(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}
export function experimentConfig(port: number, evidenceRoot: string, request: ImageWorkerRequest): WorkerConfig {
  if (!request) {
    fail('B2A_REQUEST_REQUIRED');
  }
  return {
    schema: 'locmodel-image-worker/v1', evidenceRoot,
    engine: {
      executable: 'B2A_BUILTIN_FAKE_NOT_SPAWNED', modelDirectories: [], diffusionModel: '',
      encoder: '', vae: '', checkpoint: '', host: '127.0.0.1', port, encoderBackend: 'cpu', vaeTiling: false,
    },
    parameters: {
      width: 1, height: 1, steps: 1, cfg_scale: 1, seed: FAKE_SEED, batch_size: 1,
      sampler_name: 'euler', scheduler: 'normal',
    },
    timing: {
      healthTimeoutMs: FAKE_TIMEOUT_MS, startupTimeoutMs: FAKE_TIMEOUT_MS, healthPollMs: FAKE_POLL_MS,
      requestTimeoutMs: FAKE_REQUEST_TIMEOUT_MS, cleanupTimeoutMs: FAKE_TIMEOUT_MS, portPollMs: FAKE_POLL_MS,
    },
    resources: {
      intervalMs: FAKE_TIMEOUT_MS, sampleTimeoutMs: FAKE_TIMEOUT_MS, maxGapMs: FAKE_REQUEST_TIMEOUT_MS,
      maxConsecutiveErrors: 1,
      minimumFreeMiB: 0, minimumFreePercent: 0, maximumSwapMiB: 1,
      maximumWorkerRssMiB: 1, maximumEngineRssMiB: 1, stopOnPressure: [],
    },
    requests: [{operationId: request.operationId, prompt: request.prompt, negativePrompt: request.negativePrompt}],
  };
}
export function httpBody(config: WorkerConfig, request: WorkerConfig['requests'][number]): Buffer {
  if (!config || !config.parameters || !request) {
    fail('HTTP_BODY_INPUT_INVALID');
  }
  const p = config.parameters;
  const body = Buffer.from(JSON.stringify({
    prompt: request.prompt, negative_prompt: request.negativePrompt ?? '',
    width: p.width, height: p.height, steps: p.steps, cfg_scale: p.cfg_scale,
    seed: p.seed, batch_size: p.batch_size, sampler_name: p.sampler_name, scheduler: p.scheduler,
  }));
  if (body.length > HTTP_BODY_MAX_BYTES) {
    fail('HTTP_BODY_LIMIT_EXCEEDED');
  }
  return body;
}

export class GuardedEvidenceStore extends EvidenceStore {
  private readonly guards = new Map<string, { path: string; digest: string; workerRunId: string; }>();
  register(operationId: string, path: string, digest: string, workerRunId: string): void {
    const current = this.guards.get(operationId);
    const next = {path, digest, workerRunId};
    if (current && JSON.stringify(current) !== JSON.stringify(next)) {
      fail('HTTP_BODY_GUARD_CONFLICT');
    }
    this.guards.set(operationId, next);
  }
  override reserveOperation(operationId: string, digest: string, initial: RequestResult): void {
    const expected = this.guards.get(operationId);
    if (!initial) {
      fail('HTTP_BODY_PRECHECK_CONFLICT');
    }
    if (!expected || sha256(readPrivate(expected.path, HTTP_BODY_MAX_BYTES)) !== expected.digest
      || digest !== expected.digest || initial.requestDigest !== digest
      || initial.workerRunId !== expected.workerRunId) {
      fail('HTTP_BODY_PRECHECK_CONFLICT');
    }
    super.reserveOperation(operationId, digest, initial);
  }
}
