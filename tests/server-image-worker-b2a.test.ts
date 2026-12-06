import {afterEach, describe, expect, it, vi} from 'vitest';
import * as fs from 'node:fs';
import * as http from 'node:http';
import {homedir} from 'node:os';
import {dirname, join, resolve, sep} from 'node:path';
import {randomUUID} from 'node:crypto';
import {spawn} from 'node:child_process';
import {setTimeout as delay} from 'node:timers/promises';
import {buildImageRequest} from '../apps/server/src/image-worker/protocol';
import {requestDigest, ImageRequestExecutor} from '../apps/server/src/image-worker/executor';
import {validatePng} from '../apps/server/src/assets/png';
import {IsolationGuard, prepareExperiment, directoryIdentity} from '../apps/server/src/image-worker-b2/isolation';
import {parseArgs, main} from '../apps/server/src/image-worker-b2/cli';
import {
  experimentConfig,
  httpBody,
  sha256,
  GuardedEvidenceStore,
} from '../apps/server/src/image-worker-b2/execution';
import {FakeEngine, fakePng} from '../apps/server/src/image-worker-b2/fake-engine';
import {TestSupervisor} from '../apps/server/src/image-worker-b2/supervisor';
import {TestPublisher} from '../apps/server/src/image-worker-b2/publisher';
import {runExperiment} from '../apps/server/src/image-worker-b2/runloop';
import type {ReceiptInput} from '../apps/server/src/image-worker-b2/publisher';

const roots: string[] = [];
const childCleanups: (() => Promise<void>)[] = [];
const POLL_MS = 10;
const CHILD_DEADLINE_MS = 10000;
const CHILD_TEST_TIMEOUT_MS = 30000;
const CLI_IDLE_SCANS = 100;
const DELAYED_RESPONSE_MS = 1000;
const PRIVATE_DIRECTORY_MODE = 0o700;
const PRIVATE_FILE_MODE = 0o600;
const TEST_HTTP_PORT = 12345;
const LARGE_OPERATION_ID = 'ffffffff-ffff-4fff-bfff-ffffffffffff';
const SMALL_OPERATION_ID = '00000000-0000-4000-8000-000000000000';

async function waitUntil(check: () => boolean): Promise<void> {
  const deadline = Date.now() + CHILD_DEADLINE_MS;
  while (!check()) {
    if (Date.now() >= deadline) {
      throw new Error('B2A_TEST_DEADLINE');
    }
    await delay(POLL_MS);
  }
}

function cliChild(a: ReturnType<typeof fixture>) {
  if (!a || !a.experiment || !a.experiment.mailbox) {
    throw new Error('B2A_TEST_FIXTURE_REQUIRED');
  }
  const mailbox = a.experiment.mailbox;
  const project = resolve(process.cwd());
  const child = spawn(
    process.execPath,
    [
      '--import',
      join(project, 'node_modules', 'tsx', 'dist', 'loader.mjs'),
      join(project, 'scripts', 'image-worker-b2a.mjs'),
      '--allowlist',
      a.manifestPath,
      '--mailbox',
      mailbox.path,
      '--idle-scans',
      String(CLI_IDLE_SCANS),
    ],
    {cwd: project, stdio: ['ignore', 'pipe', 'pipe']}
  );
  let stderr = '';
  let closed = false;
  let spawnError: Error | undefined;
  child.stderr.on('data', bytes => {
    stderr += bytes.toString();
  });
  child.stdout.resume();
  child.on('error', error => {
    spawnError = error;
  });
  const close = new Promise<{code: number | null; signal: NodeJS.Signals | null}>(resolveClose => {
    child.once('close', (code, signal) => {
      closed = true;
      resolveClose({code, signal});
    });
  });
  const handle = {
    child,
    close,
    get closed() {
      return closed;
    },
    get stderr() {
      return stderr;
    },
    get spawnError() {
      return spawnError;
    },
    async wait() {
      await waitUntil(() => closed);
      return await close;
    },
    async terminate() {
      if (!closed) {
        child.kill('SIGKILL');
      }
      await waitUntil(() => closed);
      await close;
    },
  };
  childCleanups.push(() => handle.terminate());
  return handle;
}

