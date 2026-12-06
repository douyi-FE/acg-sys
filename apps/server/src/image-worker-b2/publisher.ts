import * as fs from 'node:fs';
import { join } from 'node:path';
import { Mailbox } from '../image-worker/mailbox';
import { buildImageReceipt, validateImageReceipt } from '../image-worker/protocol';
import type { ImageWorkerReceipt, ImageWorkerRequest } from '../image-worker/protocol';
import { IsolationGuard, fail, readPrivate, writeExclusive } from './isolation';

export type ReceiptInput = Omit<ImageWorkerReceipt, 'schemaVersion' | 'receiptId' | 'receiptDigest'>;
const OP = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const JSON_SUFFIX = '.json';

function guardPaths(guard: IsolationGuard): { mailbox: string; coordination: string; } {
  if (!guard) {
    fail('ISOLATION_ALLOWLIST_REQUIRED');
  }
  const spec = guard.spec;
  if (!spec || !spec.mailbox || !spec.coordination) {
    fail('ISOLATION_LAYOUT_MISMATCH');
  }
  const { mailbox, coordination } = spec;
  return {mailbox: mailbox.path, coordination: coordination.path};
}

/** Local protocol proxy. B2-A does not implement IPC credentials or OS write isolation. */
export class TestPublisher {
  private readonly mailbox: Mailbox;
  constructor(private readonly guard: IsolationGuard) {
    if (!guard) {
      fail('ISOLATION_ALLOWLIST_REQUIRED');
    }
    guard.requirePosix();
    this.mailbox = new Mailbox(guardPaths(guard).mailbox);
    this.mailbox.initialize();
  }
  publishRequest(request: ImageWorkerRequest): void {
    this.guard.check();
    this.mailbox.publishRequest(request);
  }
  cancel(operationId: string, digest: string): void {
    this.guard.check();
    this.mailbox.cancelAdmission(operationId, digest, 'B2A_TEST_CANCEL');
  }
  control(operationId: string): void {
    this.guard.check();
    this.mailbox.publishControlIntent(operationId, 'B2A_TEST_CANCEL');
  }
  requests(): ImageWorkerRequest[] {
    this.guard.check();
    return fs.readdirSync(join(guardPaths(this.guard).mailbox, 'requests')).sort().flatMap(name => {
      if (!name.endsWith(JSON_SUFFIX) || !OP.test(name.slice(0, -JSON_SUFFIX.length))) {
        return [];
      }
      const operationId = name.slice(0, -JSON_SUFFIX.length);
      const request = this.mailbox.readRequest(operationId);
      if (!request || request.operationId !== operationId) {
        fail('B2A_REQUEST_FILENAME_CONFLICT');
      }
      return [request];
    });
  }
  readAdmission(operationId: string) {
    this.guard.check();
    return this.mailbox.readAdmission(operationId);
  }
  claim(request: ImageWorkerRequest) {
    this.guard.check();
    if (!request) {
      fail('B2A_REQUEST_REQUIRED');
    }
    return this.mailbox.claimAdmission(request.operationId, request.requestDigest, request.workerRunId);
  }
  cancelled(operationId: string): boolean {
    this.guard.check();
    return this.mailbox.readControlIntents(operationId).length > 0;
  }
  readReceipt(operationId: string): ImageWorkerReceipt | null {
    this.guard.check();
    if (typeof operationId !== 'string' || !OP.test(operationId)) {
      fail('B2A_OPERATION_INVALID');
    }
    const paths = guardPaths(this.guard);
    const path = join(paths.coordination, `${operationId}.receipt.json`);
    const lock = join(paths.coordination, `${operationId}.publishing`);
    try {
      fs.lstatSync(lock);
      fail('B2A_PUBLICATION_UNCERTAIN_NO_TAKEOVER');
    }
    catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        throw error;
      }
    }
    const directory = join(paths.mailbox, 'receipts', operationId);
    let finals: string[] = [];
    try {
      finals = fs.readdirSync(directory).filter(name => name.endsWith(JSON_SUFFIX));
    }
    catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        throw error;
      }
    }
    let receipt: ImageWorkerReceipt | null = null;
    try {
      receipt = validateImageReceipt(JSON.parse(readPrivate(path).toString()));
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        throw error;
      }
      if (finals.length) {
        fail('B2A_UNINDEXED_OR_MULTIPLE_RECEIPTS');
      }
      return null;
    }
    if (!receipt || receipt.operationId !== operationId
      || !receipt.executionFinished || receipt.endedAt === null) {
      fail('B2A_RECEIPT_SLOT_CONFLICT');
    }
    const finalName = finals.at(0);
    if (finals.length !== 1 || finalName !== `${receipt.receiptId}.json`) {
      fail('B2A_UNINDEXED_OR_MULTIPLE_RECEIPTS');
    }
    const confirmed = this.mailbox.readReceipt(operationId, receipt.receiptId);
    if (!confirmed || JSON.stringify(confirmed) !== JSON.stringify(receipt)) {
      fail('B2A_RECEIPT_READBACK_CONFLICT');
    }
    return confirmed;
  }
  publish(input: ReceiptInput): ImageWorkerReceipt {
    this.guard.check();
    if (!input || typeof input.operationId !== 'string' || !OP.test(input.operationId)) {
      fail('B2A_OPERATION_INVALID');
    }
    if (!input.executionFinished || input.endedAt === null) {
      fail('B2A_INTERMEDIATE_RECEIPT_REJECTED');
    }
    const paths = guardPaths(this.guard);
    const root = paths.coordination;
    const slot = join(root, `${input.operationId}.receipt.json`);
    const lock = join(root, `${input.operationId}.publishing`);
    // No stale lock takeover: a crash here is an explicit uncertain publication.
    writeExclusive(lock, Buffer.from('B2A_PUBLISHING'));
    try {
      const directory = join(paths.mailbox, 'receipts', input.operationId);
      let finals: string[] = [];
      try {
        finals = fs.readdirSync(directory).filter(name => name.endsWith('.json'));
      }
      catch (error) {
        if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
          throw error;
        }
      }
      let selected: ImageWorkerReceipt | null = null;
      try {
        selected = validateImageReceipt(JSON.parse(readPrivate(slot).toString()));
      }
      catch (error) {
        if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
          throw error;
        }
      }
      if (finals.length > 1 || (!selected && finals.length)) {
        fail('B2A_UNINDEXED_OR_MULTIPLE_RECEIPTS');
      }
      const candidate = buildImageReceipt({...input, ...(selected ? {receiptId: selected.receiptId} : {})});
      if (selected && JSON.stringify(candidate) !== JSON.stringify(selected)) {
        fail('B2A_RECEIPT_CONTENT_CONFLICT');
      }
      if (!selected) {
        writeExclusive(slot, Buffer.from(JSON.stringify(candidate)));
        selected = candidate;
      }
      if (finals.length && finals.at(0) !== `${selected.receiptId}.json`) {
        fail('B2A_RECEIPT_SLOT_CONFLICT');
      }
      this.mailbox.publishReceipt(selected);
      const confirmed = this.mailbox.readReceipt(input.operationId, selected.receiptId);
      if (!confirmed || JSON.stringify(confirmed) !== JSON.stringify(selected)) {
        fail('B2A_RECEIPT_READBACK_CONFLICT');
      }
      return confirmed;
    } finally {
      fs.unlinkSync(lock);
    }
  }
}
