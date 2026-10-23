# AI 短视频自动化生产系统全面审计报告

审计范围：当前工作区 `dev` 分支及其未提交修改。审计没有重置工作区、清空数据库、执行真实高显存工作流或修改用户 `.env` 凭据。

## 1. 技术栈与范围

- 前端：Vue 3、TypeScript、Vite、Pinia、Vue Router、Ant Design Vue。
- 后端：NestJS 11、Prisma 6.19.2、MySQL。
- AI：后端代理 ComfyUI、Ollama、OpenAI-compatible API。
- 存储：本地文件系统 `STORAGE_PATH/assets`，数据库保存 Asset 元数据。
- 队列：NestJS 进程内队列；没有 Redis 或其他共享队列。
- 测试：Vitest、Playwright、TypeScript、ESLint。

已检查模块：认证与 RBAC、任务/系列、视频工厂、热点工厂、文章库、素材、工作流、模型、ComfyUI、AI 服务、数据库/迁移、资产访问、健康检查、Docker/部署配置、全部前端路由和现有自动化测试。

## 2. 功能状态

2026-10-22 审核反馈闭环补充：Mock 视频/文章审核现在要求填写问题详情与修改建议后才能驳回。真实模式新增 `POST /api/tasks/:id/review`，审核已保存执行产物；仍未提供独立文章草稿库或文章编辑接口。真实通过要求可访问的实际视频/文本资产。反馈使用 `tasks.read/update` 权限与所有权检查，摘要修改写入审计日志。

反馈按内容类型及可选系列保存，原始问题不可覆盖；摘要可编辑、标记已解决或归档。生成时选取当前有效摘要与未解决问题，保存不可变上下文快照和应用计数；真实提交从数据库推导，不信任客户端反馈上下文。当前摘要为确定性逐项摘要，尚未进行跨问题语义聚合；大量历史反馈可能增加模型上下文长度，需要人工归档。

数据库交付：新增 `ReviewFeedback` Prisma 模型及增量 SQL（仅适用于已基线化的现有表结构），未执行数据库变更。本项目原来没有迁移基线；继续现有开发库同步方式可手动执行 `npx prisma db push`，本次未执行，也未使用 reset / accept-data-loss。真实数据库及供应商端到端验证仍需在同步结构后进行。

| 模块                                  | 状态                           | 依据                                                   |
| ------------------------------------- | ------------------------------ | ------------------------------------------------------ |
| Mock 视频流水线、质量门、审核预览     | 已实现                         | 本地 Mock store、orchestrator、任务组件和单元/E2E 测试 |
| Mock 图文和系列分类                   | 已实现                         | `SeriesBrowser`、`SeriesPicker`、Mock 持久化和系列测试 |
| 登录、refresh session、密码哈希、RBAC | 已实现                         | Nest auth、JWT、数据库 session、权限 Guard             |
| 真实任务和 Execution API              | 部分实现                       | Prisma、任务接口、进程内 AI 队列                       |
| ComfyUI 提交/轮询/归档                | 已实现代码链路，真实服务未验证 | `AiService`、fake HTTP 测试；未运行用户的 ComfyUI      |
| Ollama/OpenAI-compatible              | 已实现协议适配，真实服务未验证 | LLM provider 和 fake HTTP 测试                         |
| 真实文章草稿库、热点采集和定时监控    | 未完整实现                     | 真实 workspace 的 `topics/articles` 仍为空投影         |
| 多实例生产队列                        | 不支持                         | 队列只存在单个 NestJS 进程                             |
| Docker 部署                           | 配置存在，当前机器未验证       | 本机没有 Docker 命令                                   |

## 3. 审计发现与修复

### AUDIT-001：LLM 取消操作调用 ComfyUI 接口

- 等级：P1。
- 位置：`src/pages/video/RealCreation.vue`、`apps/server/src/ai/ai.controller.ts`。
- 复现：真实创作选择 LLM，生成后点击取消。
- 原因：页面无条件调用 `/comfyui/executions/:id/cancel`，而 LLM 控制器没有对应取消路由。
- 修复：新增 `/api/llm/executions/:id/cancel`，页面按创作类型选择接口；状态查询按类型使用 `/api/executions/:id` 或 ComfyUI 状态接口。
- 结果：类型、Lint、构建和测试验证通过。

### AUDIT-002：任务事件可能泄露其他执行者的执行记录

