import { ConflictException } from '@nestjs/common'

export function timestampMs(value: unknown): number {
  return value instanceof Date ? value.getTime() : typeof value === 'string' ? Date.parse(value) : NaN
}

// Rows written before productionRole existed belong to the legacy runner.
export function isLegacyTask(task: Record<string, unknown> | null | undefined) {
  return !!task && (task.productionRole === undefined || task.productionRole === 'legacy')
}

export function requireLegacyTask(task: Record<string, unknown> | null | undefined) {
  if (!isLegacyTask(task)) throw new ConflictException('PRODUCTION_TASK_REQUIRES_V2')
}
