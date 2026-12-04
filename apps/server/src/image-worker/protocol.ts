import { createHash, randomUUID } from 'node:crypto'
import { PNG_MAX_PIXELS } from '../assets/png'
import { WorkerFault } from './contracts'

/**
 * Image Worker file-handoff protocol (stage 6.3.2-B1).
 *
 * Wire digests use canonical JSON so that any independent process computing a
 * digest over the same logical value always produces the same bytes:
 *
 * 1. UTF-8 encoding, produced by JSON.stringify on key-sorted objects.
 * 2. Object keys are sorted recursively (fixed field order, independent of
 *    property insertion order). Arrays keep their order (significant).
 * 3. Optional fields have explicit defaults applied by the builders below
 *    before digesting: negativePrompt defaults to ''.
 * 4. Missing optional field and its default are the same logical value;
 *    explicit null is only valid where this protocol declares a null variant
 *    (e.g. endedAt, enginePid, engineExit) and is distinct from absence.
 * 5. Numbers must be JSON-safe: finite, and integers where this protocol
 *    declares an integer. -0 is normalized to 0 before serialization.
 * 6. Digest = SHA-256 of the canonical UTF-8 bytes, lowercase hex.
 * 7. protocolDigest excludes the protocolDigest field itself;
 *    receiptDigest excludes the receiptDigest field itself.
 */

export const PROTOCOL_SCHEMA_VERSION = 'locmodel-image-worker-protocol/v1'

export const OUTCOMES = ['NOT_SUBMITTED', 'UNKNOWN_OUTCOME', 'FAILED', 'SUCCEEDED'] as const
export type ProtocolOutcome = (typeof OUTCOMES)[number]
// Compatible with EvidenceStore outcome/submission state machine (storage.ts).
export const SUBMISSIONS = ['NOT_SENT', 'MAY_HAVE_BEEN_SENT', 'RESPONSE_RECEIVED'] as const
export type ProtocolSubmission = (typeof SUBMISSIONS)[number]

export interface RequestImageSpec {
  width: number
  height: number
}
export interface RequestOutputSpec {
  format: 'png'
}
export interface ImageWorkerRequest {
  schemaVersion: typeof PROTOCOL_SCHEMA_VERSION
  requestId: string
  operationId: string
  workerRunId: string
  createdAt: string
  engineProfile: string
  image: RequestImageSpec
  prompt: string
  negativePrompt: string
  output: RequestOutputSpec
  requestDigest: string
  protocolDigest: string
}
export interface ReceiptResponseInfo {
  path: string | null
  bodySha256: string | null
  sizeBytes: number | null
}
export interface ReceiptImageInfo {
  path: string
  mimeType: 'image/png'
  sha256: string
  pixelSha256: string
  sizeBytes: number
  width: number
  height: number
}
export interface ReceiptArtifactInfo {
  name: string
  sha256: string
  sizeBytes: number
}
/** Mirrors contracts.EngineExit; engine may still be running when a receipt is issued. */
export interface ReceiptEngineExit {
  pid: number | null
  startedAt: string | null
  exitedAt: string | null
  code: number | null
  signal: string | null
  closed: boolean
  signalAttempted: boolean
  signalSent: boolean
  portReleased: boolean
  error: { code: string; message: string } | null
}
export interface ImageWorkerReceipt {
  schemaVersion: typeof PROTOCOL_SCHEMA_VERSION
  receiptId: string
  requestId: string
  operationId: string
  workerRunId: string
  outcome: ProtocolOutcome
  submission: ProtocolSubmission
  executionFinished: boolean
  startedAt: string
  endedAt: string | null
  durationMs: number
  enginePid: number | null
  httpStatus: number | null
  engineExit: ReceiptEngineExit | null
  requestDigest: string
  executionConfigDigest: string
  protocolDigest: string
  response: ReceiptResponseInfo | null
  image: ReceiptImageInfo | null
  evidence: ReceiptArtifactInfo[]
  error: { code: string; message: string } | null
  receiptDigest: string
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const HEX64 = /^[0-9a-f]{64}$/
const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const PROFILE = /^[a-z0-9][a-z0-9._/-]{0,63}$/
const ENGINE_PROFILE_WHITELIST = ['locmodel-sdxl/v1']
const CODE = /^[A-Z][A-Z0-9_]{0,63}$/
const ARTIFACT_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,180}$/
export const PROMPT_MAX = 16384
export const REQUEST_MAX_JSON_BYTES = 256 * 1024
export const RECEIPT_MAX_JSON_BYTES = 1024 * 1024
const MAX_DIMENSION = 1024
const MAX_ARTIFACTS = 64

