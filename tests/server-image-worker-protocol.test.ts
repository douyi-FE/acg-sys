import { describe, expect, it } from 'vitest'
import {
  PROMPT_MAX, PROTOCOL_SCHEMA_VERSION, REQUEST_MAX_JSON_BYTES, RECEIPT_MAX_JSON_BYTES,
  buildImageRequest, buildImageReceipt, calculateProtocolDigest, calculateReceiptDigest,
  calculateRequestDigest, canonicalJson, validateImageReceipt, validateImageRequest,
} from '../apps/server/src/image-worker/protocol'
import type { ImageWorkerReceipt } from '../apps/server/src/image-worker/protocol'

const REQUEST_ID = '11111111-1111-4111-8111-111111111111'
const OPERATION_ID = '22222222-2222-4222-8222-222222222222'
const RECEIPT_ID = '33333333-3333-4333-8333-333333333333'

const requestInput = {
  requestId: REQUEST_ID, operationId: OPERATION_ID, workerRunId: 'run-vector',
  createdAt: '2026-12-04T00:00:00.000Z', engineProfile: 'locmodel-sdxl/v1',
  image: { width: 64, height: 64 }, prompt: 'fixed vector prompt',
  negativePrompt: 'fixed vector negative', output: { format: 'png' as const },
}

/**
 * Hard-coded protocol vectors: these 64-hex expectations are frozen. If a
 * normalization or digest rule ever changes, these tests fail — that is the
 * contract. They were computed once from the canonical rules documented in
 * protocol.ts (UTF-8, recursively key-sorted JSON, defaults applied).
 */
const VECTOR_REQUEST_DIGEST = '8e6709581bbb8ea1d083cf24f432c0f61ed86ac6bc4006cfb78151573dc50bd2'
const VECTOR_PROTOCOL_DIGEST = '5b87e589c872383a0f669a1e4c5f817b508b2d002d828ef6e008888eaea050fe'
// Computed with evidence-relative paths ('vector/image.png'): a Receipt may
// never carry absolute or traversing paths (see evidencePath in protocol.ts).
const VECTOR_RECEIPT_DIGEST = '550682aeebdf16ab75c52309a24328cfa32cc965b1dbed5f3a3c0833b153eff8'

const vectorRequestJson = {
  schemaVersion: PROTOCOL_SCHEMA_VERSION,
  requestId: REQUEST_ID, operationId: OPERATION_ID, workerRunId: 'run-vector',
  createdAt: '2026-12-04T00:00:00.000Z', engineProfile: 'locmodel-sdxl/v1',
  image: { width: 64, height: 64 }, prompt: 'fixed vector prompt',
  negativePrompt: 'fixed vector negative', output: { format: 'png' },
  requestDigest: VECTOR_REQUEST_DIGEST, protocolDigest: VECTOR_PROTOCOL_DIGEST,
}

const vectorReceiptJson: ImageWorkerReceipt = {
  schemaVersion: PROTOCOL_SCHEMA_VERSION, receiptId: RECEIPT_ID,
  requestId: REQUEST_ID, operationId: OPERATION_ID, workerRunId: 'run-vector',
  outcome: 'SUCCEEDED', submission: 'RESPONSE_RECEIVED', executionFinished: true,
  startedAt: '2026-12-04T00:00:01.000Z', endedAt: '2026-12-04T00:00:02.000Z', durationMs: 1000,
  enginePid: 4242, httpStatus: 200, engineExit: null,
  requestDigest: VECTOR_REQUEST_DIGEST,
  executionConfigDigest: '4'.repeat(64), protocolDigest: VECTOR_PROTOCOL_DIGEST,
  response: { path: null, bodySha256: null, sizeBytes: null },
  image: { path: 'vector/image.png', mimeType: 'image/png', sha256: '5'.repeat(64),
    pixelSha256: '6'.repeat(64), sizeBytes: 1000, width: 64, height: 64 },
  evidence: [{ name: 'request.json', sha256: VECTOR_REQUEST_DIGEST, sizeBytes: 128 }],
  error: null, receiptDigest: VECTOR_RECEIPT_DIGEST,
}

const engineRunningExit = {
  pid: 4242, startedAt: '2026-12-04T00:00:01.000Z', exitedAt: null, code: null, signal: null,
  closed: false, signalAttempted: false, signalSent: false, portReleased: false, error: null,
}

