import { randomUUID } from 'node:crypto';
import { buildImageRequest } from '../image-worker/protocol';
import { fail, IsolationGuard, prepareExperiment } from './isolation';
import { TestPublisher } from './publisher';
import { runExperiment } from './runloop';

export function parseArgs(args: string[]): Record<string, string> {
  if (!Array.isArray(args) || args.some(value => (typeof value !== 'string'))) {
    fail('B2A_INVALID_ARGUMENT');
  }
  const output: Record<string, string> = {};
  for (let i = 0; i < args.length; i += 2) {
    const key = args[i]!;
    const value = args.at(i + 1);
    if (!['--prepare-parent', '--allowlist', '--mailbox', '--enqueue', '--idle-scans'].includes(key)
      || output[key] !== undefined || !value || value.startsWith('--')) {
      fail('B2A_INVALID_ARGUMENT');
    }
    output[key] = value;
  }
  if (output['--prepare-parent']) {
    if (Object.keys(output).length !== 1) {
      fail('B2A_PREPARE_CANNOT_CONSUME');
    }
  } else if (!output['--allowlist'] || !output['--mailbox']) {
    fail('ISOLATION_ALLOWLIST_REQUIRED');
  }
  return output;
}
export async function main(args: string[]): Promise<number> {
  const flags = parseArgs(args);
  if (flags['--prepare-parent']) {
    console.log(JSON.stringify(prepareExperiment(flags['--prepare-parent'])));
    return 0;
  }
  const guard = new IsolationGuard(flags['--allowlist']!, flags['--mailbox']!);
  guard.requirePosix();
  if (flags['--enqueue']) {
    const spec = guard.spec;
    if (!spec) {
      fail('ISOLATION_LAYOUT_MISMATCH');
    }
    new TestPublisher(guard).publishRequest(buildImageRequest({
      requestId: randomUUID(), operationId: randomUUID(), workerRunId: spec.workerRunId,
      createdAt: new Date().toISOString(), engineProfile: 'locmodel-sdxl/v1',
      image: {width: 1, height: 1}, prompt: flags['--enqueue'],
    }));
    return 0;
  }
  const abort = new AbortController();
  const stop = () => abort.abort();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    const report = await runExperiment(guard, {
      signal: abort.signal, idleScans: flags['--idle-scans'] ? Number(flags['--idle-scans']) : 1,
    });
    console.log(JSON.stringify(report));
    return report.status === 'COMPLETED' ? 0 : 2;
  } finally {
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
  }
}