const invalid = (detail?: string): never => {
  throw new WorkerFault('PROTOCOL_INVALID', detail
    ? `Protocol message rejected: ${detail}`
    : 'Protocol message rejected')
}

type Plain = Record<string, unknown>
function fields(input: unknown, required: readonly string[], optional: readonly string[] = []): Plain {
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
    Object.getPrototypeOf(input) !== Object.prototype ||
    Object.getOwnPropertySymbols(input).length) invalid('not a plain object')
  const keys = Object.keys(input as Plain)
  if (keys.length > required.length + optional.length) invalid('unknown field count')
  for (const key of keys) {
    if (!required.includes(key) && !optional.includes(key)) invalid(`unknown field ${key}`)
    const value = (input as Plain)[key]
    if (value === undefined || typeof value === 'function') invalid(`field ${key} is undefined or a function`)
  }
  for (const key of required) if (!Object.hasOwn(input as Plain, key)) invalid(`missing field ${key}`)
  return input as Plain
}

function string(value: unknown, pattern: RegExp, detail: string): string {
  if (typeof value !== 'string' || !pattern.test(value)) invalid(detail)
  return value as string
}
function text(value: unknown, max: number, detail: string): string {
  if (typeof value !== 'string' || Array.from(value).some(ch => {
    const unit = ch.charCodeAt(0)
    return unit < 32 && unit !== 9 || unit === 127
  }) || value.length > max) invalid(detail)
  return value as string
}
function integer(value: unknown, min: number, max: number, detail: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) invalid(detail)
  return value as number
}
function enumeration<T extends string>(value: unknown, allowed: readonly T[], detail: string): T {
  if (typeof value !== 'string' || !allowed.includes(value as T)) invalid(detail)
  return value as T
}
function instant(value: unknown, detail: string): string {
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value)) ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/.test(value)) invalid(detail)
  return value as string
}
const digest = (value: unknown, detail: string) => string(value, HEX64, detail)
const identifier = (value: unknown, detail: string) => string(value, UUID, detail)
function bool(value: unknown, detail: string): boolean {
  if (typeof value !== 'boolean') invalid(detail)
  return value as boolean
}

/**
 * A path INSIDE the trusted evidenceRoot, portable POSIX relative form.
 * The orchestrator resolves it against its own trusted root later, so a
 * Receipt may never carry absolute paths, traversal, backslashes, empty
 * segments or anything outside [A-Za-z0-9._-] per segment. This keeps
 * evidenceRoot binding in trusted code and out of untrusted message content.
 */
function evidencePath(value: unknown, detail: string): string {
  if (typeof value !== 'string' || !value || value.length > 256 ||
    value.includes('\0') || value.includes('\\') ||
    value.startsWith('/') || value.endsWith('/') || value.includes('//')) invalid(detail)
  const path = value as string
  for (const segment of path.split('/')) {
    if (!segment || segment === '.' || segment === '..' ||
      !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(segment)) invalid(detail)
  }
  return path
}

/** Key-sorted canonical JSON bytes; see the normalization rules above. */
export function canonicalJson(value: unknown): Buffer {
  const ordered = order(value)
  const json = JSON.stringify(ordered, (_key, item) =>
    typeof item === 'number' && Object.is(item, -0) ? 0 : item)
  if (json === undefined) invalid('value is not JSON-serializable')
  return Buffer.from(json, 'utf8')
}
function order(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(order)
  if (value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    const result: Plain = {}
    for (const key of Object.keys(value as Plain).sort()) result[key] = order((value as Plain)[key])
    return result
  }
  if (typeof value === 'number' && !Number.isFinite(value)) invalid('non-finite number in canonical form')
  return value
}

const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')

/** SHA-256 over canonical generation parameters: what is to be produced. */
export function calculateRequestDigest(request: Omit<ImageWorkerRequest,
  'requestDigest' | 'protocolDigest' | 'schemaVersion' | 'requestId' | 'operationId' | 'workerRunId' | 'createdAt'>): string {
  return sha(canonicalJson({
    engineProfile: request.engineProfile,
    image: order(request.image),
    negativePrompt: request.negativePrompt,
    output: order(request.output),
    prompt: request.prompt,
  }))
}

