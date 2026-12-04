import { describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { deflateSync } from 'node:zlib'
import { PNG_MAX_BYTES, PNG_MAX_PIXELS, PngValidationError, pngCrc32, validatePng } from '../apps/server/src/assets/png'

// Independent encoder/oracles: no fixtures, filesystem access, or decoder helpers.
const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
const crcTable = Array.from({ length: 256 }, (_, value) => {
  for (let bit = 0; bit < 8; bit++) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1
  return value >>> 0
})
function crc32(bytes: Buffer) {
  let crc = 0xffffffff
  for (const byte of bytes) crc = crcTable[(crc ^ byte) & 255] ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}
function chunk(type: string, data = Buffer.alloc(0)) {
  const result = Buffer.alloc(data.length + 12)
  result.writeUInt32BE(data.length)
  result.write(type, 4, 4, 'latin1')
  data.copy(result, 8)
  result.writeUInt32BE(crc32(result.subarray(4, -4)), result.length - 4)
  return result
}
function header(width = 1, height = 1, color = 6, depth = 8, compression = 0, filter = 0, interlace = 0) {
  const data = Buffer.alloc(13)
  data.writeUInt32BE(width, 0); data.writeUInt32BE(height, 4)
  data.set([depth, color, compression, filter, interlace], 8)
  return chunk('IHDR', data)
}
const end = () => chunk('IEND')
const assemble = (...chunks: Buffer[]) => Buffer.concat([signature, ...chunks])
const image = (raw = Buffer.from([0, 10, 20, 30, 255])) =>
  assemble(header(), chunk('IDAT', deflateSync(raw)), end())
function rejects(bytes: Buffer, code: string) {
  expect(() => validatePng(bytes)).toThrow(PngValidationError)
  expect(() => validatePng(bytes)).toThrow(expect.objectContaining({ code }))
}
function predictor(filter: number, left: number, up: number, corner: number) {
  if (filter === 0) return 0
  if (filter === 1) return left
  if (filter === 2) return up
  if (filter === 3) return Math.floor((left + up) / 2)
  const p = left + up - corner
  const candidates = [left, up, corner]
  return candidates.reduce((best, candidate) =>
    Math.abs(p - candidate) < Math.abs(p - best) ? candidate : best)
}
function encoded(width: number, height: number, color: number, filters: number[]) {
  const channels = ({ 0: 1, 2: 3, 4: 2, 6: 4 } as Record<number, number>)[color]
  const stride = width * channels
  const pixels = Buffer.alloc(stride * height)
  // Vary across channels/rows, include wraparound and nontrivial Paeth choices.
  for (let i = 0; i < pixels.length; i++) pixels[i] = (i * 73 + Math.floor(i / stride) * 41 + (i % 7) * 19) & 255
  const raw = Buffer.alloc((stride + 1) * height)
  for (let y = 0; y < height; y++) {
    const filter = filters[y % filters.length]
    raw[y * (stride + 1)] = filter
    for (let x = 0; x < stride; x++) {
      const offset = y * stride + x
      const left = x < channels ? 0 : pixels[offset - channels]
      const up = y === 0 ? 0 : pixels[offset - stride]
      const corner = y === 0 || x < channels ? 0 : pixels[offset - stride - channels]
      raw[y * (stride + 1) + x + 1] = (pixels[offset] - predictor(filter, left, up, corner)) & 255
    }
  }
  return { bytes: assemble(header(width, height, color), chunk('IDAT', deflateSync(raw)), end()), pixels }
}

describe('validatePng — synthetic, bounded, fully decoded PNG', () => {
  it('checks CRC against an independent standard vector', () => {
    expect(pngCrc32(Buffer.from('123456789'))).toBe(0xcbf43926)
    expect(crc32(Buffer.from('123456789'))).toBe(0xcbf43926)
  })

  for (const color of [0, 2, 4, 6]) {
    for (const filter of [0, 1, 2, 3, 4]) {
      it(`unfilters color ${color}, filter ${filter}, including first-row/channel boundaries`, () => {
        const { bytes, pixels } = encoded(9, 7, color, [filter])
        expect(validatePng(bytes)).toEqual({
          mimeType: 'image/png', width: 9, height: 7, sizeBytes: bytes.length,
          sha256: digest(bytes), pixelSha256: digest(pixels),
        })
        const plain = encoded(9, 7, color, [0])
        expect(validatePng(bytes).pixelSha256).toBe(validatePng(plain.bytes).pixelSha256)
        if (filter !== 0) expect(digest(bytes)).not.toBe(digest(plain.bytes))
      })
    }
    it(`unfilters mixed filters across adjacent rows for color ${color}`, () => {
      const { bytes, pixels } = encoded(11, 15, color, [4, 3, 2, 1, 0])
      expect(validatePng(bytes).pixelSha256).toBe(digest(pixels))
    })
  }

  it.each([[768, 1024], [1024, 768]])('accepts the exact pixel budget at %ix%i', (width, height) => {
    expect(PNG_MAX_PIXELS).toBe(768 * 1024)
    const { bytes, pixels } = encoded(width, height, 6, [0, 1, 2, 3, 4])
    expect(validatePng(bytes)).toMatchObject({ width, height, pixelSha256: digest(pixels), sha256: digest(bytes) })
  })

  it.each([[769, 1024], [1024, 769], [1024, 1024], [1025, 1], [1, 1025], [0, 1], [1, 0]])(
    'rejects dimensions %ix%i before decoding', (width, height) => {
      rejects(assemble(header(width, height), chunk('IDAT', deflateSync(Buffer.alloc(5))), end()), 'PNG_DIMENSIONS')
    })

  it('accepts exactly 16 MiB but rejects even one extra byte', () => {
    expect(PNG_MAX_BYTES).toBe(16 * 1024 * 1024)
    const data = chunk('IDAT', deflateSync(Buffer.from([0, 10, 20, 30, 255])))
    const base = assemble(header(), data, end())
    const padded = assemble(header(), chunk('tEXt', Buffer.alloc(PNG_MAX_BYTES - base.length - 12)), data, end())
    expect(padded.length).toBe(PNG_MAX_BYTES)
    expect(validatePng(padded).sha256).toBe(digest(padded))
    rejects(Buffer.concat([padded, Buffer.from([0])]), 'PNG_FILE_TOO_LARGE')
  })

  it.each([0, 1, 7])('rejects truncated signature of %i bytes', length => {
    rejects(signature.subarray(0, length), 'PNG_SIGNATURE')
  })
  it('rejects a wrong signature', () => {
    const bytes = image(); bytes[0] ^= 1
    rejects(bytes, 'PNG_SIGNATURE')
  })
  it.each([9, 15, 20, 32])('rejects truncation inside IHDR at offset %i', offset => {
    rejects(image().subarray(0, offset), 'PNG_TRUNCATED')
  })
  it('rejects truncated IDAT data/CRC and IEND', () => {
    const bytes = image()
    for (const offset of [34, bytes.length - 13, bytes.length - 1]) rejects(bytes.subarray(0, offset), 'PNG_TRUNCATED')
    const impossible = Buffer.from(bytes); impossible.writeUInt32BE(0xffffffff, 33)
    rejects(impossible, 'PNG_TRUNCATED')
  })

  it.each(['IHDR', 'IDAT', 'tEXt', 'IEND'])('validates the CRC of every %s chunk', type => {
    const target = type === 'IHDR' ? header() : type === 'IDAT' ? chunk(type, deflateSync(Buffer.alloc(5))) : chunk(type)
    target[target.length - 1] ^= 1
    const bytes = type === 'IHDR' ? assemble(target, chunk('IDAT', deflateSync(Buffer.alloc(5))), end()) :
      type === 'IDAT' ? assemble(header(), target, end()) :
      type === 'IEND' ? assemble(header(), chunk('IDAT', deflateSync(Buffer.alloc(5))), target) :
      assemble(header(), target, chunk('IDAT', deflateSync(Buffer.alloc(5))), end())
    rejects(bytes, 'PNG_CRC')
  })

  it('rejects duplicate/wrong-sized/out-of-order IHDR', () => {
    const data = chunk('IDAT', deflateSync(Buffer.alloc(5)))
    rejects(assemble(header(), header(), data, end()), 'PNG_IHDR')
    rejects(assemble(chunk('IHDR', Buffer.alloc(12)), data, end()), 'PNG_IHDR')
    rejects(assemble(chunk('tEXt'), header(), data, end()), 'PNG_IHDR_ORDER')
    rejects(assemble(data, header(), end()), 'PNG_IHDR_ORDER')
  })
  it('requires an empty terminal IEND after IDAT with no trailing bytes/chunks', () => {
    const data = chunk('IDAT', deflateSync(Buffer.alloc(5)))
    rejects(assemble(header(), end()), 'PNG_IEND')
    rejects(assemble(header(), data, chunk('IEND', Buffer.from([0]))), 'PNG_IEND')
    rejects(assemble(header(), data), 'PNG_IEND_OR_TRAILING')
    rejects(Buffer.concat([image(), Buffer.from([0])]), 'PNG_IEND_OR_TRAILING')
    rejects(Buffer.concat([image(), end()]), 'PNG_IEND_OR_TRAILING')
    rejects(Buffer.concat([image(), image()]), 'PNG_IEND_OR_TRAILING')
  })
  it('accepts contiguous split IDAT but rejects noncontiguous IDAT', () => {
    const compressed = deflateSync(Buffer.from([0, 10, 20, 30, 255]))
    const first = chunk('IDAT', compressed.subarray(0, 3)), second = chunk('IDAT', compressed.subarray(3))
    expect(validatePng(assemble(header(), first, chunk('IDAT'), second, end())).pixelSha256)
      .toBe(digest(Buffer.from([10, 20, 30, 255])))
    rejects(assemble(header(), first, chunk('tEXt'), second, end()), 'PNG_IDAT_ORDER')
  })
  it.each([Buffer.alloc(0), Buffer.from('not zlib'), deflateSync(Buffer.alloc(5)).subarray(0, -1)])(
    'rejects invalid/truncated zlib with a valid outer CRC (%j)', compressed => {
      rejects(assemble(header(), chunk('IDAT', compressed), end()), 'PNG_DECODE')
    })
  it('rejects bad zlib checksum independently of PNG CRC', () => {
    const compressed = deflateSync(Buffer.alloc(5)); compressed[compressed.length - 1] ^= 1
    rejects(assemble(header(), chunk('IDAT', compressed), end()), 'PNG_DECODE')
  })
  it('rejects extra compressed bytes and a concatenated zlib stream', () => {
    for (const extra of [Buffer.from([0]), deflateSync(Buffer.alloc(5))]) {
      rejects(assemble(header(), chunk('IDAT', Buffer.concat([deflateSync(Buffer.alloc(5)), extra])), end()), 'PNG_ZLIB_TRAILING')
    }
  })
  it('rejects undersized or overlong decompressed scanlines', () => {
    rejects(image(Buffer.alloc(4)), 'PNG_SCANLINE_LENGTH')
    rejects(image(Buffer.alloc(6)), 'PNG_DECODE')
  })
  it.each([5, 255])('rejects filter byte %i even when inflate succeeds', filter => {
    rejects(image(Buffer.from([filter, 1, 2, 3, 4])), 'PNG_FILTER')
  })
  it.each(['PLTE', 'tRNS', 'acTL', 'fcTL', 'fdAT'])('rejects unsupported %s even with valid CRC', type => {
    rejects(assemble(header(), chunk(type), chunk('IDAT', deflateSync(Buffer.alloc(5))), end()), 'PNG_UNSUPPORTED_CHUNK')
  })
  it.each([
    [8, 3, 0, 0, 0], [16, 6, 0, 0, 0], [1, 0, 0, 0, 0], [8, 1, 0, 0, 0],
    [8, 6, 1, 0, 0], [8, 6, 0, 1, 0], [8, 6, 0, 0, 1],
  ])('rejects unsupported encoding depth/color/compression/filter/interlace %j', (depth, color, compression, filter, interlace) => {
    rejects(assemble(header(1, 1, color, depth, compression, filter, interlace), chunk('IDAT', deflateSync(Buffer.alloc(5))), end()), 'PNG_ENCODING')
  })
  it('rejects unknown critical and malformed/reserved-bit chunk types', () => {
    rejects(assemble(header(), chunk('ABCD'), chunk('IDAT', deflateSync(Buffer.alloc(5))), end()), 'PNG_CRITICAL_CHUNK')
    for (const type of ['text', 'a1CD']) {
      rejects(assemble(header(), chunk(type), chunk('IDAT', deflateSync(Buffer.alloc(5))), end()), 'PNG_CHUNK_TYPE')
    }
  })
})