afterEach(async () => {
  // A failed child shutdown retains the fixture instead of deleting a live worker's files.
  const cleanups = childCleanups.splice(0);
  const settlements = await Promise.allSettled(cleanups.map(cleanup => cleanup()));
  const failure = settlements.find(settlement => (settlement.status === 'rejected'));
  if (failure) {
    childCleanups.push(...cleanups);
    throw new Error('B2A_TEST_CHILD_CLEANUP_FAILED', {cause: failure.reason});
  }
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  // Only test-created random roots, never user paths or project directories.
  for (const root of roots.splice(0)) {
    fs.rmSync(root, {recursive: true, force: true});
  }
}, CHILD_TEST_TIMEOUT_MS);

function fixture() {
  const parent = fs.mkdtempSync(join(homedir(), '.b2a-test-'));
  fs.chmodSync(parent, PRIVATE_DIRECTORY_MODE);
  roots.push(parent);
  const prepared = prepareExperiment(parent);
  return {...prepared, guard: new IsolationGuard(prepared.manifestPath, prepared.experiment.mailbox.path)};
}

function request(run: string, prompt = 'isolated fake image') {
  return buildImageRequest({
    requestId: randomUUID(),
    operationId: randomUUID(),
    workerRunId: run,
    createdAt: new Date().toISOString(),
    engineProfile: 'locmodel-sdxl/v1',
    image: {width: 1, height: 1},
    prompt,
  });
}

function receipt(req: ReturnType<typeof request>): ReceiptInput {
  if (!req) {
    throw new Error('B2A_TEST_REQUEST_REQUIRED');
  }
  const png = validatePng(fakePng());
  return {
    requestId: req.requestId,
    operationId: req.operationId,
    workerRunId: req.workerRunId,
    outcome: 'SUCCEEDED',
    submission: 'RESPONSE_RECEIVED',
    executionFinished: true,
    startedAt: req.createdAt,
    endedAt: req.createdAt,
    durationMs: 0,
    enginePid: null,
    httpStatus: 200,
    engineExit: null,
    requestDigest: req.requestDigest,
    protocolDigest: req.protocolDigest,
    executionConfigDigest: 'a'.repeat(64),
    response: null,
    image: {...png, path: 'fixture.png'},
    evidence: [],
    error: null,
  };
}

