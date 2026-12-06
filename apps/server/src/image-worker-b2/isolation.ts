import * as fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';

export interface DirectoryIdentity { path: string; dev: string; ino: string; }
export interface Experiment {
  schema: 'acg-b2a-isolated/v1';
  engine: 'builtin-fake-only';
  workerRunId: string;
  root: DirectoryIdentity;
  mailbox: DirectoryIdentity;
  evidence: DirectoryIdentity;
  coordination: DirectoryIdentity;
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const IDENTITY_INTEGER = /^(0|[1-9][0-9]*)$/;
const DIRECTORY_MODE = 0o700;
const FILE_MODE = 0o600;
const UNSAFE_ANCESTOR_MODE = 0o022;
const PRIVATE_MODE_MASK = 0o077n;
export const PRIVATE_FILE_MAX_BYTES = 1048576;
export function fail(code: string): never {
  throw new Error(code);
}

export function directoryIdentity(path: string): DirectoryIdentity {
  if (typeof path !== 'string' || !path || !isAbsolute(path) || resolve(path) !== path) {
    fail('ISOLATION_ABSOLUTE_PATH_REQUIRED');
  }
  for (let current = path; ; current = dirname(current)) {
    const stat = fs.lstatSync(current);
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      fail('ISOLATION_UNSAFE_DIRECTORY');
    }
    if (process.platform !== 'win32'
      && ((stat.uid !== process.getuid!() && stat.uid !== 0) || (stat.mode & UNSAFE_ANCESTOR_MODE))) {
      fail('ISOLATION_UNSAFE_ANCESTOR');
    }
    if (dirname(current) === current) {
      break;
    }
  }
  const stat = fs.lstatSync(path, {bigint: true});
  if (process.platform !== 'win32'
    && (stat.uid !== BigInt(process.getuid!()) || (stat.mode & PRIVATE_MODE_MASK))) {
    fail('ISOLATION_PRIVATE_DIRECTORY_REQUIRED');
  }
  if (fs.realpathSync(path) !== path) {
    fail('ISOLATION_REALPATH_MISMATCH');
  }
  return {path, dev: stat.dev.toString(), ino: stat.ino.toString()};
}

/** Provision NEW fixtures only. Cannot stamp an existing production directory as a test root. */
export function prepareExperiment(parent: string): { manifestPath: string; experiment: Experiment; } {
  directoryIdentity(parent);
  const rootPath = join(parent, `b2a-${randomUUID()}`);
  fs.mkdirSync(rootPath, {mode: DIRECTORY_MODE});
  for (const name of ['mailbox', 'evidence', 'coordination']) {
    fs.mkdirSync(join(rootPath, name), {mode: DIRECTORY_MODE});
  }
  const experiment: Experiment = {
    schema: 'acg-b2a-isolated/v1', engine: 'builtin-fake-only', workerRunId: randomUUID(),
    root: directoryIdentity(rootPath), mailbox: directoryIdentity(join(rootPath, 'mailbox')),
    evidence: directoryIdentity(join(rootPath, 'evidence')),
    coordination: directoryIdentity(join(rootPath, 'coordination')),
  };
  const manifestPath = join(rootPath, 'allowlist.json');
  writeExclusive(manifestPath, Buffer.from(JSON.stringify(experiment)));
  return {manifestPath, experiment};
}

export function writeExclusive(path: string, bytes: Buffer): void {
  const fd = fs.openSync(path, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL
    | (fs.constants.O_NOFOLLOW ?? 0), FILE_MODE);
  try {
    fs.writeFileSync(fd, bytes);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  if (process.platform !== 'win32') {
    const dir = fs.openSync(dirname(path), fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
    try {
      fs.fsyncSync(dir);
    } finally {
      fs.closeSync(dir);
    }
  }
}

export function readPrivate(path: string, limit = PRIVATE_FILE_MAX_BYTES): Buffer {
  if (!Number.isSafeInteger(limit) || limit < 0) {
    fail('ISOLATION_FILE_LIMIT_INVALID');
  }
  const stat = fs.lstatSync(path, {bigint: true});
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1n || stat.size > BigInt(limit)
    || (process.platform !== 'win32' && (stat.uid !== BigInt(process.getuid!()) || (stat.mode & PRIVATE_MODE_MASK)))) {
    fail('ISOLATION_UNSAFE_FILE');
  }
  const fd = fs.openSync(path, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | fs.constants.O_NONBLOCK);
  try {
    const before = fs.fstatSync(fd, {bigint: true});
    if (before.dev !== stat.dev || before.ino !== stat.ino || before.size !== stat.size) {
      fail('ISOLATION_FILE_CHANGED');
    }
    const bytes = Buffer.alloc(Number(before.size));
    let offset = 0;
    while (offset < bytes.length) {
      const count = fs.readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (!count) {
        fail('ISOLATION_FILE_CHANGED');
      }
      offset += count;
    }
    if (fs.readSync(fd, Buffer.alloc(1), 0, 1, offset)) {
      fail('ISOLATION_FILE_CHANGED');
    }
    const after = fs.fstatSync(fd, {bigint: true});
    if (bytes.length > limit || after.size !== before.size || after.mtimeNs !== before.mtimeNs
      || after.ctimeNs !== before.ctimeNs) {
      fail('ISOLATION_FILE_CHANGED');
    }
    return bytes;
  } finally {
    fs.closeSync(fd);
  }
}

function exactObject(value: unknown, fields: readonly string[]): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    fail('ISOLATION_ALLOWLIST_OBJECT_INVALID');
  }
  const object = value as Record<string, unknown>;
  if (Object.keys(object).length !== fields.length
    || fields.some(field => !Object.hasOwn(object, field))) {
    fail('ISOLATION_ALLOWLIST_FIELDS_INVALID');
  }
  return object;
}

