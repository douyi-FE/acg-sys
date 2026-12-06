import {randomUUID} from 'node:crypto';
import * as fs from 'node:fs';
import {relative, isAbsolute, join, dirname, resolve} from 'node:path';
import {isDeepStrictEqual} from 'node:util';
import {setTimeout as delay} from 'node:timers/promises';
import {ImageRequestExecutor, requestDigest} from '../image-worker/executor';
import type {RequestResult} from '../image-worker/contracts';
import type {ImageWorkerRequest} from '../image-worker/protocol';
import {IsolationGuard, directoryIdentity, fail, readPrivate, writeExclusive} from './isolation';
import {buildImageReceipt, validateImageReceipt} from '../image-worker/protocol';
import {IMAGE_RESPONSE_MAX_BYTES, ImageResultValidator} from '../image-worker/validator';
import {PNG_MAX_BYTES, validatePng} from '../assets/png';
import {TestPublisher} from './publisher';
import type {ReceiptInput} from './publisher';
import {TestSupervisor} from './supervisor';
import {FakeEngine} from './fake-engine';
import {experimentConfig, GuardedEvidenceStore, httpBody, sha256} from './execution';

export interface RunReport {
  schema: 'acg-b2a-report/v1';
  workerRunId: string;
  status: 'COMPLETED' | 'STOPPED' | 'UNKNOWN_OUTCOME' | 'FAILED';
  events: {operationId: string; state: string; detail?: string}[];
  results: RequestResult[];
  engineClosed: boolean;
  error: string | null;
}
const CONTROL_POLL_MS = 20;
const IDLE_SCAN_MS = 20;
const BODY_MAX_BYTES = 65536;
const MAX_IDLE_SCANS = 100;

function relativeEvidence(root: string, absolute: string): string {
  if (!isAbsolute(absolute) || resolve(absolute) !== absolute) {
    fail('B2A_EVIDENCE_OUTSIDE_ROOT');
  }
  const path = relative(root, absolute);
  if (
    isAbsolute(path)
    || path.includes('\\')
    || path.split('/').some(part => !part || part === '..' || part === '.')
  ) {
    fail('B2A_EVIDENCE_OUTSIDE_ROOT');
  }
  return path;
}
function evidenceBytes(root: string, path: string, limit: number): Buffer {
  relativeEvidence(root, path);
  // Every directory below the allowlisted root must be private, not just the file.
  for (let current = dirname(path); ; current = dirname(current)) {
    directoryIdentity(current);
    if (current === root) {
      break;
    }
  }
  return readPrivate(path, limit);
}
function receiptInput(request: ImageWorkerRequest, result: RequestResult, root: string): ReceiptInput {
  if (!request || !result) {
    fail('B2A_RECEIPT_INPUT_REQUIRED');
  }
  const image = result.image;
  const responsePath = result.responsePath;
  return {
    requestId: request.requestId,
    operationId: request.operationId,
    workerRunId: result.workerRunId,
    requestDigest: request.requestDigest,
    protocolDigest: request.protocolDigest,
    outcome: result.outcome,
    submission: result.submission,
    executionFinished: result.endedAt !== null,
    startedAt: result.startedAt,
    endedAt: result.endedAt,
    durationMs: Math.floor(result.durationMs),
    enginePid: result.enginePid,
    httpStatus: result.httpStatus,
    engineExit: null,
    executionConfigDigest: result.executionConfigDigest ?? fail('B2A_CONFIG_DIGEST_MISSING'),
    response: responsePath
      ? {
          path: relativeEvidence(root, responsePath),
          bodySha256: result.responseSha256,
          sizeBytes: evidenceBytes(root, responsePath, IMAGE_RESPONSE_MAX_BYTES).length,
        }
      : null,
    image: image ? {...image, path: relativeEvidence(root, image.path)} : null,
    evidence: [],
    error: result.error,
  };
}