describe('B2-A platform-independent isolation and fake engine', () => {
  it('requires an explicit allowlist, ignores environment opt-outs and rejects unknown/legacy flags', () => {
    vi.stubEnv('IMAGE_WORKER_ALLOWED_MAILBOX', '/production');
    vi.stubEnv('B2A_DISABLE_GUARD', '1');
    expect(() => parseArgs([])).toThrow('ALLOWLIST_REQUIRED');
    for (const key of ['--disable-guard', '--config', '--profile', '--evidence', '--engine', '--mailbox-root']) {
      expect(() => parseArgs([key, '/production'])).toThrow('INVALID_ARGUMENT');
    }
    expect(() => parseArgs(['--allowlist', 'a', '--allowlist', 'b', '--mailbox', 'c'])).toThrow();
    expect(() => parseArgs(['--prepare-parent', 'a', '--mailbox', 'b'])).toThrow();
  });
  it('matches exact mailbox, realpath and directory identities, and rechecks after construction', () => {
    const a = fixture();
    const b = fixture();
    expect(() => new IsolationGuard(a.manifestPath, b.experiment.mailbox.path)).toThrow('MISMATCH');
    expect(
      () => new IsolationGuard(a.manifestPath, `${a.experiment.mailbox.path}${sep}..${sep}mailbox`)
    ).toThrow();
    const old = `${a.experiment.mailbox.path}.old`;
    fs.renameSync(a.experiment.mailbox.path, old);
    fs.mkdirSync(a.experiment.mailbox.path, {mode: PRIVATE_DIRECTORY_MODE});
    expect(() => a.guard.check()).toThrow('IDENTITY_MISMATCH');
  });
  it('rejects forged layouts and corrupted manifests without initializing protocol or evidence', () => {
    const a = fixture();
    const malformed = {...a.experiment, evidence: directoryIdentity(a.experiment.mailbox.path)};
    fs.writeFileSync(a.manifestPath, JSON.stringify(malformed));
    expect(() => new IsolationGuard(a.manifestPath, a.experiment.mailbox.path)).toThrow('LAYOUT');
    expect(fs.readdirSync(a.experiment.evidence.path)).toEqual([]);
    expect(fs.readdirSync(a.experiment.mailbox.path)).toEqual([]);
  });
  it('rejects null, arrays, primitives and malformed directory identities before initialization', () => {
    const a = fixture();
    const malformed: unknown[] = [null, [], true, 1, 'manifest'];
    for (const key of ['root', 'mailbox', 'evidence', 'coordination'] as const) {
      for (const identity of [
        null,
        [],
        1,
        {},
        {...a.experiment[key], path: null},
        {...a.experiment[key], dev: 1},
        {...a.experiment[key], ino: null},
      ]) {
        malformed.push({...a.experiment, [key]: identity});
      }
    }
    for (const value of malformed) {
      fs.writeFileSync(a.manifestPath, JSON.stringify(value));
      expect(() => new IsolationGuard(a.manifestPath, a.experiment.mailbox.path)).toThrow();
      expect(fs.readdirSync(a.experiment.mailbox.path)).toEqual([]);
      expect(fs.readdirSync(a.experiment.evidence.path)).toEqual([]);
    }
  });
  it('Windows execution refuses before constructing the B1 mailbox', async () => {
    if (process.platform !== 'win32') {
      return;
    }
    const a = fixture();
    await expect(main(['--allowlist', a.manifestPath, '--mailbox', a.experiment.mailbox.path])).rejects.toThrow(
      'POSIX'
    );
    expect(fs.readdirSync(a.experiment.mailbox.path)).toEqual([]);
  });
  it('fixed-order HTTP bytes match the frozen executor digest across defaults and floating-point boundaries', () => {
    const req = request(randomUUID(), 'Unicode 图像\\n"quoted"');
    const config = experimentConfig(TEST_HTTP_PORT, '/isolated', req);
    const configuredRequest = config.requests.at(0);
    if (!configuredRequest) {
      throw new Error('B2A_TEST_CONFIG_REQUEST_REQUIRED');
    }
    for (const cfg of [0, -0, 0.1, 30, 1e-7]) {
      config.parameters.cfg_scale = cfg;
      for (const seed of [-1, 0, 0xffffffff]) {
        config.parameters.seed = seed;
        const value = {...configuredRequest, negativePrompt: undefined};
        const bytes = httpBody(config, value);
        expect(sha256(bytes)).toBe(requestDigest(config, value));
        expect(bytes.toString()).toMatch(
          /^\{"prompt":.*,"negative_prompt":"","width":1,"height":1,"steps":1,"cfg_scale":/
        );
      }
    }
  });
  it('builtin fake engine returns an actual valid PNG and never spawns an executable', async () => {
    const engine = new FakeEngine();
    const port = await engine.start();
    try {
      const body = Buffer.from('{"prompt":"fake"}');
      const bytes = await new Promise<Buffer>((resolveResponse, reject) => {
        const req = http.request({host: '127.0.0.1', port, path: '/sdapi/v1/txt2img', method: 'POST'}, res => {
          const chunks: Buffer[] = [];
          res.on('data', chunk => chunks.push(chunk));
          res.on('end', () => resolveResponse(Buffer.concat(chunks)));
        });
        req.on('error', reject);
        req.end(body);
      });
      const response: unknown = JSON.parse(bytes.toString());
      if (
        !response
        || typeof response !== 'object'
        || !('images' in response)
        || !Array.isArray(response.images)
      ) {
        throw new Error('B2A_TEST_IMAGES_REQUIRED');
      }
      const image = response.images.at(0);
      if (typeof image !== 'string') {
        throw new Error('B2A_TEST_IMAGE_REQUIRED');
      }
      expect(validatePng(Buffer.from(image, 'base64')).width).toBe(1);
      expect(engine.bodies).toEqual([body]);
    } finally {
      await engine.stop();
    }
  });
  it('stops a delayed fake response and releases its listener without waiting for the response timer', async () => {
    const engine = new FakeEngine('delayed', DELAYED_RESPONSE_MS);
    const port = await engine.start();
    let client: http.ClientRequest | undefined;
    let responseReceived = false;
    const settled = new Promise<void>(resolveClose => {
      client = http.request({host: '127.0.0.1', port, path: '/sdapi/v1/txt2img', method: 'POST'}, res => {
        responseReceived = true;
        res.resume();
      });
      client.on('error', () => {});
      client.once('close', resolveClose);
      client.end('{"prompt":"delayed cleanup"}');
    });
    try {
      await waitUntil(() => (engine.bodies.length === 1));
      await engine.stop();
      await settled;
      expect(responseReceived).toBe(false);
      await engine.stop();
      const probe = http.createServer();
      try {
        await new Promise<void>((resolveListen, reject) => {
          probe.once('error', reject);
          probe.listen(port, '127.0.0.1', resolveListen);
        });
      } finally {
        if (probe.listening) {
          await new Promise<void>((resolveClose, reject) => {
            probe.close(error => {
              if (error) {
                reject(error);
              } else {
                resolveClose();
              }
            });
          });
        }
      }
    } finally {
      client?.destroy();
      await engine.stop();
      await settled;
    }
  });
});

// B1 intentionally fails Windows. A skip is a visible unverified acceptance item, never a pass.
describe.skipIf(process.platform === 'win32')('B2-A POSIX real Mailbox/Evidence integration', () => {
  it(
    'actual CLI processes compete for one immutable worker lock',
    async () => {
      const a = fixture();
      const lock = join(a.experiment.coordination.path, 'worker.lock');
      const first = cliChild(a);
      let second: ReturnType<typeof cliChild> | undefined;
      try {
        await waitUntil(() => first.closed || fs.existsSync(lock));
        expect(first.spawnError).toBeUndefined();
        expect(first.closed).toBe(false);
        const owned = fs.readFileSync(lock);
        expect(first.child.pid).toBeGreaterThan(0);
        expect(first.child.spawnfile).toBe(process.execPath);
        expect(first.child.spawnargs).toEqual([
          process.execPath,
          '--import',
          join(resolve(process.cwd()), 'node_modules', 'tsx', 'dist', 'loader.mjs'),
          join(resolve(process.cwd()), 'scripts', 'image-worker-b2a.mjs'),
          '--allowlist',
          a.manifestPath,
          '--mailbox',
          a.experiment.mailbox.path,
          '--idle-scans',
          String(CLI_IDLE_SCANS),
        ]);
        const competitor = cliChild(a);
        second = competitor;
        expect(competitor.child.pid).not.toBe(first.child.pid);
        const exit = await competitor.wait();
        expect(competitor.spawnError).toBeUndefined();
        expect(exit.code).toBe(2);
        expect(competitor.stderr).toContain('LOCKED');
        expect(first.closed).toBe(false);
        expect(fs.readFileSync(lock)).toEqual(owned);
      } finally {
        await Promise.allSettled([first.terminate(), second?.terminate()]);
        expect(first.closed).toBe(true);
        expect(second?.closed ?? true).toBe(true);
      }
    },
    CHILD_TEST_TIMEOUT_MS
  );
  it(
    'SIGKILL leaves an actual CLI stale worker lock that another process cannot take over',
    async () => {
      const a = fixture();
      const lock = join(a.experiment.coordination.path, 'worker.lock');
      const first = cliChild(a);
      let restart: ReturnType<typeof cliChild> | undefined;
      try {
        await waitUntil(() => first.closed || fs.existsSync(lock));
        expect(first.spawnError).toBeUndefined();
        expect(first.closed).toBe(false);
        const owned = fs.readFileSync(lock);
        expect(first.child.pid).toBeGreaterThan(0);
        expect(first.child.kill('SIGKILL')).toBe(true);
        expect((await first.wait()).signal).toBe('SIGKILL');
        expect(fs.readFileSync(lock)).toEqual(owned);
        const restarted = cliChild(a);
        restart = restarted;
        const exit = await restarted.wait();
        expect(restarted.spawnError).toBeUndefined();
        expect(exit.code).toBe(2);
        expect(restarted.stderr).toContain('LOCKED');
        expect(fs.readFileSync(lock)).toEqual(owned);
      } finally {
        await Promise.allSettled([first.terminate(), restart?.terminate()]);
        expect(first.closed).toBe(true);
        expect(restart?.closed ?? true).toBe(true);
      }
    },
    CHILD_TEST_TIMEOUT_MS
  );
  it('invalid fake mode rejects before acquiring a worker lock', async () => {
    const a = fixture();
    const mode = 'invalid' as ConstructorParameters<typeof FakeEngine>[0];
    await expect(runExperiment(a.guard, {mode})).rejects.toThrow();
    expect(fs.existsSync(join(a.experiment.coordination.path, 'worker.lock'))).toBe(false);
    expect(fs.readdirSync(a.experiment.evidence.path)).toEqual([]);
    expect(fs.readdirSync(a.experiment.mailbox.path)).toEqual([]);
  });
  it('rejects protocol-valid oversized HTTP bytes before admission or execution', async () => {
    const a = fixture();
    const publisher = new TestPublisher(a.guard);
    const req = buildImageRequest({
      ...request(a.experiment.workerRunId),
      prompt: '图'.repeat(16384),
      negativePrompt: '像'.repeat(16384),
    });
    publisher.publishRequest(req);
    const execute = vi.spyOn(ImageRequestExecutor.prototype, 'execute');
    const report = await runExperiment(a.guard);
    expect(report.status).toBe('FAILED');
    expect(report.error).toBe('HTTP_BODY_LIMIT_EXCEEDED');
    expect(publisher.readAdmission(req.operationId)).toBeNull();
    expect(execute).not.toHaveBeenCalled();
  });
  it('serially consumes requests and does not consume another experiment or workerRunId', async () => {
    const a = fixture();
    const b = fixture();
    const pa = new TestPublisher(a.guard);
    const pb = new TestPublisher(b.guard);
    pa.publishRequest(request(a.experiment.workerRunId));
    pa.publishRequest(request(a.experiment.workerRunId));
    pa.publishRequest(request(randomUUID()));
    const foreign = request(b.experiment.workerRunId);
    pb.publishRequest(foreign);
    const report = await runExperiment(a.guard);
    expect(report.status).toBe('COMPLETED');
    expect(report.results).toHaveLength(2);
    expect(report.results.every(result => (result.outcome === 'SUCCEEDED'))).toBe(true);
    expect(pb.readAdmission(foreign.operationId)).toBeNull();
    for (const result of report.results) {
      expect(pa.readReceipt(result.operationId)?.outcome).toBe('SUCCEEDED');
    }
    const repeated = await runExperiment(a.guard);
    expect(repeated.results).toHaveLength(0);
    expect(fs.existsSync(join(a.experiment.coordination.path, 'worker.lock'))).toBe(false);
  });
  it('refuses concurrent workers and stale lock takeover; uncertain stop retains the lock', async () => {
    const a = fixture();
    const supervisor = new TestSupervisor(a.guard);
    supervisor.acquire();
    expect(() => new TestSupervisor(a.guard).acquire()).toThrow('LOCKED');
    await expect(runExperiment(a.guard)).rejects.toThrow('LOCKED');
    expect(() => supervisor.release(false)).toThrow('UNCERTAIN');
    expect(fs.existsSync(join(a.experiment.coordination.path, 'worker.lock'))).toBe(true);
    supervisor.release(true);
  });
  it('UNKNOWN stops the queue and never resubmits on restart', async () => {
    const a = fixture();
    const publisher = new TestPublisher(a.guard);
    const first = request(a.experiment.workerRunId);
    const next = request(a.experiment.workerRunId);
    publisher.publishRequest(first);
    publisher.publishRequest(next);
    const report = await runExperiment(a.guard, {mode: 'unknown'});
    expect(report.status).toBe('UNKNOWN_OUTCOME');
    expect(report.results).toHaveLength(1);
    const again = await runExperiment(a.guard);
    expect(again.status).toBe('UNKNOWN_OUTCOME');
    expect(again.results).toHaveLength(0);
  });
  it('foreign unresolved claim blocks smaller current work and leaves foreign unclaimed work untouched', async () => {
    const a = fixture();
    const publisher = new TestPublisher(a.guard);
    const foreignRun = randomUUID();
    const foreign = buildImageRequest({...request(foreignRun), operationId: LARGE_OPERATION_ID});
    const fresh = buildImageRequest({...request(a.experiment.workerRunId), operationId: SMALL_OPERATION_ID});
    const untouched = request(foreignRun);
    publisher.publishRequest(foreign);
    const claim = publisher.claim(foreign);
    publisher.publishRequest(untouched);
    publisher.publishRequest(fresh);
    const execute = vi.spyOn(ImageRequestExecutor.prototype, 'execute');
    const report = await runExperiment(a.guard);
    expect(report.status).toBe('UNKNOWN_OUTCOME');
    expect(report.results).toHaveLength(0);
    expect(execute).not.toHaveBeenCalled();
    expect(publisher.readAdmission(fresh.operationId)).toBeNull();
    expect(publisher.readAdmission(untouched.operationId)).toBeNull();
    expect(publisher.readAdmission(foreign.operationId)).toEqual(claim);
    expect(publisher.readReceipt(foreign.operationId)).toBeNull();
    expect((await runExperiment(a.guard)).status).toBe('UNKNOWN_OUTCOME');
    expect(execute).not.toHaveBeenCalled();
  });
  it('UNKNOWN blocks a newly inserted smaller UUID before any fresh claim', async () => {
    const a = fixture();
    const publisher = new TestPublisher(a.guard);
    const first = buildImageRequest({...request(a.experiment.workerRunId), operationId: LARGE_OPERATION_ID});
    publisher.publishRequest(first);
    expect((await runExperiment(a.guard, {mode: 'unknown'})).status).toBe('UNKNOWN_OUTCOME');
    const smaller = buildImageRequest({...request(a.experiment.workerRunId), operationId: SMALL_OPERATION_ID});
    publisher.publishRequest(smaller);
    const execute = vi.spyOn(ImageRequestExecutor.prototype, 'execute');
    const again = await runExperiment(a.guard);
    expect(again.status).toBe('UNKNOWN_OUTCOME');
    expect(again.results).toHaveLength(0);
    expect(execute).not.toHaveBeenCalled();
    expect(publisher.readAdmission(smaller.operationId)).toBeNull();
  });
  it('retained orphan UNKNOWN evidence blocks work after request and admission disappear', async () => {
    const a = fixture();
    const publisher = new TestPublisher(a.guard);
    const req = request(a.experiment.workerRunId);
    publisher.publishRequest(req);
    expect((await runExperiment(a.guard, {mode: 'unknown'})).status).toBe('UNKNOWN_OUTCOME');
    fs.unlinkSync(join(a.experiment.mailbox.path, 'requests', `${req.operationId}.json`));
    fs.rmSync(join(a.experiment.mailbox.path, 'admissions', req.operationId), {recursive: true});
    const fresh = request(a.experiment.workerRunId);
    publisher.publishRequest(fresh);
    const execute = vi.spyOn(ImageRequestExecutor.prototype, 'execute');
    const report = await runExperiment(a.guard);
    expect(report.status).toBe('FAILED');
    expect(report.error).toBe('B2A_ORPHANED_OPERATION_EVIDENCE');
    expect(publisher.readAdmission(fresh.operationId)).toBeNull();
    expect(execute).not.toHaveBeenCalled();
  });
  it('failed terminal response corruption is rejected even when the byte length is unchanged', async () => {
    const a = fixture();
    const publisher = new TestPublisher(a.guard);
    const req = request(a.experiment.workerRunId);
    publisher.publishRequest(req);
    const first = await runExperiment(a.guard, {mode: 'failed'});
    expect(first.status).toBe('STOPPED');
    const result = first.results.at(0);
    if (!result || !result.responsePath) {
      throw new Error('B2A_TEST_RESPONSE_REQUIRED');
    }
    const responsePath = result.responsePath;
    const original = fs.readFileSync(responsePath);
    fs.writeFileSync(responsePath, Buffer.alloc(original.length, 'x'));
    const execute = vi.spyOn(ImageRequestExecutor.prototype, 'execute');
    const report = await runExperiment(a.guard);
    expect(report.status).toBe('FAILED');
    expect(report.error).toBe('B2A_EVIDENCE_DIGEST_CONFLICT');
    expect(execute).not.toHaveBeenCalled();
  });
  it.each(['receipt', 'png', 'response', 'body', 'request binding'] as const)(
    'blocks successful restart with damaged %s without generation or republishing',
    async damage => {
      const a = fixture();
      const publisher = new TestPublisher(a.guard);
      const req = request(a.experiment.workerRunId);
      publisher.publishRequest(req);
      const first = await runExperiment(a.guard);
      expect(first.status).toBe('COMPLETED');
      const result = first.results.at(0);
      const final = publisher.readReceipt(req.operationId);
      if (!result || !final || !result.image || !result.responsePath) {
        throw new Error('B2A_TEST_SUCCESS_EVIDENCE_REQUIRED');
      }
      const image = result.image;
      const responsePath = result.responsePath;
      if (damage === 'receipt') {
        fs.unlinkSync(join(a.experiment.mailbox.path, 'receipts', req.operationId, `${final.receiptId}.json`));
      } else if (damage === 'png') {
        fs.unlinkSync(image.path);
      } else if (damage === 'response') {
        fs.writeFileSync(responsePath, 'corrupt response');
      } else if (damage === 'body') {
        fs.writeFileSync(join(dirname(responsePath), `${req.operationId}-b2a-body.json`), 'corrupt body');
      } else {
        const rebound = buildImageRequest({...req, requestId: randomUUID(), prompt: 'rebound prompt'});
        fs.writeFileSync(
          join(a.experiment.mailbox.path, 'requests', `${req.operationId}.json`),
          JSON.stringify(rebound)
        );
      }
      const execute = vi.spyOn(ImageRequestExecutor.prototype, 'execute');
      const publish = vi.spyOn(TestPublisher.prototype, 'publish');
      const again = await runExperiment(a.guard);
      expect(again.status).not.toBe('COMPLETED');
      expect(again.results).toHaveLength(0);
      expect(execute).not.toHaveBeenCalled();
      expect(publish).not.toHaveBeenCalled();
    }
  );
  it('live Control after request observation settles UNKNOWN and never reexecutes', async () => {
    const a = fixture();
    const publisher = new TestPublisher(a.guard);
    const req = request(a.experiment.workerRunId);
    publisher.publishRequest(req);
    const start = FakeEngine.prototype.start;
    const engines: FakeEngine[] = [];
    vi.spyOn(FakeEngine.prototype, 'start').mockImplementation(function (this: FakeEngine) {
      engines.push(this);
      return start.call(this);
    });
    const abort = new AbortController();
    const add = vi.spyOn(abort.signal, 'addEventListener');
    const remove = vi.spyOn(abort.signal, 'removeEventListener');
    const options = {mode: 'delayed' as const, signal: abort.signal};
    const running = runExperiment(a.guard, options).then(
      report => ({report, error: null}),
      (error: unknown) => ({report: null, error})
    );
    try {
      await waitUntil(() => {
        const observedEngine = engines.at(0);
        if (!observedEngine) {
          return false;
        }
        const bodies = observedEngine.bodies;
        return bodies.length === 1;
      });
      options.signal = new AbortController().signal;
      publisher.control(req.operationId);
      const settled = await running;
      if (!settled.report) {
        throw settled.error;
      }
      const report = settled.report;
      expect(report.status).toBe('UNKNOWN_OUTCOME');
      const result = report.results.at(0);
      if (!result) {
        throw new Error('B2A_TEST_RESULT_REQUIRED');
      }
      expect(result.outcome).toBe('UNKNOWN_OUTCOME');
      expect(result.submission).toBe('MAY_HAVE_BEEN_SENT');
      expect(result.endedAt).not.toBeNull();
      expect(report.engineClosed).toBe(true);
      const call = add.mock.calls.find(call => (call.at(0) === 'abort'));
      const listener = call?.at(1);
      if (!listener) {
        throw new Error('B2A_TEST_ABORT_LISTENER_REQUIRED');
      }
      expect(add).toHaveBeenCalledWith('abort', listener, {once: true});
      expect(remove).toHaveBeenCalledWith('abort', listener);
      const execute = vi.spyOn(ImageRequestExecutor.prototype, 'execute');
      expect((await runExperiment(a.guard)).status).toBe('UNKNOWN_OUTCOME');
      expect(execute).not.toHaveBeenCalled();
    } finally {
      // Abort is not settlement: finish cleanup before afterEach removes fixtures.
      abort.abort();
      await running;
    }
  });
  it.each(['initial', 'poll'] as const)(
    'cleans signal listener and timer when %s Control read throws',
    async stage => {
      const a = fixture();
      const publisher = new TestPublisher(a.guard);
      const req = request(a.experiment.workerRunId);
      publisher.publishRequest(req);
      const abort = new AbortController();
      const add = vi.spyOn(abort.signal, 'addEventListener');
      const remove = vi.spyOn(abort.signal, 'removeEventListener');
      const clear = vi.spyOn(globalThis, 'clearInterval');
      let reads = 0;
      const cancelled = vi.spyOn(TestPublisher.prototype, 'cancelled').mockImplementation(() => {
        reads++;
        if (stage === 'initial' || reads > 1) {
          throw new Error('TEST_CONTROL_READ_FAILED');
        }
        return false;
      });
      const report = await runExperiment(a.guard, {mode: 'delayed', signal: abort.signal});
      expect(report.status).toBe('FAILED');
      expect(report.error).toBe('TEST_CONTROL_READ_FAILED');
      expect(report.engineClosed).toBe(true);
      const call = add.mock.calls.find(call => (call.at(0) === 'abort'));
      const listener = call?.at(1);
      if (!listener) {
        throw new Error('B2A_TEST_ABORT_LISTENER_REQUIRED');
      }
      expect(remove).toHaveBeenCalledWith('abort', listener);
      if (stage === 'poll') {
        expect(clear).toHaveBeenCalled();
        const result = report.results.at(0);
        if (!result) {
          throw new Error('B2A_TEST_RESULT_REQUIRED');
        }
        expect(result.outcome).toBe('UNKNOWN_OUTCOME');
        expect(result.endedAt).not.toBeNull();
      } else {
        expect(report.results).toHaveLength(0);
      }
      const completedReads = reads;
      await delay(POLL_MS * 5);
      expect(reads).toBe(completedReads);
      cancelled.mockRestore();
      const execute = vi.spyOn(ImageRequestExecutor.prototype, 'execute');
      expect((await runExperiment(a.guard)).status).not.toBe('COMPLETED');
      expect(execute).not.toHaveBeenCalled();
    }
  );
  it('receipt retries select exactly one immutable object; content conflict and crash residue fail closed', () => {
    const a = fixture();
    const publisher = new TestPublisher(a.guard);
    const req = request(a.experiment.workerRunId);
    publisher.publishRequest(req);
    publisher.claim(req);
    const input = receipt(req);
    const first = publisher.publish(input);
    expect(new TestPublisher(a.guard).publish(input)).toEqual(first);
    expect(() => publisher.publish({...input, durationMs: 1})).toThrow('CONTENT_CONFLICT');
    expect(fs.readdirSync(join(a.experiment.mailbox.path, 'receipts', req.operationId))).toEqual([
      `${first.receiptId}.json`,
    ]);
    fs.writeFileSync(join(a.experiment.coordination.path, `${req.operationId}.publishing`), 'crash', {
      mode: PRIVATE_FILE_MODE,
    });
    expect(() => publisher.publish(input)).toThrow();
  });
  it('half-written admission and missing evidence are not interpreted as safe absence', async () => {
    const a = fixture();
    const publisher = new TestPublisher(a.guard);
    const req = request(a.experiment.workerRunId);
    publisher.publishRequest(req);
    fs.mkdirSync(join(a.experiment.mailbox.path, 'admissions', req.operationId), {mode: PRIVATE_DIRECTORY_MODE});
    const report = await runExperiment(a.guard);
    expect(report.status).toBe('FAILED');
    expect(report.results).toHaveLength(0);
    expect(report.error).not.toBeNull();
  });
  it('body digest mismatch rejects before even constructing HTTP request', async () => {
    const a = fixture();
    const req = request(a.experiment.workerRunId);
    const config = experimentConfig(TEST_HTTP_PORT, a.experiment.evidence.path, req);
    const configuredRequest = config.requests.at(0);
    if (!configuredRequest) {
      throw new Error('B2A_TEST_CONFIG_REQUEST_REQUIRED');
    }
    const store = new GuardedEvidenceStore(a.experiment.evidence.path);
    store.initialize();
    store.claimRun(req.workerRunId);
    const path = store.writeEvidence('b2a-body.json', Buffer.from('wrong body'));
    store.register(req.operationId, path, sha256('wrong body'), req.workerRunId);
    const spy = vi.spyOn(http, 'request');
    await expect(
      new ImageRequestExecutor(config, store, req.workerRunId, () => null).execute(configuredRequest)
    ).rejects.toThrow('PRECHECK');
    expect(spy).not.toHaveBeenCalled();
    expect(store.readOperation(req.operationId)).toBeNull();
  });
  it('cancellation before claim prevents execution; pre-aborted run stops cleanly', async () => {
    const a = fixture();
    const publisher = new TestPublisher(a.guard);
    const req = request(a.experiment.workerRunId);
    publisher.publishRequest(req);
    publisher.cancel(req.operationId, req.requestDigest);
    expect((await runExperiment(a.guard)).results).toHaveLength(0);
    const abort = new AbortController();
    abort.abort();
    expect((await runExperiment(a.guard, {signal: abort.signal})).status).toBe('STOPPED');
  });
  it('rejects symlink roots and identity changes before mailbox initialization', () => {
    const a = fixture();
    const link = join(a.experiment.root.path, 'linked');
    fs.symlinkSync(a.experiment.mailbox.path, link, 'dir');
    expect(() => new IsolationGuard(a.manifestPath, link)).toThrow();
  });
});