function validateDirectoryIdentity(value: unknown): DirectoryIdentity {
  const object = exactObject(value, ['path', 'dev', 'ino']);
  const { path, dev, ino } = object;
  if (typeof path !== 'string' || !path || !isAbsolute(path) || resolve(path) !== path
    || typeof dev !== 'string' || !IDENTITY_INTEGER.test(dev)
    || typeof ino !== 'string' || !IDENTITY_INTEGER.test(ino)) {
    fail('ISOLATION_DIRECTORY_IDENTITY_INVALID');
  }
  return {path, dev, ino};
}

/** Explicit allowlist is mandatory; no environment variables or disable flag are consulted. */
export class IsolationGuard {
  private readonly experiment: Experiment;
  constructor(manifestPath: string, mailboxPath: string) {
    if (typeof manifestPath !== 'string' || typeof mailboxPath !== 'string'
      || !manifestPath || !mailboxPath) {
      fail('ISOLATION_ALLOWLIST_REQUIRED');
    }
    if (!isAbsolute(manifestPath) || resolve(manifestPath) !== manifestPath) {
      fail('ISOLATION_MANIFEST_PATH');
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(readPrivate(manifestPath).toString('utf8'));
    }
    catch (error) {
      if (error instanceof SyntaxError) {
        throw new Error('ISOLATION_ALLOWLIST_JSON_INVALID', {cause: error});
      }
      throw error;
    }
    const value = exactObject(parsed, [
      'schema', 'engine', 'workerRunId', 'root', 'mailbox', 'evidence', 'coordination',
    ]);
    const root = validateDirectoryIdentity(value.root);
    const mailbox = validateDirectoryIdentity(value.mailbox);
    const evidence = validateDirectoryIdentity(value.evidence);
    const coordination = validateDirectoryIdentity(value.coordination);
    const workerRunId = value.workerRunId;
    if (value.schema !== 'acg-b2a-isolated/v1' || value.engine !== 'builtin-fake-only'
      || typeof workerRunId !== 'string' || !UUID.test(workerRunId)
      || !basename(root.path).startsWith('b2a-') || !UUID.test(basename(root.path).slice('b2a-'.length))
      || manifestPath !== join(root.path, 'allowlist.json')
      || mailboxPath !== mailbox.path) {
      fail('ISOLATION_ALLOWLIST_MISMATCH');
    }
    for (const [key, child] of [['mailbox', mailbox], ['evidence', evidence],
      ['coordination', coordination]] as const) {
      if (child.path !== join(root.path, key)) {
        fail('ISOLATION_LAYOUT_MISMATCH');
      }
    }
    // A fixture must live under the explicit private parent, not a symlink or shared /tmp.
    directoryIdentity(dirname(root.path));
    this.experiment = {schema: 'acg-b2a-isolated/v1', engine: 'builtin-fake-only',
      workerRunId, root, mailbox, evidence, coordination};
    this.check();
  }
  get spec(): Experiment {
    return structuredClone(this.experiment);
  }
  check(): void {
    for (const expected of [this.experiment.root, this.experiment.mailbox,
      this.experiment.evidence, this.experiment.coordination]) {
      const actual = directoryIdentity(expected.path);
      if (actual.dev !== expected.dev || actual.ino !== expected.ino) {
        fail('ISOLATION_DIRECTORY_IDENTITY_MISMATCH');
      }
    }
  }
  requirePosix(): void {
    this.check();
    if (process.platform === 'win32') {
      fail('B2A_POSIX_REQUIRED');
    }
  }
}
