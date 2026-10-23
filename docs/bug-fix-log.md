# Bug 修复记录

## BUG-001：LLM 取消请求错误路由

- 等级：P1
- 根因：真实创作页把 ComfyUI 取消接口用于所有 Provider。
- 修改：`src/pages/video/RealCreation.vue`、`apps/server/src/ai/ai.controller.ts`。
- 修复：增加 LLM Execution 取消入口，按类型选择取消和状态读取接口。
- 验证：`pnpm typecheck:all`、`pnpm lint`、`pnpm build`、`pnpm server:build`、`pnpm test`。
- 限制：未连接真实 LLM 服务执行取消联调。

## BUG-002：任务事件查询边界过宽

- 等级：P1
- 根因：任务 owner 检查后按 taskId 返回所有 Execution。
- 修改：`apps/server/src/ai/ai.service.ts`。
- 修复：非 `executions.manage` 用户增加 `userId` 条件。
- 验证：类型检查、构建、现有安全/AI 测试通过。
- 限制：缺少真实多用户数据库集成测试，列入后续任务。

## BUG-003：Nest 默认绑定地址过宽

- 等级：P2
- 根因：缺少 HOST 时使用 `0.0.0.0`。
- 修改：`apps/server/src/main.ts`。
- 修复：源码默认改为 `127.0.0.1`，容器通过显式环境变量绑定全网卡。
- 验证：后端构建和类型检查通过。

## BUG-004：公开 workspace 返回内部能力配置

- 等级：P1
- 根因：匿名 endpoint 复用了内部 workspace projection。
- 修改：`apps/server/src/workspace/workspace.controller.ts`。
- 修复：匿名接口只投影 `isPublic` Task/Asset，其他内部集合不返回。
- 验证：后端构建、类型检查和全量单元/接口测试通过。
- 限制：未在真实数据库中创建 public 数据做 HTTP 验收。

## BUG-005：测试对 class 属性顺序过于脆弱

- 等级：P2（测试质量）
- 根因：测试要求固定 HTML class 字符串顺序，但组件增加了 `display-full` 合法 class。
- 修改：`tests/unit/task-review-preview.test.ts`。
- 修复：使用 class token 正则断言，不改变业务逻辑。
- 验证：测试从 1 项失败恢复为 222 项通过、6 项跳过。
