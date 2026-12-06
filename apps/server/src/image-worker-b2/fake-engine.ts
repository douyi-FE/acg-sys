import * as http from 'node:http';
import { deflateSync } from 'node:zlib';
import { pngCrc32 } from '../assets/png';
import { HTTP_BODY_MAX_BYTES } from './execution';

const PNG_WORD_BYTES = 4;
const PNG_CHUNK_OVERHEAD = 12;
const PNG_DATA_OFFSET = 8;
const PNG_IHDR_BYTES = 13;
const PNG_BIT_DEPTH = 8;
const PNG_RGBA_COLOR_TYPE = 6;
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const PNG_SCANLINE = Buffer.from([0, 10, 20, 30, 255]);
const HTTP_NOT_FOUND = 404;
const HTTP_FAILED = 500;
const DEFAULT_DELAY_MS = 200;
const MAX_DELAY_MS = 1000;

function chunk(type: string, data: Buffer): Buffer {
  const bytes = Buffer.alloc(data.length + PNG_CHUNK_OVERHEAD);
  bytes.writeUInt32BE(data.length);
  bytes.write(type, PNG_WORD_BYTES);
  data.copy(bytes, PNG_DATA_OFFSET);
  bytes.writeUInt32BE(pngCrc32(bytes.subarray(PNG_WORD_BYTES, -PNG_WORD_BYTES)), bytes.length - PNG_WORD_BYTES);
  return bytes;
}
export function fakePng(): Buffer {
  const header = Buffer.alloc(PNG_IHDR_BYTES);
  header.writeUInt32BE(1, 0);
  header.writeUInt32BE(1, PNG_WORD_BYTES);
  header[8] = PNG_BIT_DEPTH;
  header[9] = PNG_RGBA_COLOR_TYPE;
  return Buffer.concat([PNG_SIGNATURE, chunk('IHDR', header),
    chunk('IDAT', deflateSync(PNG_SCANLINE)), chunk('IEND', Buffer.alloc(0))]);
}

/** No spawn, external executable, model path, GPU or user-selectable endpoint. */
export class FakeEngine {
  private server: http.Server | null = null;
  readonly bodies: Buffer[] = [];
  private active = 0;
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  maxActive = 0;
  constructor(readonly mode: 'success' | 'unknown' | 'failed' | 'delayed' = 'success',
    readonly delayMs = DEFAULT_DELAY_MS) {
    if (!['success', 'unknown', 'failed', 'delayed'].includes(mode)) {
      throw new Error('FAKE_ENGINE_MODE_INVALID');
    }
    if (!Number.isSafeInteger(delayMs) || delayMs < 0 || delayMs > MAX_DELAY_MS) {
      throw new Error('FAKE_ENGINE_DELAY_INVALID');
    }
  }
  async start(): Promise<number> {
    if (this.server) {
      throw new Error('FAKE_ENGINE_ALREADY_STARTED');
    }
    const server = http.createServer((req, res) => {
      if (req.method !== 'POST' || req.url !== '/sdapi/v1/txt2img') {
        res.writeHead(HTTP_NOT_FOUND).end();
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      let counted = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      res.once('close', () => {
        if (timer !== undefined) {
          clearTimeout(timer);
          this.timers.delete(timer);
        }
        if (counted) {
          this.active--;
          counted = false;
        }
      });
      req.on('error', () => res.destroy());
      req.on('data', (bytes: Buffer) => {
        size += bytes.length;
        if (size > HTTP_BODY_MAX_BYTES) {
          req.destroy();
        }
        else {
          chunks.push(bytes);
        }
      });
      req.on('end', () => {
        if (req.destroyed || res.destroyed || size > HTTP_BODY_MAX_BYTES) {
          return;
        }
        counted = true;
        this.bodies.push(Buffer.concat(chunks));
        this.active++;
        this.maxActive = Math.max(this.maxActive, this.active);
        if (this.mode === 'unknown') {
          res.destroy();
        }
        else if (this.mode === 'failed') {
          res.writeHead(HTTP_FAILED).end('fake failure');
        }
        else {
          const respond = () => {
            if (timer !== undefined) {
              this.timers.delete(timer);
              timer = undefined;
            }
            if (res.destroyed) {
              return;
            }
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({images: [fakePng().toString('base64')]}));
          };
          if (this.mode === 'delayed') {
            timer = setTimeout(respond, this.delayMs);
            this.timers.add(timer);
          } else {
            respond();
          }
        }
      });
    });
    this.server = server;
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.removeListener('error', reject);
        resolve();
      });
    });
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('FAKE_ENGINE_ADDRESS_INVALID');
    }
    return address.port;
  }
  async stop(): Promise<void> {
    if (!this.server) {
      return;
    }
    const server = this.server;
    for (const timer of this.timers) {
      clearTimeout(timer);
    }
    this.timers.clear();
    await new Promise<void>((resolve, reject) => {
      server.close(error => (error ? reject(error) : resolve()));
      server.closeAllConnections();
    });
    this.server = null;
  }
}