/** SHA-256 over the canonical request minus the protocolDigest field itself. */
export function calculateProtocolDigest(request: Omit<ImageWorkerRequest, 'protocolDigest'>): string {
  return sha(canonicalJson(order({ ...request, protocolDigest: undefined }) as Plain))
}

/** SHA-256 over the canonical receipt minus the receiptDigest field itself. */
export function calculateReceiptDigest(receipt: Omit<ImageWorkerReceipt, 'receiptDigest'>): string {
  return sha(canonicalJson(order({ ...receipt, receiptDigest: undefined }) as Plain))
}

/** Normalizes an unvalidated generation-parameter set into a full Request. */
export function buildImageRequest(input: {
  requestId: string
  operationId: string
  workerRunId: string
  createdAt: string
  engineProfile: string
  image: RequestImageSpec
  prompt: string
  negativePrompt?: string
  output?: RequestOutputSpec
}): ImageWorkerRequest {
  const normalized = {
    requestId: input.requestId, operationId: input.operationId, workerRunId: input.workerRunId,
    createdAt: input.createdAt, engineProfile: input.engineProfile, image: input.image,
    prompt: input.prompt, negativePrompt: input.negativePrompt ?? '',
    output: input.output ?? { format: 'png' as const },
  }
  const requestDigest = calculateRequestDigest(normalized)
  return validateImageRequest({
    schemaVersion: PROTOCOL_SCHEMA_VERSION, ...normalized,
    requestDigest, protocolDigest: calculateProtocolDigest({
      schemaVersion: PROTOCOL_SCHEMA_VERSION, ...normalized, requestDigest,
    }),
  })
}

export function validateImageRequest(input: unknown): ImageWorkerRequest {
  const value = fields(input, ['schemaVersion', 'requestId', 'operationId', 'workerRunId', 'createdAt',
    'engineProfile', 'image', 'prompt', 'negativePrompt', 'output', 'requestDigest', 'protocolDigest'])
  if (value.schemaVersion !== PROTOCOL_SCHEMA_VERSION) invalid('unknown schemaVersion')
  const image = fields(value.image, ['width', 'height'])
  const width = integer(image.width, 1, MAX_DIMENSION, 'invalid image width')
  const height = integer(image.height, 1, MAX_DIMENSION, 'invalid image height')
  if (width * height > PNG_MAX_PIXELS) invalid('image area exceeds limit')
  const output = fields(value.output, ['format'])
  if (output.format !== 'png') invalid('unsupported output format')
  // Engine configuration stays in trusted server-side config (contracts.WorkerConfig);
  // a Request can never carry executables, model paths, hosts or output roots.
  const engineProfile = string(value.engineProfile, PROFILE, 'invalid engineProfile')
  if (!ENGINE_PROFILE_WHITELIST.includes(engineProfile)) invalid('unknown engineProfile')
  const prompt = text(value.prompt, PROMPT_MAX, 'invalid prompt')
  const negativePrompt = text(value.negativePrompt, PROMPT_MAX, 'invalid negativePrompt')
  const request: ImageWorkerRequest = {
    schemaVersion: PROTOCOL_SCHEMA_VERSION,
    requestId: identifier(value.requestId, 'invalid requestId'),
    operationId: identifier(value.operationId, 'invalid operationId'),
    workerRunId: string(value.workerRunId, RUN_ID, 'invalid workerRunId'),
    createdAt: instant(value.createdAt, 'invalid createdAt'),
    engineProfile,
    image: { width, height },
    prompt,
    negativePrompt,
    output: { format: 'png' },
    requestDigest: digest(value.requestDigest, 'invalid requestDigest'),
    protocolDigest: digest(value.protocolDigest, 'invalid protocolDigest'),
  }
  const expectedRequestDigest = calculateRequestDigest(request)
  if (request.requestDigest !== expectedRequestDigest) invalid('requestDigest mismatch')
  const expectedProtocolDigest = calculateProtocolDigest(request)
  if (request.protocolDigest !== expectedProtocolDigest) invalid('protocolDigest mismatch')
  const bytes = canonicalJson(request)
  if (bytes.length > REQUEST_MAX_JSON_BYTES) invalid('request JSON exceeds size limit')
  return request
}

function receiptError(value: unknown, detail: string): { code: string; message: string } {
  const error = fields(value, ['code', 'message'])
  return { code: string(error.code, CODE, detail), message: text(error.message, 2048, detail) }
}

