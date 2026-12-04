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
export interface Asset {
  id: string
  userId: string
  storagePath?: string | null
  revision?: number
  importOperationId?: string
  sha256?: string
  sizeBytes?: number
  width?: number
  height?: number
  [key: string]: unknown
}
export interface Task { id: string; userId: string; title: string; kind: string; status: string; progress: number; stageIndex: number; stages: unknown[]; request: Record<string, unknown>; script: string; previousScript: string; characters: unknown[]; shots: unknown[]; logs: unknown[]; retries: number; approved: boolean; error?: string | null; isPublic: boolean; createdAt: Date; updatedAt: Date; [key: string]: unknown }
export type ProductionRole = 'legacy' | 'batch' | 'article' | 'image'
export interface V2TaskFields {
  productionRole?: ProductionRole
  parentTaskId?: string | null
  rootTaskId?: string | null
  stageKey?: string | null
  revision?: number
}
export interface AdoptedImage {
  placeholderId: string
  planId: string
  planRevision: number
  assetId: string
  assetRevision: number
}
export interface ArticleReview {
  articleRevision: number
  contentRevision: number
  assemblyHash: string
  reviewerId: string
  reviewedAt: string
  status: 'APPROVED' | 'REJECTED'
}
export interface Article {
  revision: number
  id: string
  batchTaskId: string
  articleTaskId: string
  title: string
  summary: string
  categorySnapshot: unknown
  seriesId?: string | null
  originalMarkdown: string
  finalMarkdown: string
  contentRevision: number
  reviewedContentRevision?: number | null
  assemblyHash?: string | null
  adoptedAssets?: AdoptedImage[]
  reviewHistory?: ArticleReview[]
  reviewStatus: ProductionReviewStatus
  status: string
  createdAt: string
  updatedAt: string
  [key: string]: unknown
}
export type ProductionReviewStatus = 'PENDING' | 'APPROVED' | 'REJECTED'
export interface ImagePlan {
  revision: number
  reviewStatus?: ProductionReviewStatus
  reviewHistory?: Array<{
    status: 'APPROVED' | 'REJECTED'
    planRevision: number
    promptRevision: number
    assetId: string | null
    assetRevision: number | null
    reviewerId: string
    reviewedAt: string
  }>
  id: string
  articleId: string
  imageId: string
  placeholderId: string
  paragraphId?: string | null
  position?: number | null
  prompt: string
  promptRevision: number
  modelName?: string | null
  providerName?: string | null
  width?: number | null
  height?: number | null
  aspectRatio?: string | null
  status: string
  errorMessage?: string | null
  retryCount: number
  assetId?: string | null
  assetRevision?: number | null
  createdAt: string
  updatedAt: string
  [key: string]: unknown
}
export interface Workflow { id: string; version: string; status: string; workflowJson?: Json | null; apiWorkflowJson?: Json | null; mapping?: Json | null; metadata?: Json | null; createdAt: Date; updatedAt: Date; [key: string]: unknown }
export interface AIService { id: string; kind: string; baseUrl: string; secretEncrypted?: string | null; health?: unknown; [key: string]: unknown }
export interface Execution { id: string; taskId: string; userId: string; provider: string; status: string; input: Json; promptId?: string | null; [key: string]: unknown }
export interface WorkflowVersion { id: string; workflowId: string; version: string; [key: string]: unknown }
export interface Role { id: string; name: string; enabled: boolean; builtIn: boolean; permissions?: { permissionId: string }[]; [key: string]: unknown }