/** Read-only reconciliation: ambiguous publication is never repaired by republishing. */
function preflight(
  publisher: TestPublisher,
  store: GuardedEvidenceStore,
  guard: IsolationGuard,
  workerRunId: string,
  report: RunReport
): boolean {
  if (!guard || !report || !report.events) {
    fail('B2A_PREFLIGHT_INPUT_REQUIRED');
  }
  const spec = guard.spec;
  if (!spec || !spec.mailbox || !spec.coordination || !spec.evidence) {
    fail('B2A_EXPERIMENT_SPEC_REQUIRED');
  }
  const mailbox = spec.mailbox;
  const coordination = spec.coordination;
  const evidence = spec.evidence;
  const events = report.events;
  const requests = publisher.requests();
  const requestIds = new Set(requests.map(request => request.operationId));
  const operationHashes = new Set(requests.map(request => sha256(request.operationId)));
  for (const name of fs.readdirSync(join(evidence.path, 'operations'))) {
    if (!operationHashes.has(name)) {
      fail('B2A_ORPHANED_OPERATION_EVIDENCE');
    }
  }
  for (const operationId of fs.readdirSync(join(mailbox.path, 'receipts'))) {
    if (!requestIds.has(operationId)) {
      fail('B2A_ORPHANED_RECEIPT');
    }
  }
  for (const name of fs.readdirSync(coordination.path)) {
    for (const suffix of ['.receipt.json', '.publishing']) {
      if (name.endsWith(suffix) && !requestIds.has(name.slice(0, -suffix.length))) {
        fail('B2A_ORPHANED_PUBLICATION');
      }
    }
  }
  // A claim whose request disappeared is not safe absence, even for an old run.
  for (const operationId of fs.readdirSync(join(mailbox.path, 'admissions'))) {
    if (!requestIds.has(operationId)) {
      fail('B2A_ADMISSION_REQUEST_MISSING');
    }
  }
  for (const request of requests) {
    const admission = publisher.readAdmission(request.operationId);
    const previous = store.readOperation(request.operationId);
    if (!admission) {
      if (
        previous
        || fs.existsSync(join(mailbox.path, 'admissions', request.operationId))
        || fs.existsSync(join(coordination.path, `${request.operationId}.receipt.json`))
        || fs.existsSync(join(coordination.path, `${request.operationId}.publishing`))
        || fs.existsSync(join(mailbox.path, 'receipts', request.operationId))
      ) {
        fail('B2A_MISSING_ADMISSION');
      }
      continue;
    }
    if (
      admission.operationId !== request.operationId
      || admission.requestDigest !== request.requestDigest
      || (admission.decision === 'CLAIMED' && admission.workerRunId !== request.workerRunId)
    ) {
      fail('B2A_ADMISSION_BINDING_CONFLICT');
    }
    if (admission.decision !== 'CLAIMED') {
      if (previous || publisher.readReceipt(request.operationId)) {
        fail('B2A_CANCELLED_RESULT_CONFLICT');
      }
      continue;
    }
    if (!previous || previous.endedAt === null) {
      events.push({operationId: request.operationId, state: 'UNRESOLVED_CLAIM_BLOCKED'});
      report.status = 'UNKNOWN_OUTCOME';
      return false;
    }
    const root = evidence.path;
    const config = experimentConfig(0, root, request);
    const configuredRequest = config.requests.at(0);
    if (!configuredRequest) {
      fail('B2A_CONFIG_REQUEST_REQUIRED');
    }
    const body = httpBody(config, configuredRequest);
    if (
      previous.operationId !== request.operationId
      || previous.workerRunId !== request.workerRunId
      || previous.requestDigest !== sha256(body)
      || !previous.executionConfigDigest
    ) {
      fail('B2A_RESULT_BINDING_CONFLICT');
    }
    if (previous.outcome === 'UNKNOWN_OUTCOME') {
      events.push({operationId: request.operationId, state: 'UNRESOLVED_CLAIM_BLOCKED'});
      report.status = 'UNKNOWN_OUTCOME';
      return false;
    }
    if (request.workerRunId !== workerRunId) {
      // No persisted historical config/port is available to independently verify
      // its execution identity. Never compare it to this run's ephemeral port.
      events.push({operationId: request.operationId, state: 'FOREIGN_TERMINAL_CLAIM_BLOCKED'});
      report.status = 'STOPPED';
      return false;
    }
    const receipt = publisher.readReceipt(request.operationId);
    if (!receipt || !receipt.executionFinished) {
      fail('B2A_COMPLETE_RECEIPT_REQUIRED');
    }
    validateImageReceipt(receipt, request);
    const indexed = validateImageReceipt(
      JSON.parse(readPrivate(join(coordination.path, `${request.operationId}.receipt.json`)).toString()),
      request
    );
    const finals = fs
      .readdirSync(join(mailbox.path, 'receipts', request.operationId))
      .filter(name => name.endsWith('.json'));
    const final = finals.at(0);
    if (
      !isDeepStrictEqual(indexed, receipt)
      || finals.length !== 1
      || !final
      || final !== `${receipt.receiptId}.json`
      || fs.existsSync(join(coordination.path, `${request.operationId}.publishing`))
    ) {
      fail('B2A_RECEIPT_PUBLICATION_CONFLICT');
    }
    const bodyDirectory = join(evidence.path, 'runs');
    const retainedBodies: string[] = [];
    for (const name of fs.readdirSync(bodyDirectory)) {
      const directory = join(bodyDirectory, name);
      directoryIdentity(directory);
      const bodyPath = join(directory, `${request.operationId}-b2a-body.json`);
      if (fs.existsSync(bodyPath)) {
        retainedBodies.push(bodyPath);
      }
    }
    const bodyPath = retainedBodies.at(0);
    if (retainedBodies.length !== 1 || !bodyPath) {
      fail('B2A_BODY_EVIDENCE_REQUIRED');
    }
    const actualBody = evidenceBytes(root, bodyPath, BODY_MAX_BYTES);
    if (!actualBody.equals(body) || sha256(actualBody) !== previous.requestDigest) {
      fail('B2A_EVIDENCE_DIGEST_CONFLICT');
    }
    const retainedResponsePath = previous.responsePath;
    const response = retainedResponsePath
      ? evidenceBytes(root, retainedResponsePath, IMAGE_RESPONSE_MAX_BYTES)
      : null;
    if (
      (response && (sha256(response) !== previous.responseSha256
        || dirname(retainedResponsePath ?? '') !== dirname(bodyPath)))
      || (!response && previous.responseSha256 !== null)
    ) {
      fail('B2A_EVIDENCE_DIGEST_CONFLICT');
    }
    if (previous.outcome === 'SUCCEEDED') {
      const responsePath = previous.responsePath;
      const previousImage = previous.image;
      const httpStatus = previous.httpStatus;
      if (!responsePath || !response || !previousImage || httpStatus === null || previous.error !== null) {
        fail('B2A_SUCCESS_EVIDENCE_REQUIRED');
      }
      const image = evidenceBytes(root, previousImage.path, PNG_MAX_BYTES);
      const info = validatePng(image);
      const validated = new ImageResultValidator(config.parameters).validateResponse(httpStatus, response);
      const {path: imagePath, ...expectedInfo} = previousImage;
      if (
        !isDeepStrictEqual(info, expectedInfo)
        || !image.equals(validated.bytes)
        || dirname(imagePath) !== dirname(responsePath)
      ) {
        fail('B2A_IMAGE_EVIDENCE_CONFLICT');
      }
    }
    const expected = buildImageReceipt({...receiptInput(request, previous, root), receiptId: receipt.receiptId});
    if (!isDeepStrictEqual(expected, receipt)) {
      fail('B2A_RECEIPT_RESULT_CONFLICT');
    }
    if (previous.outcome !== 'SUCCEEDED') {
      report.status = 'STOPPED';
      return false;
    }
  }
  return true;
}

