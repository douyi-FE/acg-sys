import { accessSync, constants, lstatSync } from 'node:fs'
import { dirname, isAbsolute, parse, resolve } from 'node:path'
import { PNG_MAX_PIXELS } from '../assets/png'
import { WorkerFault, type WorkerConfig } from './contracts'

const invalid = (): never => { throw new WorkerFault('CONFIG_INVALID', 'Invalid or unknown Worker configuration') }
function object(value: unknown, required: string[], optional: string[] = []): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
    Object.getPrototypeOf(value) !== Object.prototype || Object.getOwnPropertySymbols(value).length) invalid()
  const descriptors = Object.getOwnPropertyDescriptors(value)
  if (Object.values(descriptors).some(d => !('value' in d) || !d.enumerable) ||
    Object.keys(descriptors).some(key => !required.includes(key) && !optional.includes(key)) ||
    required.some(key => !Object.hasOwn(value as object, key))) invalid()
  return value as Record<string, unknown>
}
function text(value: unknown, max = 4096): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max ||
    Array.from(value as string).some(character => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127)) invalid()
  return value as string
}
function path(value: unknown): string {
  const result = text(value)
  if (!isAbsolute(result) || result !== resolve(result) || result === parse(result).root) invalid()
  return result
}
function number(value: unknown, min: number, max: number, integer = true): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max ||
    (integer && !Number.isSafeInteger(value))) invalid()
  return value as number
}
function enumeration<T extends string>(value: unknown, allowed: readonly T[]): T {
  if (typeof value !== 'string' || !allowed.includes(value as T)) invalid()
  return value as T
}

