import { BadRequestException, Body, ConflictException, Controller, Get, Param, Post, Req } from '@nestjs/common'
import { createHash, randomUUID } from 'node:crypto'
import type { InputJsonValue } from '../database/types'
import { DatabaseService } from '../database/database.service'
import { RequirePermission, type RequestUser } from '../common/permissions'
import { objectBody, text } from '../common/input'
import { record } from '../ai/mapping'
import { AiTransport, decryptSecret, readBounded, validateBaseUrl } from '../ai/transport'
import { StrataAgent, strataBase } from './strata'
import { ComateEngine } from './comate'
import { LlmProvider } from '../ai/llm.provider'
import { LocModelProvider } from '../ai/locmodel.provider'
import { defaultConfig, dispatch, emptyState, runFactory, type Connection, type FactoryAdapters, type FactoryConfig, type FactoryState, type Reference } from './engine'
import { OFFICIAL_PLATFORMS } from './comate'

const json = (value: unknown) => JSON.parse(JSON.stringify(value)) as InputJsonValue
type Request = { user: RequestUser }

export function parseConfig(input: unknown): FactoryConfig {
  const b = objectBody(input, ['enabled', 'modelId', 'mode', 'seriesId', 'sources', 'targets', 'engine', 'strata', 'comate'])
  if (b.engine !== undefined && !['http', 'strata', 'comate'].includes(String(b.engine))) throw new BadRequestException('无效生产引擎')
  const strata = { ...defaultConfig().strata! }
  if (b.strata !== undefined) {
    const raw = objectBody(b.strata, Object.keys(strata))
    for (const key of Object.keys(strata) as (keyof typeof strata)[]) {
      if (typeof raw[key] !== 'string' || (raw[key] as string).length > (key === 'prompt' ? 4000 : 2048)) throw new BadRequestException('Strata 配置格式错误')
      strata[key] = (raw[key] as string).trim()
    }
    strata.domains = strata.domains.toLowerCase()
    if (strata.domains.split(/[\s,，]+/).filter(Boolean).some(d => !/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/.test(d)))
      throw new BadRequestException('域名范围只填写域名，不含协议、路径或通配符')
    if (strata.hostUrl) strataBase(strata.hostUrl)
    if (strata.nativeModelId && (strata.connectionId || strata.remoteModelId)) throw new BadRequestException('请选择一个 Strata 模型')
  }
  const comate = { ...defaultConfig().comate! }
  if (b.comate !== undefined) {
    const raw = objectBody(b.comate, ['modelId', 'platforms', 'prompt'])
    if (typeof raw.modelId !== 'string' || raw.modelId.length > 191 || typeof raw.prompt !== 'string' || raw.prompt.length > 4000 || !Array.isArray(raw.platforms))
      throw new BadRequestException('Comate 配置格式错误')
    const allowed = new Set(OFFICIAL_PLATFORMS.map(p => p.id))
    const platforms = raw.platforms.map(p => String(p))
    if (platforms.length > OFFICIAL_PLATFORMS.length || platforms.some(p => !allowed.has(p as typeof comate.platforms[number])))
      throw new BadRequestException('不支持的媒体官网平台')
    comate.modelId = raw.modelId.trim()
    comate.platforms = [...new Set(platforms)] as typeof comate.platforms
    comate.prompt = raw.prompt.trim()
  }
  if (typeof b.enabled !== 'boolean' || !['hotspots', 'research', 'original'].includes(String(b.mode)))
    throw new BadRequestException('自动化配置格式错误')
  const connections = (value: unknown): Connection[] => {
    if (!Array.isArray(value) || value.length > 10) throw new BadRequestException('来源/目标最多 10 个')
    const rows = value.map(item => {
      const c = objectBody(item, ['id', 'name', 'baseUrl', 'path', 'credentialRef', 'account'])
      const result: Connection = {
        id: text(c.id, 'id', 100), name: text(c.name, 'name', 100),
        baseUrl: typeof c.baseUrl === 'string' ? c.baseUrl.trim() : '',
        path: typeof c.path === 'string' ? c.path.trim() : '',
        credentialRef: typeof c.credentialRef === 'string' ? c.credentialRef.trim() : '',
        account: typeof c.account === 'string' ? c.account.trim() : '',
      }
      if (result.baseUrl.length > 2048 || result.path.length > 2048 || result.credentialRef.length > 100 || result.account!.length > 200)
        throw new BadRequestException('接入参数过长')
      if (result.baseUrl) {
        try { validateBaseUrl(result.baseUrl, process.env.FACTORY_ALLOWED_HOSTS ?? '') }
        catch { throw new BadRequestException('接入地址不在 FACTORY_ALLOWED_HOSTS 白名单中') }
      }
      if (result.path && (!result.path.startsWith('/') || result.path.startsWith('//') || /[\\#]/.test(result.path)))
        throw new BadRequestException('path 必须为站内绝对路径')
      return result
    })
    if (new Set(rows.map(r => r.id)).size !== rows.length) throw new BadRequestException('接入 ID 重复')
    return rows
  }
  return { enabled: b.enabled, mode: b.mode as FactoryConfig['mode'], engine: b.engine === 'strata' ? 'strata' : b.engine === 'comate' ? 'comate' : 'http', strata, comate,
    modelId: typeof b.modelId === 'string' ? b.modelId.slice(0, 191) : '',
    seriesId: typeof b.seriesId === 'string' ? b.seriesId.slice(0, 191) : '',
    sources: connections(b.sources), targets: connections(b.targets) }
}

@Controller('api/factory-automation')
export class FactoryAutomationController {
  constructor(private readonly db: DatabaseService) {}
  private strata(userId: string, config: FactoryConfig) {
    const settings = config.strata
    if (!settings?.hostUrl) throw new BadRequestException('NOT_CONFIGURED: Strata Host')
    let token: string | undefined
    if (settings.credentialRef) {
      const all: unknown = JSON.parse(process.env.FACTORY_CREDENTIALS_JSON ?? '{}')
      const own = record(all) ? all[userId] : undefined
      const value = record(own) ? own[settings.credentialRef] : undefined
      if (!record(value) || value.baseUrl !== settings.hostUrl || value.purpose !== 'strata' || typeof value.secretEncrypted !== 'string')
        throw new BadRequestException('NOT_CONFIGURED: 用户专属 Strata 网关凭据')
      token = decryptSecret(value.secretEncrypted)
    }
    return new StrataAgent(settings.hostUrl, token)
  }
  @Post('strata/inspect') @RequirePermission('tasks.update')
  async inspectStrata(@Req() req: Request, @Body() input: unknown) {
    return this.strata(req.user.id, parseConfig(input)).inspect()
  }
  @Post('comate/inspect') @RequirePermission('tasks.update')
  async inspectComate(@Body() input: unknown) {
    parseConfig(input)
    try { return await new ComateEngine().inspect() }
    catch (error) { throw new BadRequestException(error instanceof Error ? error.message : '本机 Comate 检测失败') }
  }
  private async row(userId: string) {
    return this.db.factoryAutomation.upsert({ where: { userId }, create: { userId, config: json(defaultConfig()), state: json(emptyState()) }, update: {} })
  }
  @Get() @RequirePermission('tasks.read')
  async get(@Req() req: Request) {
    const row = await this.row(req.user.id)
    const { lockToken: _token, ...visible } = row
    void _token
    return { ...visible, recoverable: row.busy && !!row.lockStartedAt && Date.now() - row.lockStartedAt.getTime() >= 3600000,
      series: await this.db.contentSeries.findMany({ where: { userId: req.user.id } }) }
  }
  // Durable single-user queue: crashes leave busy=true for operator reconciliation.
  private async exclusive<T>(userId: string, action: (token: string) => Promise<T>) {
    await this.row(userId)
    const token = randomUUID()
    const claimed = await this.db.factoryAutomation.updateMany({ where: { userId, busy: false }, data: { busy: true, lockToken: token, lockStartedAt: new Date() } })
    if (!claimed.count) throw new ConflictException('自动化正在执行或上次执行中断待运维核对；不会自动重试发布')
    try { return await action(token) }
    finally { await this.db.factoryAutomation.updateMany({ where: { userId, lockToken: token }, data: { busy: false, lockToken: null, lockStartedAt: null } }) }
  }
  @Post('config') @RequirePermission('tasks.update')
  async configure(@Req() req: Request, @Body() input: unknown) {
    const config = parseConfig(input)
    return this.exclusive(req.user.id, async () => {
      await this.db.factoryAutomation.update({ where: { userId: req.user.id }, data: { config: json(config) } })
      return { saved: true }
    })
  }
  @Post('series/:id/policy') @RequirePermission('tasks.update')
  async policy(@Req() req: Request, @Param('id') id: string, @Body() input: unknown) {
    const b = objectBody(input, ['requireHumanReview', 'confirmation'])
    if (typeof b.requireHumanReview !== 'boolean' || (!b.requireHumanReview && b.confirmation !== '确认关闭文章人工审核'))
      throw new BadRequestException('关闭审核需要二次确认：确认关闭文章人工审核')
    return this.exclusive(req.user.id, () => this.db.$transaction(async tx => {
      const result = await tx.contentSeries.updateMany({ where: { id, userId: req.user.id }, data: { requireHumanReview: b.requireHumanReview as boolean } })
      if (!result.count) throw new BadRequestException('系列不存在')
      await tx.auditLog.create({ data: { userId: req.user.id, action: 'series.article-review-policy', targetId: id, metadata: json(b) } })
      return { saved: true }
    }))
  }
  private credential(userId: string, connection: Connection): string | undefined {
    try {
      const credentials: unknown = JSON.parse(process.env.FACTORY_CREDENTIALS_JSON ?? '{}')
      const own = record(credentials) ? credentials[userId] : undefined
      const value = record(own) ? own[connection.credentialRef] : undefined
      // Bind each secret to its destination and account, not just to a user-supplied reference.
      return record(value) && value.baseUrl === connection.baseUrl && value.path === connection.path &&
        (value.account ?? '') === (connection.account ?? '') && typeof value.token === 'string' && value.token
        ? value.token : undefined
    } catch { return undefined }
  }
  private async http(userId: string, connection: Connection, body?: unknown, key?: string) {
    const base = validateBaseUrl(connection.baseUrl, process.env.FACTORY_ALLOWED_HOSTS ?? '')
    const token = this.credential(userId, connection)
    if (!token) throw new Error('NOT_CONFIGURED: 接入授权')
    if (!connection.path.startsWith('/') || connection.path.startsWith('//') || /[\\#]/.test(connection.path)) throw new Error('无效接入路径')
    const url = new URL(base.toString().replace(/\/$/, '') + connection.path)
    if (url.origin !== base.origin || url.protocol !== 'https:') throw new Error('仅允许白名单 HTTPS 接入')
    const response = await fetch(url, {
      method: body === undefined ? 'GET' : 'POST', redirect: 'error', signal: AbortSignal.timeout(30000),
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...(key ? { 'Idempotency-Key': key } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    if (!response.ok) throw new Error(`接入 HTTP ${response.status}`)
    return JSON.parse((await readBounded(response, 1024 * 1024)).toString('utf8')) as unknown
  }
  private articleResult(result: unknown) {
    if (!record(result)) throw new Error('AI JSON 格式无效')
    return { title: text(result.title, 'title', 500), body: text(result.body, 'body', 60000), seriesName: text(result.seriesName, 'seriesName', 100) }
  }
  private adapters(userId: string, token: string): FactoryAdapters {
    return {
      id: randomUUID,
      research: (config, series) => config.engine === 'comate'
        ? new ComateEngine().research(config, series)
        : this.strata(userId, config).research(config, series),
      canPublish: target => !!this.credential(userId, target),
      series: () => this.db.contentSeries.findMany({ where: { userId } }),
      ensureSeries: async raw => {
        const name = text(raw.normalize('NFKC').trim(), 'seriesName', 100)
        const id = `auto-${createHash('sha256').update(`${userId}\0${name.toLowerCase()}`).digest('hex').slice(0, 48)}`
        return this.db.$transaction(async tx => {
          const existing = await tx.contentSeries.findFirst({ where: { userId, name } })
          if (existing) return existing
          return tx.contentSeries.upsert({ where: { id }, update: {}, create: {
            id, userId, name, description: `自动归类：${name}`, style: '事实与推断分开，保留来源', requireHumanReview: true,
          } })
        })
      },
      collect: async (source, query) => {
        const data = await this.http(userId, source, query ? { query, limit: 10 } : undefined)
        if (!record(data) || !Array.isArray(data.items)) throw new Error('来源契约要求 {items:[{title,url,summary}]}')
        return data.items.slice(0, 10).map((item): Reference => {
          if (!record(item)) throw new Error('来源格式无效')
          const url = text(item.url, 'url', 2048)
          const parsed = new URL(url)
          if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) throw new Error('来源 URL 无效')
          return { title: text(item.title, 'title', 500), url, summary: text(item.summary, 'summary', 4000) }
        })
      },
      generate: async (modelId, prompt) => {
        const model = await this.db.aIModel.findUnique({ where: { id: modelId }, include: { service: true } })
        if (!model?.enabled || !model.service.enabled || model.service.kind === 'COMFYUI') throw new Error('NOT_CONFIGURED: 可用文字模型')
        if (model.service.kind === 'LOCOMODEL') {
          const { result } = await new LocModelProvider().generate(model.service, model.remoteId, { prompt, mode: 'json' }, AbortSignal.timeout(180000))
          return this.articleResult(result)
        }
        const transport = new AiTransport()
        if (model.service.kind === 'OLLAMA') {
          const info = await transport.request(model.service, '/api/show', { body: { model: model.remoteId } })
          if (!Array.isArray(info.capabilities) || !info.capabilities.includes('completion')) throw new Error('TEXT_COMPLETION_CAPABILITY_REQUIRED')
        }
        const { result } = await new LlmProvider(transport).generate(model.service, model.remoteId, { prompt, mode: 'json' }, AbortSignal.timeout(180000))
        return this.articleResult(result)
      },
      publish: async (target, article, key) => {
        const receipt = await this.http(userId, target, {
          account: target.account, title: article.title, body: article.body, references: article.references, idempotencyKey: key,
        }, key)
        if (!record(receipt) || typeof receipt.externalId !== 'string' || !receipt.externalId.trim()) throw new Error('发布未返回外部 ID')
        let url: string | undefined
        if (typeof receipt.url === 'string') {
          const parsed = new URL(receipt.url)
          if (['http:', 'https:'].includes(parsed.protocol) && !parsed.username && !parsed.password) url = parsed.href
        }
        return { externalId: receipt.externalId, ...(url ? { url } : {}) }
      },
      save: async state => {
        for (const article of state.articles) for (const delivery of article.deliveries)
          if (delivery.status === 'READY' && !this.credential(userId, delivery.target)) delivery.status = 'NOT_CONFIGURED'
        const saved = await this.db.factoryAutomation.updateMany({
          where: { userId, busy: true, lockToken: token },
          data: { state: json(state), lockStartedAt: new Date() },
        })
        if (!saved.count) throw new ConflictException('执行锁已失效；本进程停止后续生成和发布')
      },
    }
  }
  @Post('run') @RequirePermission('tasks.create')
  async run(@Req() req: Request) {
    return this.exclusive(req.user.id, async token => {
      const row = await this.row(req.user.id)
      const state = row.state as unknown as FactoryState
      if (!(row.config as unknown as FactoryConfig).enabled) throw new BadRequestException('请先显式启用自动化')
      await runFactory(row.config as unknown as FactoryConfig, state, this.adapters(req.user.id, token))
      return state
    })
  }
  @Post('articles/:id/review') @RequirePermission('tasks.update')
  async review(@Req() req: Request, @Param('id') id: string, @Body() input: unknown) {
    const b = objectBody(input, ['approve'])
    if (typeof b.approve !== 'boolean') throw new BadRequestException('approve 必须为布尔值')
    return this.exclusive(req.user.id, async token => {
      const row = await this.row(req.user.id)
      const state = row.state as unknown as FactoryState
      const article = state.articles.find(a => a.id === id)
      if (!article || article.status !== 'AWAITING_REVIEW') throw new BadRequestException('文章不存在或已审核')
      article.status = b.approve ? 'APPROVED' : 'REJECTED'
      article.reviewedAt = new Date().toISOString()
      const adapters = this.adapters(req.user.id, token)
      await adapters.save(state)
      await this.db.auditLog.create({ data: { userId: req.user.id, action: 'automation.article.review', targetId: id, metadata: json(b) } })
      await dispatch(article, state, adapters)
      return article
    })
  }
  @Post('recover') @RequirePermission('tasks.update')
  async recover(@Req() req: Request) {
    return this.db.$transaction(async tx => {
      const row = await tx.factoryAutomation.findUnique({ where: { userId: req.user.id } })
      if (!row?.busy || !row.lockStartedAt || Date.now() - row.lockStartedAt.getTime() < 3600000)
        throw new ConflictException('仅允许恢复超过一小时无状态进展的中断锁；进行中的轮次不能解锁')
      const state = row.state as unknown as FactoryState
      for (const run of state.runs) if (run.status === 'RUNNING') {
        run.status = 'BLOCKED'; run.message = '执行中断，已释放工作台；未自动重发任何文章'
      }
      for (const article of state.articles) for (const delivery of article.deliveries)
        if (delivery.status === 'SENDING') delivery.status = 'UNKNOWN'
      const result = await tx.factoryAutomation.updateMany({
        where: { userId: req.user.id, busy: true, lockToken: row.lockToken, lockStartedAt: row.lockStartedAt },
        data: { busy: false, lockToken: null, lockStartedAt: null, state: json(state) },
      })
      if (!result.count) throw new ConflictException('运行状态已变化，请刷新')
      await tx.auditLog.create({ data: { userId: req.user.id, action: 'automation.recover', metadata: { republished: false } } })
      return { recovered: true, republished: false }
    })
  }
}
