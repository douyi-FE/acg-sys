import { constants, closeSync, fstatSync, lstatSync, openSync, readSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { validateConfig } from './config'
import { faultInfo, WorkerFault } from './contracts'
import { WorkerLifecycle } from './lifecycle'

function readConfig(path: string): unknown {
  if (!isAbsolute(path)) throw new WorkerFault('CONFIG_INVALID', 'Configuration path must be absolute')
  const before = lstatSync(path)
  if (!before.isFile() || before.isSymbolicLink() || before.size > 1024 * 1024) {
    throw new WorkerFault('CONFIG_INVALID', 'Configuration must be a bounded regular JSON file')
  }
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const opened = fstatSync(fd)
    if (!opened.isFile() || opened.ino !== before.ino || opened.dev !== before.dev || opened.size !== before.size) {
      throw new WorkerFault('CONFIG_INVALID', 'Configuration identity changed')
    }
    const bytes = Buffer.alloc(opened.size)
    let offset = 0
    while (offset < bytes.length) {
      const n = readSync(fd, bytes, offset, bytes.length - offset, offset)
      if (!n) throw new WorkerFault('CONFIG_INVALID', 'Configuration incomplete')
      offset += n
    }
    const after = fstatSync(fd)
    if (after.size !== opened.size || after.mtimeMs !== opened.mtimeMs || after.ctimeMs !== opened.ctimeMs) {
      throw new WorkerFault('CONFIG_INVALID', 'Configuration changed while reading')
    }
    return JSON.parse(bytes.toString('utf8'))
  } finally { closeSync(fd) }
}

/** Explicit CLI only; never imported by Nest. Supervisor deployment is out of scope. */
export async function main(args = process.argv.slice(2)): Promise<number> {
  let worker: WorkerLifecycle | undefined
  let emergency = false
  const stop = (signal: string) => worker?.requestStop({ code: signal, message: `Worker received ${signal}` })
  const sigint = () => stop('SIGINT'), sigterm = () => stop('SIGTERM')
  const exception = () => { emergency = true; stop('UNCAUGHT_EXCEPTION') }
  const rejection = () => { emergency = true; stop('UNHANDLED_REJECTION') }
  try {
    if ((args.length !== 2 && args.length !== 3) || args[0] !== '--config' ||
      (args[2] !== undefined && args[2] !== '--validate-only')) {
      throw new WorkerFault('CLI_ARGUMENTS', 'Usage: node cli.js --config /absolute/config.json [--validate-only]')
    }
    const config = validateConfig(readConfig(args[1]))
    if (args[2] === '--validate-only') {
      process.stdout.write(JSON.stringify({ schema: config.schema, valid: true, executed: false }) + '\n')
      return 0
    }
    worker = new WorkerLifecycle(config)
    process.on('SIGINT', sigint)
    process.on('SIGTERM', sigterm)
    process.on('uncaughtException', exception)
    process.on('unhandledRejection', rejection)
    const report = await worker.run()
    process.stdout.write(JSON.stringify(report) + '\n')
    // A hung owned child remains supervised by this process; don't process.exit
    // or SIGKILL it merely to force an exit code. The report says incomplete.
    // Keep stop/exception handlers while a non-cooperative owned child remains.
    // Later signals stop no new work and NEVER trigger a second child SIGTERM.
    if (worker.hasUnclosedEngine) await worker.waitForEngineClose()
    return report.complete && !emergency ? 0 : 1
  } catch (error) {
    process.stdout.write(JSON.stringify({ schema: 'locmodel-image-worker-error/v1', error: faultInfo(error), complete: false }) + '\n')
    return 1
  } finally {
    process.off('SIGINT', sigint)
    process.off('SIGTERM', sigterm)
    process.off('uncaughtException', exception)
    process.off('unhandledRejection', rejection)
  }
}

if (require.main === module) void main().then(code => { process.exitCode = code })
