import { createHash } from 'node:crypto'
import { inflateSync } from 'node:zlib'

// Import limits, not a declaration of model-generation capabilities.
export const PNG_MAX_BYTES = 16 * 1024 * 1024
export const PNG_MAX_PIXELS = 768 * 1024
const MAX_DIMENSION = 1024
const SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])

export class PngValidationError extends Error {
  constructor(public readonly code: string) {
    super(code)
    this.name = 'PngValidationError'
  }
}

function requirePng(condition: unknown, code: string): asserts condition {
  if (!condition) throw new PngValidationError(code)
}

export function pngCrc32(bytes: Uint8Array): number {
  let crc = 0xffffffff
  for (const byte of bytes) {
    crc ^= byte
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0)
  }
  return (crc ^ 0xffffffff) >>> 0
}

function paeth(a: number, b: number, c: number) {
  const p = a + b - c
  const left = Math.abs(p - a), up = Math.abs(p - b), corner = Math.abs(p - c)
  return left <= up && left <= corner ? a : up <= corner ? b : c
}

export interface PngInfo {
  mimeType: 'image/png'
  sizeBytes: number
  width: number
  height: number
  sha256: string
  pixelSha256: string
}

/** Bounded, non-interlaced 8-bit grayscale/RGB/gray-alpha/RGBA PNG validation.
 * Palette/tRNS, APNG and unknown critical chunks are intentionally unsupported.
 * All rows are actually unfiltered; a valid signature or inflate alone is insufficient.
 */
export function validatePng(bytes: Buffer): PngInfo {
  requirePng(bytes.length <= PNG_MAX_BYTES, 'PNG_FILE_TOO_LARGE')
  requirePng(bytes.length >= 8 && bytes.subarray(0, 8).equals(SIGNATURE), 'PNG_SIGNATURE')
  let offset = 8, width = 0, height = 0, channels = 0
  let header = false, seenData = false, dataFinished = false, ended = false
  const idat: Buffer[] = []
  while (offset < bytes.length) {
    requirePng(offset + 12 <= bytes.length, 'PNG_TRUNCATED')
    const length = bytes.readUInt32BE(offset)
    requirePng(length <= bytes.length - offset - 12, 'PNG_TRUNCATED')
    const type = bytes.toString('latin1', offset + 4, offset + 8)
    const data = bytes.subarray(offset + 8, offset + 8 + length)
    requirePng(/^[A-Za-z]{4}$/.test(type) && /^[A-Z]$/.test(type[2]), 'PNG_CHUNK_TYPE')
    requirePng(pngCrc32(bytes.subarray(offset + 4, offset + 8 + length)) === bytes.readUInt32BE(offset + 8 + length), 'PNG_CRC')
    requirePng(offset !== 8 || type === 'IHDR', 'PNG_IHDR_ORDER')
    if (type === 'IHDR') {
      requirePng(!header && length === 13, 'PNG_IHDR')
      header = true
      width = data.readUInt32BE(0)
      height = data.readUInt32BE(4)
      requirePng(width > 0 && height > 0 && width <= MAX_DIMENSION && height <= MAX_DIMENSION &&
        width * height <= PNG_MAX_PIXELS, 'PNG_DIMENSIONS')
      requirePng(data[8] === 8 && [0, 2, 4, 6].includes(data[9]) &&
        data[10] === 0 && data[11] === 0 && data[12] === 0, 'PNG_ENCODING')
      channels = ({ 0: 1, 2: 3, 4: 2, 6: 4 } as Record<number, number>)[data[9]]
    }
    requirePng(!['PLTE', 'tRNS', 'acTL', 'fcTL', 'fdAT'].includes(type), 'PNG_UNSUPPORTED_CHUNK')
    requirePng(['IHDR', 'IDAT', 'IEND'].includes(type) || /^[a-z]$/.test(type[0]), 'PNG_CRITICAL_CHUNK')
    if (type === 'IDAT') {
      requirePng(header && !dataFinished, 'PNG_IDAT_ORDER')
      seenData = true
      idat.push(data)
    } else if (seenData) dataFinished = true
    offset += length + 12
    if (type === 'IEND') {
      requirePng(length === 0 && seenData, 'PNG_IEND')
      ended = true
      break
    }
  }
  requirePng(ended && offset === bytes.length, 'PNG_IEND_OR_TRAILING')
  const rowBytes = width * channels
  const expectedBytes = (rowBytes + 1) * height
  const compressed = Buffer.concat(idat)
  let scanlines: Buffer
  try {
    // Node returns {buffer, engine} for info:true; @types/node's sync overload
    // still types it as Buffer. Keep the runtime boundary explicit.
    const inflated = inflateSync(compressed, { maxOutputLength: expectedBytes, info: true }) as unknown as {
      buffer: Buffer
      engine: { bytesWritten: number }
    }
    requirePng(inflated.engine.bytesWritten === compressed.length, 'PNG_ZLIB_TRAILING')
    scanlines = inflated.buffer
  } catch (error) {
    if (error instanceof PngValidationError) throw error
    throw new PngValidationError('PNG_DECODE')
  }
  requirePng(scanlines.length === expectedBytes, 'PNG_SCANLINE_LENGTH')
  // Memory remains bounded to <= 3 MiB pixel data plus <= 3 MiB scanlines.
  const pixels = Buffer.alloc(rowBytes * height)
  for (let y = 0; y < height; y++) {
    const input = y * (rowBytes + 1), output = y * rowBytes
    const filter = scanlines[input]
    requirePng(filter <= 4, 'PNG_FILTER')
    for (let x = 0; x < rowBytes; x++) {
      const a = x >= channels ? pixels[output + x - channels] : 0
      const b = y ? pixels[output + x - rowBytes] : 0
      const c = y && x >= channels ? pixels[output + x - rowBytes - channels] : 0
      const predictor = filter === 0 ? 0 : filter === 1 ? a : filter === 2 ? b :
        filter === 3 ? Math.floor((a + b) / 2) : paeth(a, b, c)
      pixels[output + x] = (scanlines[input + x + 1] + predictor) & 255
    }
  }
  return {
    mimeType: 'image/png', sizeBytes: bytes.length, width, height,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    pixelSha256: createHash('sha256').update(pixels).digest('hex'),
  }
}