describe('image worker protocol — request', () => {
  it('validates a legal request and reproduces the frozen digest vectors', () => {
    const request = validateImageRequest(vectorRequestJson)
    expect(request.requestDigest).toBe(VECTOR_REQUEST_DIGEST)
    expect(request.protocolDigest).toBe(VECTOR_PROTOCOL_DIGEST)
    expect(calculateRequestDigest(request)).toBe(VECTOR_REQUEST_DIGEST)
    expect(calculateProtocolDigest(request)).toBe(VECTOR_PROTOCOL_DIGEST)
    expect(buildImageRequest(requestInput)).toEqual(request)
  })

  it('normalizes independently of property insertion order', () => {
    const reversed: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(vectorRequestJson).reverse()) reversed[key] = value
    reversed.image = { height: 64, width: 64 }
    reversed.output = { format: 'png' }
    expect(validateImageRequest(reversed).protocolDigest).toBe(VECTOR_PROTOCOL_DIGEST)
    expect(canonicalJson(reversed)).toEqual(canonicalJson(vectorRequestJson))
  })

  it('applies the optional negativePrompt default before digesting', () => {
    const implicit = buildImageRequest({ ...requestInput, negativePrompt: undefined })
    const explicit = buildImageRequest({ ...requestInput, negativePrompt: '' })
    expect(implicit).toEqual(explicit)
    expect(implicit.negativePrompt).toBe('')
  })

  it('rejects unknown fields at the top level and in nested objects', () => {
    expect(() => validateImageRequest({ ...vectorRequestJson, extra: 1 })).toThrow()
    expect(() => validateImageRequest({ ...vectorRequestJson, image: { width: 64, height: 64, depth: 1 } })).toThrow()
    expect(() => validateImageRequest({ ...vectorRequestJson, output: { format: 'png', dir: '/x' } })).toThrow()
    expect(() => validateImageRequest({ ...vectorRequestJson, requestId: undefined })).toThrow()
  })

  it('rejects unknown schemaVersion, malformed UUIDs, sizes, prompts and digests', () => {
    expect(() => validateImageRequest({ ...vectorRequestJson, schemaVersion: 'locmodel-image-worker-protocol/v2' })).toThrow()
    expect(() => validateImageRequest({ ...vectorRequestJson, schemaVersion: 1 })).toThrow()
    for (const field of ['requestId', 'operationId']) {
      expect(() => validateImageRequest({ ...vectorRequestJson, [field]: 'not-a-uuid' })).toThrow()
      expect(() => validateImageRequest({ ...vectorRequestJson, [field]: '550e8400-e29b-11d4-a716-446655440000' })).toThrow()
      expect(() => validateImageRequest({ ...vectorRequestJson, [field]: 'AAAAAAAA-1111-4111-8111-111111111111' })).toThrow()
    }
    expect(() => validateImageRequest({ ...vectorRequestJson, image: { width: 0, height: 64 } })).toThrow()
    expect(() => validateImageRequest({ ...vectorRequestJson, image: { width: 1025, height: 64 } })).toThrow()
    expect(() => validateImageRequest({ ...vectorRequestJson, image: { width: 1024, height: 769 } })).toThrow()
    expect(() => validateImageRequest({ ...vectorRequestJson, image: { width: 64.5, height: 64 } })).toThrow()
    expect(() => validateImageRequest({ ...vectorRequestJson, prompt: 'x'.repeat(PROMPT_MAX + 1) })).toThrow()
    expect(() => validateImageRequest({ ...vectorRequestJson, prompt: 'bad\x00prompt' })).toThrow()
    expect(() => validateImageRequest({ ...vectorRequestJson, prompt: 42 })).toThrow()
    expect(() => validateImageRequest({ ...vectorRequestJson, requestDigest: 'z'.repeat(64) })).toThrow()
    expect(() => validateImageRequest({ ...vectorRequestJson, protocolDigest: VECTOR_REQUEST_DIGEST })).toThrow()
    expect(() => validateImageRequest({ ...vectorRequestJson, createdAt: '2026-12-04 00:00:00' })).toThrow()
    expect(() => validateImageRequest({ ...vectorRequestJson, engineProfile: '/abs/rogue' })).toThrow()
    expect(() => validateImageRequest({ ...vectorRequestJson, engineProfile: 'unknown-profile/v9' })).toThrow()
    expect(() => validateImageRequest({ ...vectorRequestJson, output: { format: 'jpeg' } })).toThrow()
    expect(() => validateImageRequest(null)).toThrow()
    expect(() => validateImageRequest([])).toThrow()
    expect(() => validateImageRequest('request')).toThrow()
  })

  it('never accepts business identity or engine/filesystem control fields', () => {
    const smuggled = {
      ...vectorRequestJson, userId: 'u1', articleId: 'a1', imageTaskId: 't1',
      executable: '/bin/sh', evidenceRoot: '/etc', host: '0.0.0.0',
    } as Record<string, unknown>
    expect(() => validateImageRequest(smuggled)).toThrow(/unknown field/)
    const parsed = JSON.parse(canonicalJson(vectorRequestJson).toString('utf8'))
    expect(Object.keys(parsed).filter(key =>
      ['userId', 'articleId', 'imageTaskId', 'executable', 'evidenceRoot', 'host'].includes(key))).toEqual([])
    expect(canonicalJson(vectorRequestJson).length).toBeLessThanOrEqual(REQUEST_MAX_JSON_BYTES)
  })
})

