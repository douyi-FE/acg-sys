import { ConflictException, Injectable, NotFoundException } from '@nestjs/common'
import { DatabaseService, type Facade } from '../database/database.service'
import type { ProductionRole } from '../database/types'

export type ProductionStatus = 'QUEUED' | 'RUNNING' | 'REVIEWING' | 'SUCCESS' | 'FAILED' | 'CANCELLED' | 'UNKNOWN_OUTCOME'
type TaskRow = Record<string, unknown> & {
  id: string
  status: string
  parentTaskId?: string | null
  rootTaskId?: string | null
  productionRole?: ProductionRole
  revision?: number
}

const CHILD_ROLES: Record<ProductionRole, ProductionRole | undefined> = {
  legacy: undefined,
  batch: 'article',
  article: 'image',
  image: undefined,
}

const ALLOWED_TRANSITIONS: Record<string, string[]> = {
  QUEUED: ['RUNNING', 'CANCELLED', 'FAILED', 'UNKNOWN_OUTCOME'],
  RUNNING: ['REVIEWING', 'SUCCESS', 'FAILED', 'CANCELLED', 'UNKNOWN_OUTCOME'],
  REVIEWING: ['SUCCESS', 'FAILED', 'CANCELLED'],
  UNKNOWN_OUTCOME: ['SUCCESS', 'FAILED'],
  FAILED: ['QUEUED'],
  CANCELLED: ['QUEUED'],
  SUCCESS: [],
}

function now() {
  return new Date().toISOString()
}

export function productionRole(row: { productionRole?: unknown }): ProductionRole {
  return row.productionRole === 'batch' || row.productionRole === 'article' || row.productionRole === 'image'
    ? row.productionRole
    : 'legacy'
}

@Injectable()
export class ProductionOrchestrator {
  constructor(private readonly db: DatabaseService) {}

  private task(id: string) {
    return this.db.task.findUnique({ where: { id } }) as TaskRow | null
  }

  private assertRole(task: TaskRow | null, expected: ProductionRole) {
    if (!task) throw new NotFoundException('任务不存在')
    if (productionRole(task) !== expected) throw new ConflictException(`任务角色必须是 ${expected}`)
  }

  private ancestors(tasks: Facade, task: TaskRow) {
    const chain: TaskRow[] = []
    const seen = new Set([task.id])
    let child = task
    while (child.parentTaskId != null) {
      if (seen.has(child.parentTaskId)) throw new ConflictException('任务父子关系不能形成循环')
      const parent = tasks.findUnique({ where: { id: child.parentTaskId } }) as TaskRow | null
      if (!parent || parent.userId !== task.userId) throw new NotFoundException('父任务不存在')
      if (CHILD_ROLES[productionRole(parent)] !== child.productionRole || parent.rootTaskId !== task.rootTaskId) {
        throw new ConflictException('父子任务角色或根任务不匹配')
      }
      chain.push(parent)
      seen.add(parent.id)
      child = parent
    }
    if (child.productionRole !== 'batch' || child.id !== task.rootTaskId) throw new ConflictException('根任务必须是批次')
    return chain
  }

  async createTask(input: Parameters<ProductionOrchestrator['createTaskInTransaction']>[1]) {
    return this.db.$transaction(tx => this.createTaskInTransaction(tx, input))
  }