function validateEngineExit(value: unknown): ReceiptEngineExit {
  const exit = fields(value, ['pid', 'startedAt', 'exitedAt', 'code', 'signal', 'closed',
    'signalAttempted', 'signalSent', 'portReleased', 'error'])
  const engineExit: ReceiptEngineExit = {
    pid: exit.pid === null ? null : integer(exit.pid, 1, 4194304, 'invalid engineExit.pid'),
    startedAt: exit.startedAt === null ? null : instant(exit.startedAt, 'invalid engineExit.startedAt'),
    exitedAt: exit.exitedAt === null ? null : instant(exit.exitedAt, 'invalid engineExit.exitedAt'),
    code: exit.code === null ? null : integer(exit.code, -128, 127, 'invalid engineExit.code'),
    signal: exit.signal === null ? null : string(exit.signal, /^[A-Z][A-Z0-9]{0,31}$/, 'invalid engineExit.signal'),
    closed: bool(exit.closed, 'invalid engineExit.closed'),
    signalAttempted: bool(exit.signalAttempted, 'invalid engineExit.signalAttempted'),
    signalSent: bool(exit.signalSent, 'invalid engineExit.signalSent'),
    portReleased: bool(exit.portReleased, 'invalid engineExit.portReleased'),
    error: exit.error === null ? null : receiptError(exit.error, 'invalid engineExit.error'),
  }
  if (engineExit.exitedAt !== null && engineExit.startedAt !== null &&
    Date.parse(engineExit.exitedAt) < Date.parse(engineExit.startedAt)) invalid('engineExit time order')
  return engineExit
}

/**
 * Validates a Receipt. A receipt does not imply the engine exited, an Asset
 * was imported, or any business ImageTask reached SUCCESS; those decisions
 * belong to later stages. When `request` is provided the receipt must bind to it.
 */