describe('image worker protocol — receipt', () => {
  it('validates a legal SUCCEEDED receipt against the frozen vector', () => {
    const receipt = validateImageReceipt(vectorReceiptJson)
    expect(receipt.receiptDigest).toBe(VECTOR_RECEIPT_DIGEST)
    expect(calculateReceiptDigest(receipt)).toBe(VECTOR_RECEIPT_DIGEST)
    expect(validateImageReceipt(vectorReceiptJson, validateImageRequest(vectorRequestJson))).toEqual(receipt)
    expect(buildImageReceipt({ ...vectorReceiptJson })).toEqual(receipt)
  })

  it('allows in-flight execution: engine still running and no endedAt', () => {
    const running = buildImageReceipt({
      ...vectorReceiptJson, receiptId: RECEIPT_ID, outcome: 'UNKNOWN_OUTCOME', submission: 'MAY_HAVE_BEEN_SENT',
      executionFinished: false, startedAt: '2026-12-04T00:00:01.000Z', endedAt: null,
      durationMs: 5, enginePid: 4242, httpStatus: null, engineExit: engineRunningExit,
      response: null, image: null, evidence: [],
      error: { code: 'HTTP_INCOMPLETE', message: 'outcome uncertain' },
    })
    expect(running.engineExit!.closed).toBe(false)
    expect(running.endedAt).toBeNull()
    expect(validateImageReceipt(running).outcome).toBe('UNKNOWN_OUTCOME')
    const notSubmitted = buildImageReceipt({
      ...vectorReceiptJson, outcome: 'NOT_SUBMITTED', submission: 'NOT_SENT',
      executionFinished: false, endedAt: null, durationMs: 0, enginePid: null, httpStatus: null,
      engineExit: null, response: null, image: null, evidence: [], error: null,
    })
    expect(notSubmitted.outcome).toBe('NOT_SUBMITTED')
  })

  it('rejects malformed receipts: unknown fields, enums, coherence and digests', () => {
    expect(() => validateImageReceipt({ ...vectorReceiptJson, extra: true })).toThrow()
    expect(() => validateImageReceipt({ ...vectorReceiptJson, image: { ...vectorReceiptJson.image, extra: 1 } })).toThrow()
    expect(() => validateImageReceipt({ ...vectorReceiptJson, error: { code: 'X', message: 'm', extra: 1 } })).toThrow()
    expect(() => validateImageReceipt({ ...vectorReceiptJson, evidence: [{ name: 'a', sha256: '5'.repeat(64), sizeBytes: 1, extra: 0 }] })).toThrow()
    expect(() => validateImageReceipt({ ...vectorReceiptJson, schemaVersion: 'other/v1' })).toThrow()
    expect(() => validateImageReceipt({ ...vectorReceiptJson, receiptId: 'nope' })).toThrow()
    expect(() => validateImageReceipt({ ...vectorReceiptJson, outcome: 'PENDING' })).toThrow()
    expect(() => validateImageReceipt({ ...vectorReceiptJson, submission: 'SENT' })).toThrow()
    // State-machine coherence mirrors EvidenceStore semantics.
    expect(() => validateImageReceipt({ ...vectorReceiptJson, outcome: 'NOT_SUBMITTED' })).toThrow()
    expect(() => validateImageReceipt({ ...vectorReceiptJson, submission: 'NOT_SENT' })).toThrow()
    expect(() => validateImageReceipt({ ...vectorReceiptJson, image: null })).toThrow()
    expect(() => validateImageReceipt({ ...vectorReceiptJson, httpStatus: 500 })).toThrow()
    expect(() => validateImageReceipt({ ...vectorReceiptJson, executionFinished: false })).toThrow()
    expect(() => validateImageReceipt({ ...vectorReceiptJson, endedAt: null })).toThrow()
    expect(() => validateImageReceipt({ ...vectorReceiptJson,
      startedAt: '2026-12-04T00:00:03.000Z' })).toThrow()
    expect(() => validateImageReceipt({ ...vectorReceiptJson, receiptDigest: VECTOR_PROTOCOL_DIGEST })).toThrow()
    expect(() => validateImageReceipt({ ...vectorReceiptJson, enginePid: 0 })).toThrow()
    expect(() => validateImageReceipt({ ...vectorReceiptJson, httpStatus: 99 })).toThrow()
    expect(() => validateImageReceipt({ ...vectorReceiptJson, engineExit: { ...engineRunningExit, extra: 1 } })).toThrow()
    expect(() => validateImageReceipt({ ...vectorReceiptJson, engineExit: { ...engineRunningExit, closed: 'yes' } })).toThrow()
    expect(() => validateImageReceipt({ ...vectorReceiptJson, engineExit: { ...engineRunningExit,
      startedAt: '2026-12-04T00:00:05.000Z' } })).toThrow()
    expect(() => validateImageReceipt({ ...vectorReceiptJson, image: { ...vectorReceiptJson.image!, mimeType: 'image/jpeg' } })).toThrow()
    expect(canonicalJson(vectorReceiptJson).length).toBeLessThanOrEqual(RECEIPT_MAX_JSON_BYTES)
  })

  it('accepts only evidenceRoot-relative paths: absolute, traversal and backslashes are rejected', () => {
    // Valid relative evidence paths, including nested and dot-separated names
    // (recomputed through buildImageReceipt so the receipt digest tracks them).
    expect(buildImageReceipt({ ...vectorReceiptJson,
      image: { ...vectorReceiptJson.image!, path: 'runs/run-123/image.png' } }).image!.path)
      .toBe('runs/run-123/image.png')
    expect(buildImageReceipt({ ...vectorReceiptJson,
      response: { path: 'runs/run-123/response.bin', bodySha256: '5'.repeat(64), sizeBytes: 1 } }).response!.path)
      .toBe('runs/run-123/response.bin')
    for (const path of [
      '/absolute/image.png',           // absolute
      '../escape.png',                 // traversal
      'a/../b.png',                    // traversal mid-path
      './x.png', 'a/./b.png',          // current-segment
      'a\\b.png', '..\\escape.png',    // backslash traversal
      '', 'a//b.png', 'a/', '/a',      // empty / doubled / trailing
      'a b.png', '.hidden',            // non-conforming characters
    ]) {
      expect(() => validateImageReceipt({ ...vectorReceiptJson,
        image: { ...vectorReceiptJson.image!, path } })).toThrow()
      expect(() => validateImageReceipt({ ...vectorReceiptJson,
        response: { path, bodySha256: null, sizeBytes: null } })).toThrow()
    }
  })

  it('rejects receipt images whose dimensions or area do not match the request', () => {
    const request = validateImageRequest(vectorRequestJson)
    // Matching dimensions pass the request binding.
    expect(validateImageReceipt(vectorReceiptJson, request).image!.width).toBe(request.image.width)
    expect(() => validateImageReceipt(buildImageReceipt({ ...vectorReceiptJson,
      image: { ...vectorReceiptJson.image!, width: 65, height: 64 } }), request)).toThrow(/dimensions/)
    expect(() => validateImageReceipt(buildImageReceipt({ ...vectorReceiptJson,
      image: { ...vectorReceiptJson.image!, width: 64, height: 65 } }), request)).toThrow(/dimensions/)
    // The same pixel cap as the PNG validator: 1024x769 exceeds 768*1024 pixels.
    expect(() => buildImageReceipt({ ...vectorReceiptJson,
      image: { ...vectorReceiptJson.image!, width: 1024, height: 769 } })).toThrow()
  })

  it('enforces binding to the request when one is provided', () => {
    const request = validateImageRequest(vectorRequestJson)
    for (const tamper of [
      (receipt: ImageWorkerReceipt) => ({ ...receipt, requestId: '99999999-9999-4999-8999-999999999999' }),
      (receipt: ImageWorkerReceipt) => ({ ...receipt, operationId: '99999999-9999-4999-8999-999999999999' }),
      (receipt: ImageWorkerReceipt) => ({ ...receipt, workerRunId: 'other-run' }),
      (receipt: ImageWorkerReceipt) => ({ ...receipt, requestDigest: '7'.repeat(64) }),
      (receipt: ImageWorkerReceipt) => ({ ...receipt, protocolDigest: '7'.repeat(64) }),
    ]) {
      expect(() => validateImageReceipt(tamper(vectorReceiptJson), request)).toThrow()
    }
  })
})