/** Only builtin fake execution. No FileStore or business service imports. */
export async function runExperiment(
  guard: IsolationGuard,
  options: {
    mode?: ConstructorParameters<typeof FakeEngine>[0];
    signal?: AbortSignal;
    idleScans?: number;
  } = {}
): Promise<RunReport> {
  if (!guard || !options) {
    fail('B2A_RUN_INPUT_REQUIRED');
  }
  guard.requirePosix();
  const idleScans = options.idleScans ?? 1;
  if (!Number.isSafeInteger(idleScans) || idleScans < 1 || idleScans > MAX_IDLE_SCANS) {
    fail('B2A_IDLE_LIMIT_INVALID');
  }
  const spec = guard.spec;
  if (!spec || !spec.evidence || !spec.coordination) {
    fail('B2A_EXPERIMENT_SPEC_REQUIRED');
  }
  const evidence = spec.evidence;
  const coordination = spec.coordination;
  const signal = options.signal;
  const engine = new FakeEngine(options.mode);
  const supervisor = new TestSupervisor(guard);
  const workerRunId = supervisor.acquire();
  const report: RunReport = {
    schema: 'acg-b2a-report/v1',
    workerRunId,
    status: 'COMPLETED',
    events: [],
    results: [],
    engineClosed: false,
    error: null,
  };
  try {
    const publisher = new TestPublisher(guard);
    const store = new GuardedEvidenceStore(evidence.path);
    store.initialize();
    store.claimRun(workerRunId);
    const port = await engine.start();
    const seen = new Set<string>();
    let idle = 0;
    while (idle < idleScans) {
      supervisor.assertHeld();
      if (signal?.aborted) {
        report.status = 'STOPPED';
        break;
      }
      if (!preflight(publisher, store, guard, workerRunId, report)) {
        break;
      }
      let consumed = false;
      for (const request of publisher.requests()) {
        if (request.workerRunId !== workerRunId || seen.has(request.operationId)) {
          continue;
        }
        if (signal?.aborted) {
          report.status = 'STOPPED';
          break;
        }
        seen.add(request.operationId);
        const admission = publisher.readAdmission(request.operationId);
        if (admission) {
          report.events.push({operationId: request.operationId, state: 'ALREADY_DECIDED_NO_REEXECUTION'});
          continue;
        }
        const image = request.image;
        if (!image || image.width !== 1 || image.height !== 1) {
          fail('B2A_FAKE_DIMENSION_MISMATCH');
        }
        const config = experimentConfig(port, evidence.path, request);
        const configuredRequest = config.requests.at(0);
        if (!configuredRequest) {
          fail('B2A_CONFIG_REQUEST_REQUIRED');
        }
        const body = httpBody(config, configuredRequest);
        const digest = sha256(body);
        if (requestDigest(config, configuredRequest) !== digest) {
          fail('HTTP_BODY_PRECHECK_CONFLICT');
        }
        // Rescan requests inserted after the outer scan, irrespective of UUID order.
        if (!preflight(publisher, store, guard, workerRunId, report)) {
          break;
        }
        const claim = publisher.claim(request);
        if (
          claim.operationId !== request.operationId
          || claim.requestDigest !== request.requestDigest
          || (claim.decision === 'CLAIMED' && claim.workerRunId !== workerRunId)
        ) {
          fail('B2A_ADMISSION_BINDING_CONFLICT');
        }
        if (
          claim.decision !== 'CLAIMED'
          || claim.workerRunId !== workerRunId
          || claim.requestDigest !== request.requestDigest
        ) {
          report.events.push({operationId: request.operationId, state: 'CLAIM_LOST'});
          continue;
        }
        consumed = true;
        report.events.push({operationId: request.operationId, state: 'CLAIMED'});
        guard.check();
        const path = store.writeEvidence(`${request.operationId}-b2a-body.json`, body);
        store.register(request.operationId, path, digest, workerRunId);
        const abort = new AbortController();
        const cancel = () => abort.abort();
        let timer: ReturnType<typeof setInterval> | undefined;
        let controlError: unknown;
        let controlFailed = false;
        let result: RequestResult;
        try {
          signal?.addEventListener('abort', cancel, {once: true});
          if (signal?.aborted || publisher.cancelled(request.operationId)) {
            cancel();
          }
          timer = setInterval(() => {
            try {
              if (publisher.cancelled(request.operationId)) {
                cancel();
              }
            } catch (error) {
              controlFailed = true;
              controlError = error;
              cancel();
            }
          }, CONTROL_POLL_MS);
          // Abort is not settlement: await durable executor evidence before releasing ownership.
          result = await new ImageRequestExecutor(config, store, workerRunId, () => null).execute(
            configuredRequest,
            abort.signal
          );
        } finally {
          if (timer !== undefined) {
            clearInterval(timer);
          }
          signal?.removeEventListener('abort', cancel);
        }
        report.results.push(result);
        if (controlFailed) {
          throw controlError;
        }
        if (result.requestDigest !== digest) {
          fail('B2A_RESULT_BODY_CONFLICT');
        }
        supervisor.assertHeld();
        publisher.publish(receiptInput(request, result, evidence.path));
        report.events.push({operationId: request.operationId, state: result.outcome});
        if (result.outcome !== 'SUCCEEDED') {
          report.status = result.outcome === 'UNKNOWN_OUTCOME' ? 'UNKNOWN_OUTCOME' : 'STOPPED';
          break;
        }
      }
      if (report.status !== 'COMPLETED') {
        break;
      }
      idle = consumed ? 0 : idle + 1;
      if (idle < idleScans) {
        await delay(IDLE_SCAN_MS);
      }
    }
  } catch (error) {
    report.status = 'FAILED';
    report.error = error instanceof Error ? error.message : String(error);
  } finally {
    try {
      await engine.stop();
      report.engineClosed = true;
      supervisor.release(true);
    } catch (error) {
      report.status = 'FAILED';
      report.error = `STOP_UNCERTAIN: ${String(error)}`;
    }
    // Retained immutable report. Failure to persist is NOT reported as a successful run.
    guard.check();
    writeExclusive(join(coordination.path, `report-${randomUUID()}.json`), Buffer.from(JSON.stringify(report)));
  }
  return report;
}
