# 测试覆盖清单

## 已执行并通过

| 命令                                   | 结果                   | 覆盖                       |
| -------------------------------------- | ---------------------- | -------------------------- |
| `pnpm typecheck:all`                   | 通过                   | 前端、后端、服务端测试类型 |
| `pnpm lint`                            | 通过                   | 全仓库 ESLint              |
| `pnpm build`                           | 通过                   | Vite 生产构建              |
| `pnpm server:build`                    | 通过                   | NestJS 生产构建            |
| `pnpm exec prisma validate`            | 通过                   | Prisma schema              |
| `pnpm test`                            | 222 通过、6 跳过       | 26 个 Vitest 文件          |
| `pnpm exec prettier --check docs/*.md` | 通过（已检查部署文档） | 文档格式                   |
| `git diff --check`                     | 通过                   | 差异空白                   |

## 已覆盖能力

- 认证、密码哈希、session 边界和权限错误。
- AI Transport URL allowlist、超时、重定向、响应大小和 fake HTTP。
- OpenAI-compatible 流式输出和文本资产归档。
- ComfyUI workflow mapping、客户端协议和资产归档。
- Mock 任务状态机、质量门、审核、系列持久化和数据迁移兼容。
- 文章预览安全 Markdown、资产授权访问。
- 启动器、模式边界和离线数据库响应。

## 未执行或受阻

| 项目                         | 状态        | 原因                                                                         |
| ---------------------------- | ----------- | ---------------------------------------------------------------------------- |
| Playwright 全量 E2E          | 受阻/未完成 | 当前环境缺少 Chromium，可执行 `pnpm exec playwright install chromium` 后重跑 |
| Docker Compose               | 受阻        | 当前机器没有 `docker` 命令                                                   |
| 真实 MySQL migration/seed    | 未执行      | 避免修改用户数据库，当前凭据不可作为安全测试库                               |
| 真实 ComfyUI                 | 未验证      | 没有用户提供的实例、模型和工作流联调环境                                     |
| 真实 Ollama/OpenAI API       | 未验证      | 没有外部服务和密钥                                                           |
| GPU/CUDA/视频生成            | 未验证      | 未执行高显存任务                                                             |
| 多用户任务事件隔离 HTTP 测试 | 待补        | 需要独立测试数据库/可控 Prisma fixture                                       |

Fake HTTP 测试只能证明协议适配代码运行，不能证明真实供应商、模型、GPU 或网络部署可用。