/** Syntax-only, no IO. All fields are explicit; no engine argv escape hatch. */
export function validateConfig(input: unknown): WorkerConfig {
  const c = object(input, ['schema', 'evidenceRoot', 'engine', 'parameters', 'timing', 'resources', 'requests'])
  if (c.schema !== 'locmodel-image-worker/v1') invalid()
  const e = object(c.engine, ['executable', 'modelDirectories', 'diffusionModel', 'encoder', 'vae',
    'checkpoint', 'host', 'port', 'encoderBackend', 'vaeTiling'])
  if (!Array.isArray(e.modelDirectories) || !e.modelDirectories.length || e.modelDirectories.length > 16 ||
    typeof e.vaeTiling !== 'boolean' || e.host !== '127.0.0.1' || e.encoderBackend !== 'cpu') invalid()
  const p = object(c.parameters, ['width', 'height', 'steps', 'cfg_scale', 'seed', 'batch_size', 'sampler_name', 'scheduler'])
  const width = number(p.width, 1, 1024), height = number(p.height, 1, 1024)
  if (width * height > PNG_MAX_PIXELS || p.batch_size !== 1) invalid()
  const t = object(c.timing, ['healthTimeoutMs', 'startupTimeoutMs', 'healthPollMs',
    'requestTimeoutMs', 'cleanupTimeoutMs', 'portPollMs'])
  const r = object(c.resources, ['intervalMs', 'sampleTimeoutMs', 'maxGapMs', 'maxConsecutiveErrors',
    'minimumFreeMiB', 'minimumFreePercent', 'maximumSwapMiB', 'maximumWorkerRssMiB', 'maximumEngineRssMiB', 'stopOnPressure'])
  if (!Array.isArray(r.stopOnPressure) || r.stopOnPressure.length > 2 ||
    new Set(r.stopOnPressure).size !== r.stopOnPressure.length) invalid()
  if (!Array.isArray(c.requests) || !c.requests.length || c.requests.length > 100) invalid()
  const requests = (c.requests as unknown[]).map(request => {
    const q = object(request, ['operationId', 'prompt'], ['negativePrompt'])
    return {
      operationId: text(q.operationId, 256), prompt: text(q.prompt, 16384),
      ...(q.negativePrompt === undefined ? {} : { negativePrompt: q.negativePrompt === '' ? '' : text(q.negativePrompt, 16384) }),
    }
  })
  if (new Set(requests.map(q => q.operationId)).size !== requests.length) invalid()
  const config: WorkerConfig = {
    schema: 'locmodel-image-worker/v1', evidenceRoot: path(c.evidenceRoot),
    engine: {
      executable: path(e.executable), modelDirectories: (e.modelDirectories as unknown[]).map(path),
      diffusionModel: path(e.diffusionModel), encoder: path(e.encoder), vae: path(e.vae),
      checkpoint: text(e.checkpoint, 256), host: '127.0.0.1', port: number(e.port, 1024, 65535),
      encoderBackend: 'cpu', vaeTiling: e.vaeTiling as boolean,
    },
    parameters: { width, height, steps: number(p.steps, 1, 150), cfg_scale: number(p.cfg_scale, 0, 30, false),
      seed: number(p.seed, -1, 0xffffffff), batch_size: 1,
      sampler_name: enumeration(p.sampler_name, ['euler', 'euler_a', 'heun', 'dpm2', 'dpm++2s_a', 'dpm++2m', 'lcm']),
      scheduler: enumeration(p.scheduler, ['normal', 'karras', 'exponential', 'sgm_uniform', 'simple']) },
    timing: {
      healthTimeoutMs: number(t.healthTimeoutMs, 1, 60000),
      startupTimeoutMs: number(t.startupTimeoutMs, 1, 86400000),
      healthPollMs: number(t.healthPollMs, 1, 60000),
      requestTimeoutMs: number(t.requestTimeoutMs, 1, 86400000),
      cleanupTimeoutMs: number(t.cleanupTimeoutMs, 1, 86400000),
      portPollMs: number(t.portPollMs, 1, 60000),
    },
    resources: {
      intervalMs: number(r.intervalMs, 1, 60000), sampleTimeoutMs: number(r.sampleTimeoutMs, 1, 60000),
      maxGapMs: number(r.maxGapMs, 1, 300000), maxConsecutiveErrors: number(r.maxConsecutiveErrors, 1, 10),
      minimumFreeMiB: number(r.minimumFreeMiB, 0, 1048576, false),
      minimumFreePercent: number(r.minimumFreePercent, 0, 100, false),
      maximumSwapMiB: number(r.maximumSwapMiB, 0, 1048576, false),
      maximumWorkerRssMiB: number(r.maximumWorkerRssMiB, 1, 1048576, false),
      maximumEngineRssMiB: number(r.maximumEngineRssMiB, 1, 1048576, false),
      stopOnPressure: (r.stopOnPressure as unknown[]).map(value => enumeration(value, ['warning', 'critical'])),
    }, requests,
  }
  if (config.timing.healthTimeoutMs > config.timing.startupTimeoutMs ||
    config.timing.portPollMs > config.timing.cleanupTimeoutMs ||
    config.resources.maxGapMs < config.resources.intervalMs + config.resources.sampleTimeoutMs) invalid()
  return config
}

/** Preflight paths without invoking the engine. Trust same uid/root POSIX only. */
export function validateRuntimePaths(config: WorkerConfig): void {
  try {
    const check = (value: string, directory: boolean, executable = false) => {
      for (let parent = dirname(value); ; parent = dirname(parent)) {
        const stat = lstatSync(parent)
        if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o022) ||
          (stat.uid !== 0 && stat.uid !== process.getuid?.())) invalid()
        if (parent === dirname(parent)) break
      }
      const stat = lstatSync(value)
      if (stat.isSymbolicLink() || (directory ? !stat.isDirectory() : !stat.isFile()) ||
        (stat.mode & 0o022) || (stat.uid !== 0 && stat.uid !== process.getuid?.())) invalid()
      accessSync(value, executable ? constants.R_OK | constants.X_OK : constants.R_OK)
    }
    check(config.engine.executable, false, true)
    for (const directory of config.engine.modelDirectories) check(directory, true)
    for (const model of [config.engine.diffusionModel, config.engine.encoder, config.engine.vae]) check(model, false)
  } catch (error) {
    throw new WorkerFault('CONFIG_PATH_INVALID', 'Engine/model path is unavailable or unsafe', { cause: error })
  }
}