- 等级：P1。
- 位置：`apps/server/src/ai/ai.service.ts`。
- 复现：拥有 `tasks.manage` 的用户代表另一用户提交 Execution，任务所有者读取任务事件。
- 原因：任务访问检查允许管理者操作，但 `taskEvents` 原先按 `taskId` 返回全部 Execution。
- 修复：只有 `executions.manage` 才返回任务下全部执行；其他用户只读取 `userId` 属于自己的执行。
- 结果：静态审计确认查询边界已收紧；真实多用户数据库联调未执行。

### AUDIT-003：后端缺少 HOST 时默认监听所有网卡

- 等级：P2。
- 位置：`apps/server/src/main.ts`。
- 原因：源码默认使用 `0.0.0.0`，直接启动时可能绕过预期反向代理暴露服务。
- 修复：默认改为 `127.0.0.1`；Docker Compose 已显式设置 `HOST=0.0.0.0`。
- 结果：构建和类型检查通过。

### AUDIT-004：匿名 public workspace 复用了内部全量投影

- 等级：P1。
- 位置：`apps/server/src/workspace/workspace.controller.ts`。
- 原因：公开接口复用 GUEST 权限调用内部 `get()`，可能返回 Workflow、Pipeline、Provider、Model 等全局配置。
- 修复：公开接口仅查询 `isPublic=true` 的 Task/Asset，其他集合返回空数组；不再返回内部服务拓扑。
- 结果：代码构建通过；需要接口集成测试和真实数据库数据验证。

### AUDIT-005：权限入口与操作权限不完全一致

- 等级：P1/P2。
- 现状：后端写接口已有权限 Guard，但部分 Engine、Workflow、Asset、Settings 页面仍会对只有 read 权限的用户展示写操作。
- 本轮处理：记录为后续整改项，没有大面积修改多个页面权限语义，避免在现有未提交 UI 改动上引入误伤。
- 建议：统一 `canCreate/canUpdate/canDelete/canExecute` 页面权限映射，并为每个页面补充只读角色浏览器测试。

### AUDIT-006：单进程队列不支持安全横向扩展

- 等级：P1（部署边界）。
- 现状：数据库保存 Execution，但调度队列、active worker 和 AbortController 均在进程内。
- 影响：多 NestJS 实例可能重复领取同一 QUEUED Execution 并重复提交 Provider。
- 本轮处理：未擅自引入 Redis、队列中间件或数据库锁迁移。
- 建议：单实例部署；后续引入共享队列、租约/workerId、幂等提交和死信状态。

## 4. 安全结论

未发现有明确证据的 P0 远程未授权漏洞或数据清空问题。已有安全基础包括 JWT/RBAC、refresh token 哈希、AI URL 精确 allowlist、AI secret AES-GCM 加密、资产路径校验、文件大小限制、同源授权读取和生产构建禁用 Mock。

仍需关注：

- AI 服务 URL、模型和 Workflow 属于全局资源，当前不是多租户隔离模型。
- 公开页面只能展示明确标记为 public 的内容。
- Docker/反代必须设置 HTTPS、`COOKIE_SECURE=true` 和精确 `ALLOWED_ORIGINS`。
- 不可将 MySQL、ComfyUI、Ollama 或后端管理端口直接暴露公网。

## 5. UI/UX 审计结论

已检查全部路由页面。系列卡片、任务列表、文章工厂、预览弹窗、表单校验、Mock/Real 提示、空/错误状态已有多轮优化。当前仍有三类一致性问题：

1. `/engine` 与 `/comfyui` 存在职责重叠，需要产品决定是否合并。
2. 多个页面的读权限和写操作按钮展示不一致。
3. 生产主 JS chunk 约 998 kB，存在拆包优化空间。

当前没有浏览器视觉验收证据；Playwright Chromium 需要单独安装，静态检查不能替代真实视觉验收。

## 6. 验证结果

- `pnpm typecheck:all`：通过。
- `pnpm lint`：通过。
- `pnpm build`：通过，存在主 chunk 大于 500 kB 的非阻塞警告。
- `pnpm server:build`：通过。
- `pnpm exec prisma validate`：通过。
- `pnpm test`：26 个文件通过，222 个测试通过，6 个跳过。
- Docker Compose：受阻，本机没有 `docker` 命令。
- MySQL/ComfyUI/Ollama/GPU：未进行真实联调。

详细测试范围见 `docs/test-coverage-checklist.md`，遗留风险见 `docs/remaining-issues.md`。