export function validateImageReceipt(input: unknown, request?: ImageWorkerRequest): ImageWorkerReceipt {
  const value = fields(input, ['schemaVersion', 'receiptId', 'requestId', 'operationId', 'workerRunId',
    'outcome', 'submission', 'executionFinished', 'startedAt', 'endedAt', 'durationMs', 'enginePid',
    'httpStatus', 'engineExit', 'requestDigest', 'executionConfigDigest', 'protocolDigest',
    'response', 'image', 'evidence', 'error', 'receiptDigest'], [])
  if (value.schemaVersion !== PROTOCOL_SCHEMA_VERSION) invalid('unknown schemaVersion')
  const outcome = enumeration(value.outcome, OUTCOMES, 'invalid outcome')
  const submission = enumeration(value.submission, SUBMISSIONS, 'invalid submission')
  const executionFinished = bool(value.executionFinished, 'invalid executionFinished')
  const engineExit = value.engineExit === null ? null : validateEngineExit(value.engineExit)
  const httpStatus = value.httpStatus === null ? null
    : integer(value.httpStatus, 100, 599, 'invalid httpStatus')
  const response = (() => {
    if (value.response === null) return null
    const info = fields(value.response, ['path', 'bodySha256', 'sizeBytes'])
    const path = info.path === null ? null : evidencePath(info.path, 'invalid response.path')
    const bodySha256 = info.bodySha256 === null ? null : digest(info.bodySha256, 'invalid response.bodySha256')
    const sizeBytes = info.sizeBytes === null ? null : integer(info.sizeBytes, 0, Number.MAX_SAFE_INTEGER, 'invalid response.sizeBytes')
    return { path, bodySha256, sizeBytes }
  })()
  const image = (() => {
    if (value.image === null) return null
    const info = fields(value.image, ['path', 'mimeType', 'sha256', 'pixelSha256', 'sizeBytes', 'width', 'height'])
    const path = evidencePath(info.path, 'invalid image.path')
    const width = integer(info.width, 1, MAX_DIMENSION, 'invalid image.width')
    const height = integer(info.height, 1, MAX_DIMENSION, 'invalid image.height')
    if (width * height > PNG_MAX_PIXELS) invalid('image area exceeds limit')
    return {
      path,
      mimeType: enumeration(info.mimeType, ['image/png'] as const, 'invalid image.mimeType'),
      sha256: digest(info.sha256, 'invalid image.sha256'),
      pixelSha256: digest(info.pixelSha256, 'invalid image.pixelSha256'),
      sizeBytes: integer(info.sizeBytes, 1, Number.MAX_SAFE_INTEGER, 'invalid image.sizeBytes'),
      width,
      height,
    }
  })()
  if (!Array.isArray(value.evidence)) invalid('invalid evidence')
  const evidence = (value.evidence as unknown[]).map(item => {
    const artifact = fields(item, ['name', 'sha256', 'sizeBytes'])
    return {
      name: string(artifact.name, ARTIFACT_NAME, 'invalid evidence name'),
      sha256: digest(artifact.sha256, 'invalid evidence sha256'),
      sizeBytes: integer(artifact.sizeBytes, 0, Number.MAX_SAFE_INTEGER, 'invalid evidence sizeBytes'),
    }
  })
  if (evidence.length > MAX_ARTIFACTS) invalid('too many evidence artifacts')
  const receipt: ImageWorkerReceipt = {
    schemaVersion: PROTOCOL_SCHEMA_VERSION,
    receiptId: identifier(value.receiptId, 'invalid receiptId'),
    requestId: identifier(value.requestId, 'invalid receipt requestId'),
    operationId: identifier(value.operationId, 'invalid receipt operationId'),
    workerRunId: string(value.workerRunId, RUN_ID, 'invalid receipt workerRunId'),
    outcome, submission, executionFinished,
    startedAt: instant(value.startedAt, 'invalid startedAt'),
    endedAt: value.endedAt === null ? null : instant(value.endedAt, 'invalid endedAt'),
    durationMs: integer(value.durationMs, 0, Number.MAX_SAFE_INTEGER, 'invalid durationMs'),
    enginePid: value.enginePid === null ? null : integer(value.enginePid, 1, 4194304, 'invalid enginePid'),
    httpStatus, engineExit, requestDigest: digest(value.requestDigest, 'invalid requestDigest'),
    executionConfigDigest: digest(value.executionConfigDigest, 'invalid executionConfigDigest'),
    protocolDigest: digest(value.protocolDigest, 'invalid protocolDigest'),
    response, image, evidence,
    error: value.error === null ? null : receiptError(value.error, 'invalid error'),
    receiptDigest: digest(value.receiptDigest, 'invalid receiptDigest'),
  }
  // Lifecycle coherence, mirroring EvidenceStore semantics (storage.ts decode).
  if (outcome === 'NOT_SUBMITTED' && submission !== 'NOT_SENT') invalid('NOT_SUBMITTED must be NOT_SENT')
  if (outcome !== 'NOT_SUBMITTED' && submission === 'NOT_SENT') invalid('submission NOT_SENT requires NOT_SUBMITTED')
  if (outcome === 'SUCCEEDED' && (!image || submission !== 'RESPONSE_RECEIVED' || httpStatus !== 200)) {
    invalid('SUCCEEDED requires a complete 200 response with an image')
  }
  if (executionFinished !== (receipt.endedAt !== null)) invalid('endedAt must be present exactly when executionFinished')
  if (receipt.endedAt !== null && Date.parse(receipt.endedAt) < Date.parse(receipt.startedAt)) invalid('receipt time order')
  if (calculateReceiptDigest(receipt) !== receipt.receiptDigest) invalid('receiptDigest mismatch')
  if (request) {
    if (receipt.requestId !== request.requestId || receipt.operationId !== request.operationId ||
      receipt.workerRunId !== request.workerRunId ||
      receipt.requestDigest !== request.requestDigest || receipt.protocolDigest !== request.protocolDigest) {
      invalid('receipt does not bind to the request')
    }
    // The claimed image must match the generation parameters of the request.
    if (receipt.image && (receipt.image.width !== request.image.width ||
      receipt.image.height !== request.image.height)) {
      invalid('receipt image dimensions do not match the request')
    }
  }
  const bytes = canonicalJson(receipt)
  if (bytes.length > RECEIPT_MAX_JSON_BYTES) invalid('receipt JSON exceeds size limit')
  return receipt
}

/** Normalizes an execution result into a Receipt bound to its request. */
export function buildImageReceipt(input: Omit<ImageWorkerReceipt,
  'schemaVersion' | 'receiptId' | 'receiptDigest'> & { receiptId?: string }): ImageWorkerReceipt {
  const randomReceiptId = input.receiptId ?? randomUUID()
  const draft = { schemaVersion: PROTOCOL_SCHEMA_VERSION, ...input, receiptId: randomReceiptId } as
    Omit<ImageWorkerReceipt, 'receiptDigest'>
  return validateImageReceipt({ ...draft, receiptDigest: calculateReceiptDigest(draft) })
}
