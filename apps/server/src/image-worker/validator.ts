import * as fs from 'node:fs'
import { dirname, isAbsolute } from 'node:path'
import { PNG_MAX_BYTES, validatePng } from '../assets/png'
import type { PngInfo } from '../assets/png'
import { WorkerFault } from './contracts'
import type { ImageResult, WorkerConfig } from './contracts'

export const IMAGE_RESPONSE_MAX_BYTES = 24 * 1024 * 1024
const invalid = (): never => {
  throw new WorkerFault('IMAGE_INVALID', 'Image response or private output failed validation')
}

export class ImageResultValidator {
  constructor(private readonly parameters: WorkerConfig['parameters']) {}

  validateResponse(status: number, body: Buffer): { bytes: Buffer; info: PngInfo } {
    if (status !== 200 || body.length > IMAGE_RESPONSE_MAX_BYTES ||
      !Buffer.from(body.toString('utf8'), 'utf8').equals(body)) invalid()
    let value: unknown
    try { value = JSON.parse(body.toString('utf8')) } catch { return invalid() }
    const images = (value as { images?: unknown } | null)?.images
    if (!Array.isArray(images) || images.length !== 1 || typeof images[0] !== 'string') invalid()
    let encoded: string = (images as string[])[0]
    if (encoded.startsWith('data:')) {
      if (!encoded.startsWith('data:image/png;base64,')) invalid()
      encoded = encoded.slice('data:image/png;base64,'.length)
    }
    if (!encoded.length || encoded.length > Math.ceil(PNG_MAX_BYTES / 3) * 4 ||
      encoded.length % 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)) invalid()
    const bytes = Buffer.from(encoded, 'base64')
    if (bytes.toString('base64') !== encoded) invalid()
    let info: PngInfo
    try { info = validatePng(bytes) } catch { return invalid() }
    if (info.width !== this.parameters.width || info.height !== this.parameters.height) invalid()
    return { bytes, info }
  }

  validateFile(path: string, expected: PngInfo): ImageResult {
    if (!isAbsolute(path)) invalid()
    for (let ancestor = dirname(path); ; ancestor = dirname(ancestor)) {
      const stat = fs.lstatSync(ancestor)
      if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o022) ||
        (stat.uid !== process.getuid?.() && stat.uid !== 0)) invalid()
      if (ancestor === dirname(ancestor)) break
    }
    const before = fs.lstatSync(path)
    const safe = (stat: fs.Stats) => stat.isFile() && !stat.isSymbolicLink() &&
      stat.uid === process.getuid?.() && !(stat.mode & 0o077) && stat.nlink === 1 &&
      stat.size > 0 && stat.size <= PNG_MAX_BYTES
    if (!safe(before)) invalid()
    const fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
    try {
      const stat = fs.fstatSync(fd)
      if (!safe(stat) || stat.dev !== before.dev || stat.ino !== before.ino) invalid()
      const bytes = Buffer.alloc(stat.size)
      let offset = 0
      while (offset < bytes.length) {
        const n = fs.readSync(fd, bytes, offset, bytes.length - offset, offset)
        if (!n) invalid()
        offset += n
      }
      if (fs.readSync(fd, Buffer.alloc(1), 0, 1, offset)) invalid()
      const after = fs.fstatSync(fd), named = fs.lstatSync(path)
      if (!safe(after) || !safe(named) || named.ino !== stat.ino || named.dev !== stat.dev ||
        after.size !== stat.size || after.mtimeMs !== stat.mtimeMs || after.ctimeMs !== stat.ctimeMs) invalid()
      let info: PngInfo
      try { info = validatePng(bytes) } catch { return invalid() }
      if (info.width !== this.parameters.width || info.height !== this.parameters.height ||
        (['mimeType', 'sizeBytes', 'width', 'height', 'sha256', 'pixelSha256'] as const)
          .some(key => info[key] !== expected[key])) invalid()
      return { ...info, path }
    } finally { fs.closeSync(fd) }
  }
}
