import * as fs from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { fail, IsolationGuard, readPrivate, writeExclusive } from './isolation';

/** Test-only qualification. NOT systemd, MAC, GPU fencing or external authorization. */
export class TestSupervisor {
  private lease: { path: string; token: string; dev: bigint; ino: bigint; } | null = null;
  constructor(private readonly guard: IsolationGuard) {
    if (!guard) {
      fail('ISOLATION_ALLOWLIST_REQUIRED');
    }
  }
  acquire(): string {
    this.guard.requirePosix();
    if (this.lease) {
      fail('B2A_LEASE_ALREADY_HELD');
    }
    const spec = this.guard.spec;
    if (!spec || !spec.coordination) {
      fail('ISOLATION_LAYOUT_MISMATCH');
    }
    const path = join(spec.coordination.path, 'worker.lock');
    const token = randomUUID();
    try {
      writeExclusive(path, Buffer.from(token));
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'EEXIST') {
        fail('B2A_WORKER_LOCKED_NO_TAKEOVER');
      }
      throw error;
    }
    const stat = fs.lstatSync(path, {bigint: true});
    this.lease = {path, token, dev: stat.dev, ino: stat.ino};
    return spec.workerRunId;
  }
  assertHeld(): void {
    this.guard.check();
    if (!this.lease) {
      fail('B2A_NO_RUN_QUALIFICATION');
    }
    const stat = fs.lstatSync(this.lease.path, {bigint: true});
    if (stat.dev !== this.lease.dev || stat.ino !== this.lease.ino
      || readPrivate(this.lease.path).toString() !== this.lease.token) {
      fail('B2A_LEASE_IDENTITY_CHANGED');
    }
  }
  release(stopped: boolean): void {
    if (!stopped) {
      fail('B2A_STOP_UNCERTAIN_LOCK_RETAINED');
    }
    this.assertHeld();
    fs.unlinkSync(this.lease!.path);
    const spec = this.guard.spec;
    if (!spec || !spec.coordination) {
      fail('ISOLATION_LAYOUT_MISMATCH');
    }
    const fd = fs.openSync(spec.coordination.path, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    this.lease = null;
  }
}
