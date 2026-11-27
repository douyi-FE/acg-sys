// Local type shims replacing `@prisma/client` at compile time. The app no longer
// runs a database, so these are deliberately permissive type aliases rather than
// a faithful re-creation of Prisma's generated types. Runtime values are plain
// JSON rows written to storage/<model>.json.
export type Json = null | string | number | boolean | Json[] | { [key: string]: Json }
export type InputJsonValue = Json
export type InputJsonObject = { [key: string]: Json }
export type JsonValue = Json
export const JsonNull = null
export const DbNull = null
export interface TransactionClient {
  [key: string]: unknown
}
export type TransactionIsolationLevel = object
export const TransactionIsolationLevel = {} as const
export type ServiceKind = 'COMFYUI' | 'OPENAI' | 'OLLAMA' | 'LOCOMODEL'
export interface Asset { id: string; userId: string; storagePath?: string | null; [key: string]: unknown }
export interface Task { id: string; userId: string; title: string; kind: string; status: string; progress: number; stageIndex: number; stages: unknown[]; request: Record<string, unknown>; script: string; previousScript: string; characters: unknown[]; shots: unknown[]; logs: unknown[]; retries: number; approved: boolean; error?: string | null; isPublic: boolean; createdAt: Date; updatedAt: Date; [key: string]: unknown }
export interface Workflow { id: string; version: string; status: string; workflowJson?: Json | null; apiWorkflowJson?: Json | null; mapping?: Json | null; metadata?: Json | null; createdAt: Date; updatedAt: Date; [key: string]: unknown }
export interface AIService { id: string; kind: string; baseUrl: string; secretEncrypted?: string | null; health?: unknown; [key: string]: unknown }
export interface Execution { id: string; taskId: string; userId: string; provider: string; status: string; input: Json; promptId?: string | null; [key: string]: unknown }
export interface WorkflowVersion { id: string; workflowId: string; version: string; [key: string]: unknown }
export interface Role { id: string; name: string; enabled: boolean; builtIn: boolean; permissions?: { permissionId: string }[]; [key: string]: unknown }