  createTaskInTransaction(tx: DatabaseService, input: {
    userId: string
    title: string
    role: Exclude<ProductionRole, 'legacy'>
    kind?: string
    parentTaskId?: string | null
    stageKey?: string | null
    request?: Record<string, unknown>
  }) {
      const parent = input.parentTaskId != null ? tx.task.findUnique({ where: { id: input.parentTaskId } }) as TaskRow | null : null
      let ancestors: TaskRow[] = []
      if (input.parentTaskId != null) {
        if (!parent || parent.userId !== input.userId) throw new NotFoundException('父任务不存在')
        const expectedChild = CHILD_ROLES[productionRole(parent)]
        if (expectedChild !== input.role) throw new ConflictException('任务角色与父任务角色不匹配')
        ancestors = [parent, ...this.ancestors(tx.task, parent)]
        if (parent.status === 'UNKNOWN_OUTCOME' && !tx.task.count({ where: { parentTaskId: parent.id } })) {
          throw new ConflictException('叶子任务结果未知，必须先对账')
        }
      } else if (input.role !== 'batch') throw new ConflictException('非批次任务必须指定父任务')
      const id = `${input.role}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
      const rootTaskId = parent?.rootTaskId ?? id
      const created = tx.task.create({
        data: {
          id,
          userId: input.userId,
          title: input.title,
          kind: input.kind ?? (input.role === 'image' ? 'image' : 'article'),
          productionRole: input.role,
          parentTaskId: input.parentTaskId ?? null,
          rootTaskId,
          stageKey: input.stageKey ?? null,
          request: input.request ?? {},
          stages: [],
          characters: [],
          shots: [],
          logs: [],
          script: '',
          previousScript: '',
          revision: 0,
        },
      })
      this.rollUp(tx.task, ancestors)
      return created
  }

  private rollUp(tasks: Facade, ancestors: TaskRow[]) {
    for (const parent of ancestors) {
      const children = tasks.findMany({ where: { parentTaskId: parent.id } }) as TaskRow[]
      if (!children.length) continue
      const counts: Record<string, number> = {}
      for (const child of children) {
        if (child.userId !== parent.userId || child.rootTaskId !== parent.rootTaskId ||
            child.productionRole !== CHILD_ROLES[productionRole(parent)] || !Object.hasOwn(ALLOWED_TRANSITIONS, child.status)) {
          throw new ConflictException('子任务关系或状态无效')
        }
        // Propagate leaf counts so a mixed article does not hide its successful images.
        const nested = child.childCounts as Record<string, number> | undefined
        for (const [status, count] of Object.entries(nested ?? { [child.status]: 1 })) {
          counts[status] = (counts[status] ?? 0) + count
        }
      }
      const statuses = Object.keys(counts)
      let status = statuses[0]
      if (counts.UNKNOWN_OUTCOME) status = 'UNKNOWN_OUTCOME'
      else if (statuses.length > 1) {
        status = counts.QUEUED || counts.RUNNING || counts.REVIEWING ? 'RUNNING' : counts.FAILED ? 'FAILED' : 'CANCELLED'
      }
      if (parent.status !== status || JSON.stringify(parent.childCounts) !== JSON.stringify(counts)) {
        tasks.update({ where: { id: parent.id, revision: parent.revision }, data: { status, childCounts: counts, error: null } })
      }
    }
  }

  async updateStatus(id: string, expectedRevision: number, nextStatus: ProductionStatus, error?: unknown) {
    return this.changeLeaf(id, expectedRevision, nextStatus, error)
  }

  retryTask(id: string, revision: number, userId: string) {
    return this.changeLeaf(id, revision, 'QUEUED', null, { userId })
  }

  private changeLeaf(id: string, revision: number, status: ProductionStatus, error?: unknown, actor?: { userId: string }) {
    return this.db.$transaction(tx => {
      const current = tx.task.findUnique({ where: { id } }) as TaskRow | null
      if (!current || productionRole(current) === 'legacy' || (actor && actor.userId !== current.userId)) {
        throw new NotFoundException('任务不存在')
      }
      if (!Number.isSafeInteger(revision) || revision < 0 || current.revision !== revision) throw new ConflictException('任务版本冲突')
      const ancestors = this.ancestors(tx.task, current)
      if (current.productionRole === 'batch' || tx.task.count({ where: { parentTaskId: id } })) {
        throw new ConflictException('只能更新叶子任务')
      }
      if (!ALLOWED_TRANSITIONS[current.status]?.includes(status)) throw new ConflictException(`不允许将任务从 ${current.status} 变更为 ${status}`)
      const updated = tx.task.update({ where: { id, revision }, data: {
        status,
        error: status === 'UNKNOWN_OUTCOME'
          ? { code: 'UNKNOWN_OUTCOME', ...(typeof error === 'object' && error), retrySafe: false }
          : error ?? null,
        ...(status === 'QUEUED' ? { retries: Number(current.retries ?? 0) + 1 } : {}),
      } })
      this.rollUp(tx.task, ancestors)
      return updated
    })
  }

  async summarizeParent(parentTaskId: string) {
    return this.db.$transaction(tx => {
      const parent = tx.task.findUnique({ where: { id: parentTaskId } }) as TaskRow | null
      if (!parent || productionRole(parent) === 'legacy' || productionRole(parent) === 'image') return parent
      this.rollUp(tx.task, [parent, ...this.ancestors(tx.task, parent)])
      return tx.task.findUnique({ where: { id: parentTaskId } })
    })
  }

  async createArticle(data: Record<string, unknown>, userId: string, canManage = false) {
    const batchTask = this.task(String(data.batchTaskId))
    const articleTask = this.task(String(data.articleTaskId))
    if (!batchTask || !articleTask || !userId || (!canManage && (batchTask.userId !== userId || articleTask.userId !== userId))) {
      throw new NotFoundException('任务不存在')
    }
    this.assertRole(batchTask, 'batch')
    this.assertRole(articleTask, 'article')
    if (!articleTask || articleTask.parentTaskId !== batchTask!.id) throw new ConflictException('文章任务不是该批次的子任务')
    const timestamp = now()
    return this.db.article.create({ data: {
      ...(data.id === undefined ? {} : { id: String(data.id) }),
      batchTaskId: batchTask!.id,
      articleTaskId: articleTask!.id,
      title: String(data.title ?? ''),
      summary: String(data.summary ?? ''),
      categorySnapshot: data.categorySnapshot ?? {},
      seriesId: data.seriesId ?? null,
      originalMarkdown: String(data.originalMarkdown ?? ''),
      finalMarkdown: String(data.finalMarkdown ?? ''),
      contentRevision: 0,
      adoptedAssets: [],
      assemblyHash: manifestHash([]),
      reviewHistory: [],
      reviewStatus: 'PENDING',
      status: 'DRAFT',
      createdAt: timestamp,
      updatedAt: timestamp,
    } })
  }

  listArticles(userId: string, canManage: boolean) {
    const articles = this.db.article.findMany({ orderBy: { updatedAt: 'desc' } }) as Array<Record<string, unknown>>
    const taskIds = new Set((this.db.task.findMany({ where: canManage ? {} : { userId } }) as TaskRow[]).map(task => task.id))
    return articles.filter(article => userId && taskIds.has(String(article.articleTaskId)))
      .map(article => this.currentAssembly(article))
  }

  getArticle(id: string, userId: string, canManage: boolean) {
    return this.currentAssembly(this.authorizedArticle(this.db, id, userId, canManage))
  }

  private currentAssembly(article: Record<string, unknown>): Record<string, unknown> {
    const assets = (article.adoptedAssets ?? []) as AdoptedImage[]
    const hash = manifestHash(assets)
    const history = (article.reviewHistory ?? []) as ArticleReview[]
    const latest = history.at(-1)
    const stale = { ...article, ...this.pendingReview(), status: 'STALE', assemblyHash: null, finalMarkdown: '' }
    if ((article.assemblyHash != null && article.assemblyHash !== hash) ||
      (article.reviewStatus !== 'PENDING' && (!latest?.reviewerId || latest.status !== article.reviewStatus ||
        latest.contentRevision !== article.contentRevision || latest.assemblyHash !== hash))) return stale
    try {
      this.validateManifest(this.db, article, assets)
    } catch (error) {
      if (!(error instanceof ConflictException || error instanceof NotFoundException)) throw error
      return stale
    }
    return { ...article, adoptedAssets: assets, assemblyHash: hash, reviewHistory: history }
  }

  async updateArticle(id: string, expectedRevision: number, data: Record<string, unknown>, userId: string, canManage = false) {
    const article = this.getArticle(id, userId, canManage)
    this.checkRevision(article, expectedRevision)
    const allowed = ['title', 'summary', 'categorySnapshot', 'seriesId', 'originalMarkdown']
    if (!Object.keys(data).length || Object.keys(data).some(key => !allowed.includes(key))) throw new ConflictException('不支持的文章修改')
    const next: Record<string, unknown> = { ...data, updatedAt: now() }
    if (data.originalMarkdown !== undefined && typeof data.originalMarkdown !== 'string') throw new ConflictException('原稿必须为字符串')
    if (data.originalMarkdown !== undefined && data.originalMarkdown !== article.originalMarkdown) {
      Object.assign(next, this.pendingReview())
      next.contentRevision = Number(article.contentRevision ?? 0) + 1
    }
    const saved = this.db.article.update({ where: { id, revision: expectedRevision }, data: next })
    return { ...saved, ...this.currentAssembly(saved) }
  }

  async createImagePlan(data: Record<string, unknown>, userId: string, canManage = false) {
    const placeholderId = data.placeholderId
    if (typeof placeholderId !== 'string' || !/^[\w.-]+$/u.test(placeholderId)) throw new ConflictException('图片占位符无效')
    if (typeof data.imageId !== 'string' || !data.imageId.trim()) throw new ConflictException('图片编号不能为空')
    if (data.position != null && (!Number.isSafeInteger(data.position) || Number(data.position) < 0)) throw new ConflictException('位置无效')
    if (data.position == null && !(typeof data.paragraphId === 'string' && data.paragraphId.trim())) {
      throw new ConflictException('图片计划必须绑定 paragraphId 或 position')
    }
    const timestamp = now()
    return this.db.$transaction(tx => {
      const articleId = String(data.articleId)
      this.authorizedArticle(tx, articleId, userId, canManage)
      if (tx.imagePlan.findFirst({ where: { articleId, imageId: data.imageId } })) {
        throw new ConflictException('图片编号重复')
      }
      return tx.imagePlan.create({ data: {
      ...(data.id === undefined ? {} : { id: String(data.id) }),
      articleId,
      imageId: String(data.imageId ?? ''),
      placeholderId,
      paragraphId: data.paragraphId ?? null,
      position: data.position ?? null,
      prompt: String(data.prompt ?? ''),
      promptRevision: 0,
      modelName: data.modelName ?? null,
      providerName: data.providerName ?? null,
      width: data.width ?? null,
      height: data.height ?? null,
      aspectRatio: data.aspectRatio ?? null,
      status: 'PLANNED',
      errorMessage: null,
      retryCount: 0,
      assetId: null,
      assetRevision: null,
      reviewStatus: 'PENDING',
      createdAt: timestamp,
      updatedAt: timestamp,
      } })
    })
  }

  listImagePlans(articleId: string, userId: string, canManage = false) {
    this.getArticle(articleId, userId, canManage)
    return this.db.imagePlan.findMany({ where: { articleId }, orderBy: { position: 'asc' } })
  }

  private pendingReview() {
    return { reviewStatus: 'PENDING', reviewedContentRevision: null, status: 'DRAFT' }
  }

  private authorizedArticle(db: DatabaseService, id: string, userId: string, canManage: boolean) {
    const article = db.article.findUnique({ where: { id } })
    const task = article && db.task.findUnique({ where: { id: article.articleTaskId } })
    if (!userId || !article || !task || (!canManage && task.userId !== userId)) throw new NotFoundException('文章不存在')
    return article
  }

  private checkRevision(row: Record<string, unknown>, revision: number) {
    if (!Number.isSafeInteger(revision) || row.revision !== revision) throw new ConflictException('版本冲突')
  }

  private decision(status: unknown) {
    if (status !== 'APPROVED' && status !== 'REJECTED') throw new ConflictException('审核结果无效')
    return status
  }

  private boundAsset(tx: DatabaseService, article: Record<string, unknown>, id: unknown, revision: unknown) {
    const asset = typeof id === 'string' && tx.asset.findUnique({ where: { id } })
    const task = tx.task.findUnique({ where: { id: article.articleTaskId } })
    if (!asset || !task || (asset.userId !== task.userId && asset.isPublic !== true)) throw new NotFoundException('图片资产不存在')
    if (asset.type !== 'image' || !asset.storagePath || !Number.isSafeInteger(revision) || revision !== asset.revision) {
      throw new ConflictException('图片资产不可用或版本已变化')
    }
    return asset
  }

  async reviewArticle(id: string, revision: number, status: unknown, userId: string, canManage = false) {
    return this.db.$transaction(tx => {
      const article = this.authorizedArticle(tx, id, userId, canManage)
      this.checkRevision(article, revision)
      const assets: AdoptedImage[] = article.adoptedAssets ?? []
      this.validateManifest(tx, article, assets)
      const assemblyHash = manifestHash(assets)
      const review: ArticleReview = { articleRevision: revision, contentRevision: article.contentRevision, assemblyHash,
        reviewerId: userId, reviewedAt: now(), status: this.decision(status) }
      return tx.article.update({ where: { id, revision }, data: {
        reviewStatus: review.status, reviewedContentRevision: review.contentRevision, assemblyHash, adoptedAssets: assets,
        status: 'DRAFT', reviewHistory: [...(article.reviewHistory ?? []), review], updatedAt: review.reviewedAt,
      } })
    })
  }

  async updateImagePlan(id: string, revision: number, data: Record<string, unknown>, userId: string, canManage = false, canManageAssets = false) {
    return this.changePlan(id, revision, userId, canManage, (tx, article, plan) => {
      if (!Object.keys(data).length || Object.keys(data).some(key => !['prompt', 'assetId', 'assetRevision'].includes(key))) {
        throw new ConflictException('不支持的图片计划修改')
      }
      if (data.prompt !== undefined && typeof data.prompt !== 'string') throw new ConflictException('提示词无效')
      const changes: Record<string, unknown> = { status: 'PLANNED', reviewStatus: 'PENDING' }
      if (data.prompt !== undefined) Object.assign(changes, {
        prompt: data.prompt, promptRevision: Number(plan.promptRevision) + 1, assetId: null, assetRevision: null,
      })
      if ('assetId' in data || 'assetRevision' in data) {
        const asset = this.boundAsset(tx, article, data.assetId, data.assetRevision)
        if (!canManageAssets && asset.userId !== userId && !asset.isPublic) throw new NotFoundException('图片资产不存在')
        Object.assign(changes, { assetId: asset.id, assetRevision: asset.revision })
      }
      return changes
    })
  }

  async reviewImagePlan(id: string, revision: number, status: unknown, userId: string, canManage = false, canManageAssets = false) {
    return this.changePlan(id, revision, userId, canManage, (tx, article, plan) => {
      const reviewStatus = this.decision(status)
      if (reviewStatus === 'APPROVED') {
        const asset = this.boundAsset(tx, article, plan.assetId, plan.assetRevision)
        if (!canManageAssets && asset.userId !== userId && !asset.isPublic) throw new NotFoundException('图片资产不存在')
      }
      const record = { status: reviewStatus, planRevision: revision, promptRevision: plan.promptRevision,
        assetId: plan.assetId, assetRevision: plan.assetRevision, reviewerId: userId, reviewedAt: now() }
      return { reviewStatus, status: reviewStatus, reviewHistory: [...(Array.isArray(plan.reviewHistory) ? plan.reviewHistory : []), record] }
    })
  }

  private changePlan(id: string, revision: number, userId: string, canManage: boolean,
    changes: (tx: DatabaseService, article: Record<string, unknown>, plan: Record<string, unknown>) => Record<string, unknown>) {
    return this.db.$transaction(tx => {
      const plan = tx.imagePlan.findUnique({ where: { id } })
      if (!plan) throw new NotFoundException('图片计划不存在')
      const article = this.authorizedArticle(tx, plan.articleId, userId, canManage)
      this.checkRevision(plan, revision)
      const data = changes(tx, article, plan)
      return tx.imagePlan.update({ where: { id, revision }, data: { ...data, updatedAt: now() } })
    })
  }

  private validateManifest(db: DatabaseService, article: Record<string, unknown>, assets: AdoptedImage[]) {
    for (const entry of assets) this.boundAsset(db, article, entry.assetId, entry.assetRevision)
  }

  async adoptImagePlan(id: string, revision: number, articleRevision: number, userId: string, canManage = false, canManageAssets = false) {
    return this.db.$transaction(tx => {
      const plan = tx.imagePlan.findUnique({ where: { id } })
      if (!plan) throw new NotFoundException('图片计划不存在')
      const article = this.authorizedArticle(tx, plan.articleId, userId, canManage)
      this.checkRevision(plan, revision)
      this.checkRevision(article, articleRevision)
      if (plan.reviewStatus !== 'APPROVED') throw new ConflictException('候选图片尚未审核通过')
      const asset = this.boundAsset(tx, article, plan.assetId, plan.assetRevision)
      if (!canManageAssets && asset.userId !== userId && !asset.isPublic) throw new NotFoundException('图片资产不存在')
      const previous: AdoptedImage[] = article.adoptedAssets ?? []
      const assets = previous.filter(entry => entry.placeholderId !== plan.placeholderId)
      assets.push({ placeholderId: plan.placeholderId, planId: id, planRevision: revision, assetId: asset.id, assetRevision: asset.revision })
      assets.sort((a, b) => a.placeholderId < b.placeholderId ? -1 : a.placeholderId > b.placeholderId ? 1 : 0)
      this.validateManifest(tx, article, assets)
      const assemblyHash = manifestHash(assets)
      if (article.assemblyHash === assemblyHash) return article
      return tx.article.update({ where: { id: article.id, revision: articleRevision }, data: {
        ...this.pendingReview(), adoptedAssets: assets, assemblyHash, updatedAt: now(),
      } })
    })
  }
}

import { createHash } from 'node:crypto'
import type { AdoptedImage, ArticleReview } from '../database/types'

function manifestHash(assets: AdoptedImage[]) {
  return createHash('sha256').update(JSON.stringify(assets.map(entry =>
    [entry.placeholderId, entry.planId, entry.planRevision, entry.assetId, entry.assetRevision]))).digest('hex')
}
