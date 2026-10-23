# AI Content Factory 部署手册

本文档针对当前仓库 `dev` 分支的代码和配置。命令默认在项目根目录执行：

```text
https://github.com/douyi-FE/acg-sys.git
```

如果实际代码来自其他镜像或提交，请把仓库地址、分支和提交替换为实际值，并在部署记录中保存完整 commit。

## 1. 当前架构和边界

项目是一个 pnpm monorepo：

- 前端是 Vue 3、TypeScript、Vite、Pinia 和 Vue Router。
- 后端位于 `apps/server`，使用 NestJS 11。
- 数据库是 MySQL，Prisma provider 为 `mysql`，Prisma 版本为 6.19.2。
- 开发前端默认监听 `127.0.0.1:8060`，开发后端默认监听 `127.0.0.1:8061`。
- Docker Compose 包含 `mysql`、`backend`、`frontend`、`proxy` 四个服务。生产容器中的 Caddy 默认只将宿主机 `127.0.0.1:${PROD_PORT}` 映射到容器的 HTTP 80 端口。
- AI 服务由后端访问，支持 ComfyUI、Ollama 和 OpenAI-compatible HTTP API。
- 生成资产写入 `STORAGE_PATH/assets`；Compose 使用 `asset-data` 卷持久化 `/app/storage`。
- 队列是 NestJS 进程内队列，当前没有 Redis。多实例部署前需要重新设计共享队列、幂等和锁。

浏览器只访问同源 `/api`。不要把 MySQL、NestJS 后端、ComfyUI 或 Ollama 管理端口直接暴露到公网。

仓库没有提供 ComfyUI 本体、模型权重、自定义节点、GPU 镜像或可保证直接运行的完整工作流。因此“应用部署成功”和“真实图片/视频生成成功”必须分别验收。

## 2. 新机器准备

### 2.1 版本要求

| 软件                          | 当前要求                        | 用途                |
| ----------------------------- | ------------------------------- | ------------------- |
| Git                           | 2.x                             | 获取代码            |
| Node.js                       | `^20.19.0` 或 `>=22.12.0`       | 前端、NestJS 和脚本 |
| pnpm                          | 10.x，仓库声明 `10.15.0`        | 安装依赖            |
| MySQL                         | 8.x；Compose 使用 8.4           | 真实模式数据库      |
| Docker Engine + Compose v2    | 生产 Compose 可选               | 容器化部署          |
| Python                        | 只在安装 ComfyUI 时需要         | ComfyUI 推理环境    |
| NVIDIA 驱动/CUDA 或其他加速栈 | 只在对应 ComfyUI 硬件需要时安装 | GPU 推理            |

Node/Nest 应用本身不需要 Python、CUDA、FFmpeg 或 Redis。

### 2.2 Linux（Debian/Ubuntu）

先安装基础工具：

```bash
sudo apt update
sudo apt install -y git ca-certificates curl build-essential
git --version
```

全新机器没有 `nvm` 时，先从 nvm 官方仓库查看并执行当前安装说明：

```text
https://github.com/nvm-sh/nvm
```

安装完成后重新打开 shell，再执行：

```bash
nvm install 20.19.0
nvm alias default 20.19.0
nvm use 20.19.0
corepack enable
corepack prepare pnpm@10.15.0 --activate
node -v
pnpm --version
```

如果使用系统 Node.js，必须确认版本满足仓库 `engines.node`，不能只依赖“已安装 Node.js”这一事实。

安装宿主机 MySQL 的一种方式：

```bash
sudo apt install -y mysql-server
sudo systemctl enable --now mysql
mysql --version
sudo systemctl status mysql --no-pager
```

生产环境也可以只使用 Compose 自带的 MySQL，不需要再安装宿主机 MySQL。

### 2.3 macOS

安装 Xcode Command Line Tools：

```bash
xcode-select --install
```

如果还没有 Homebrew，请按官方说明安装：

```text
https://brew.sh/
```

然后安装 Git、Node.js 所需工具和可选的宿主机 MySQL：

```bash
brew install git mysql
brew services start mysql
git --version
mysql --version
```

Node.js 仍建议使用 nvm。全新机器先按 [nvm 官方仓库](https://github.com/nvm-sh/nvm) 的安装说明安装 nvm，再执行：

```bash
nvm install 20.19.0
nvm alias default 20.19.0
nvm use 20.19.0
corepack enable
corepack prepare pnpm@10.15.0 --activate
node -v
pnpm --version
```

macOS 上的 ComfyUI GPU 能力取决于本机硬件和 ComfyUI 官方支持；不要因为系统是 macOS 就假设存在 CUDA。

### 2.4 Windows

安装 Git for Windows，并使用 PowerShell 或 Git Bash 验证：

```powershell
git --version
```

Node.js 可以使用 nvm-windows。全新机器先按其官方仓库说明安装：

```text
https://github.com/coreybutler/nvm-windows
```

然后在 PowerShell 执行：

```powershell
nvm install 20.19.0
nvm use 20.19.0
corepack enable
corepack prepare pnpm@10.15.0 --activate
node -v
pnpm --version
```

真实部署建议使用 WSL2 或 Docker Desktop。使用原生 Windows MySQL 时，确保 `mysql` 和 `mysqladmin` 在 PATH 中；使用 Compose 时只需安装 Docker Desktop。

### 2.5 Docker

安装 Docker Engine 和 Compose v2 后验证：

```bash
docker --version
docker compose version
```

Compose 文件中的 MySQL 和应用服务不需要对宿主机发布数据库端口。默认只有 `127.0.0.1:${PROD_PORT}` 被映射出来。

## 3. 获取代码和安装依赖

```bash
git clone https://github.com/douyi-FE/acg-sys.git
cd acg-sys
git checkout dev
git branch --show-current
git rev-parse HEAD
git status --short
```

部署固定版本时，使用经过审核的 tag 或 commit：

```bash
git fetch --tags
git checkout <TAG_OR_COMMIT>
```

安装依赖并生成 Prisma Client：

```bash
pnpm install --frozen-lockfile
pnpm exec prisma generate
```

提交前或部署前可做静态检查：

```bash
pnpm typecheck
pnpm server:typecheck
pnpm lint
pnpm build
pnpm server:build
pnpm exec prisma validate
```

## 4. 环境变量

复制模板：

```bash
cp .env.example .env
```

PowerShell：

```powershell
Copy-Item .env.example .env
```

不要提交 `.env`，也不要把真实密码、API Key 或数据库 URL 放进 `VITE_*` 变量。生成随机密钥：

```bash
openssl rand -hex 32
```

### 4.1 实际使用的变量

| 变量                                           | 何时需要                    | 说明                                            |
| ---------------------------------------------- | --------------------------- | ----------------------------------------------- |
| `NODE_ENV`                                     | 生产                        | 设为 `production`                               |
| `DATABASE_URL`                                 | 真实后端                    | Prisma MySQL 连接串                             |
| `JWT_ACCESS_SECRET`                            | 真实后端                    | 至少 32 个字符；建议使用随机值                  |
| `AI_SECRET_KEY`                                | 配置 AI 服务密钥时          | 必须是 64 个十六进制字符，即 32 字节            |
| `INITIAL_ADMIN_USERNAME`                       | 首次 seed                   | 初始管理员用户名                                |
| `INITIAL_ADMIN_PASSWORD`                       | 首次 seed                   | 12–128 个字符；只在本机或受控环境提供           |
| `ALLOWED_ORIGINS`                              | 生产                        | 精确列出允许的浏览器 origin，逗号分隔           |
| `CORS_ORIGIN`                                  | 未设置 `ALLOWED_ORIGINS` 时 | 作为允许来源的后备值                            |
| `COOKIE_SECURE`                                | HTTPS 生产                  | 设为 `true`；本地 HTTP 可设为 `false`           |
| `HOST`、`PORT`                                 | 后端监听                    | Compose 会覆盖为 `0.0.0.0` 和 Compose 的 `PORT` |
| `PROD_PORT`                                    | Compose                     | 宿主机本地入口端口，默认 8060                   |
| `STORAGE_PATH`                                 | 资产持久化                  | Compose 中固定为 `/app/storage`                 |
| `ALLOWED_AI_HOSTS`                             | 调用 AI 服务                | 逗号分隔的精确 `URL.host`，不能使用 `*`         |
| `COMFYUI_DEFAULT_HOST`、`COMFYUI_DEFAULT_PORT` | 页面默认提示                | 不会自动安装或启动 ComfyUI                      |
| `LLM_DEFAULT_HOST`、`LLM_DEFAULT_PORT`         | 页面默认提示                | 不会自动安装或启动 Ollama                       |

当前代码只将 `JWT_ACCESS_SECRET` 用于 JWT access token。refresh 凭证不是 JWT，也不读取 `JWT_REFRESH_SECRET`：登录时生成随机 opaque token，数据库只保存其 SHA-256 hash，浏览器通过 `httpOnly` 的 `acg_refresh` cookie 持有原值。密码使用 Node.js `crypto.scryptSync` 加盐哈希保存。

`TRUST_PROXY` 当前没有被后端读取，不要把它当作有效配置项。反向代理应正确传递 `X-Forwarded-For` 和 `X-Forwarded-Proto`，但当前应用没有通过 `TRUST_PROXY` 开关启用 Express 代理信任。

示例：

```dotenv
NODE_ENV=production
JWT_ACCESS_SECRET=REPLACE_WITH_RANDOM_VALUE
AI_SECRET_KEY=64_HEX_CHARACTERS
INITIAL_ADMIN_USERNAME=admin
INITIAL_ADMIN_PASSWORD=REPLACE_WITH_12_TO_128_CHAR_PASSWORD
ALLOWED_ORIGINS=https://app.example.com
CORS_ORIGIN=https://app.example.com
COOKIE_SECURE=true
PROD_PORT=8060
```

`ALLOWED_AI_HOSTS` 比较的是 JavaScript `URL.host`。标准 HTTPS 端口会从 `url.host` 中省略，因此 `https://llm.example.com` 应允许 `llm.example.com`，不是 `llm.example.com:443`。非标准端口保留端口号。IPv6 必须使用 URL 形式，例如 `[::1]:8188`，不能写成 `::1:8188`。

## 5. MySQL 初始化和迁移

这是当前仓库最需要区分的部署步骤。

### 5.1 当前迁移事实

当前 checkout 中没有 `prisma/migrations/` 目录，也没有被 `.gitignore` 忽略。`package.json` 中的 `server:db:migrate` 实际执行 `prisma migrate deploy`，但当前仓库没有可供它部署的迁移历史。

因此，不能把 `pnpm server:db:migrate` 当作当前代码在全新数据库上的初始化命令，也不能声称仓库已经包含完整 baseline。`prisma migrate deploy` 不会凭 `schema.prisma` 自动生成 baseline。

### 5.2 全新空数据库：使用 db push

仅当目标数据库是新建且为空，或你已确认其中没有需要保留的数据时，执行 `db push` 初始化结构：

```bash
pnpm server:db:init
```

该脚本会依次生成 Prisma Client、执行 `prisma db push`、运行管理员和默认数据 seed。它要求 `DATABASE_URL`、`INITIAL_ADMIN_USERNAME` 和合法的 `INITIAL_ADMIN_PASSWORD`。

初始化管理员也可以单独执行：

```bash
pnpm server:seed-admin
```

不要在已有生产数据库上直接运行 `server:db:init`。`db push` 是 schema 同步操作，当前没有迁移历史提供生产升级审计。

### 5.3 既有数据库：先备份、比较、停下确认

既有数据库先做备份和只读检查：

```bash
mysqldump --single-transaction --routines --triggers \
  -h <DB_HOST> -P <DB_PORT> -u <DB_USER> -p <DB_NAME> \
  > backup-$(date +%Y%m%d-%H%M%S).sql

pnpm exec prisma validate
pnpm exec prisma db pull --print > /tmp/acg-schema-from-db.prisma
```

比较数据库实际结构与 `prisma/schema.prisma`。在没有审核差异、备份和回滚方案前，不要执行 `db push`、`migrate reset`、`db push --force-reset` 或手工删除表。

如果需要为现有系统建立迁移基线，建议在独立的空 MySQL 数据库中生成并审核 baseline：

```bash
pnpm exec prisma migrate dev --name baseline --schema prisma/schema.prisma
```

审核生成的 SQL、在干净数据库中重放并验证后，将 `prisma/migrations/` 提交到版本库。对于已经与 baseline 完全一致的既有数据库，只有在人工比较、备份并明确记录结果后，才可以由数据库负责人执行针对该 baseline 的 `prisma migrate resolve --applied <MIGRATION_NAME>`。本指南不自动执行或建议无条件 `migrate resolve`。如果结构不一致，应先制作实际的增量迁移或制定人工变更方案。

完成基线后，后续版本才可以在确认迁移目录完整的前提下使用：

```bash
pnpm server:db:migrate
```

每次升级先备份、审核新增 migration SQL，再执行 `migrate deploy`。不要把“命令退出成功”当作数据兼容性证明。

## 6. Docker Compose 部署

### 6.1 配置和启动

`.env` 至少配置：

```dotenv
MYSQL_DATABASE=content_factory
MYSQL_USER=factory
MYSQL_PASSWORD=REPLACE_WITH_STRONG_PASSWORD
MYSQL_ROOT_PASSWORD=REPLACE_WITH_DIFFERENT_STRONG_PASSWORD
JWT_ACCESS_SECRET=REPLACE_WITH_RANDOM_VALUE
AI_SECRET_KEY=64_HEX_CHARACTERS
INITIAL_ADMIN_USERNAME=admin
INITIAL_ADMIN_PASSWORD=REPLACE_WITH_12_TO_128_CHAR_PASSWORD
ALLOWED_ORIGINS=http://127.0.0.1:8060
CORS_ORIGIN=http://127.0.0.1:8060
COOKIE_SECURE=false
PROD_PORT=8060
```

Compose 会覆盖容器内的 `DATABASE_URL`，使用容器服务名 `mysql`，不能把宿主机的 `127.0.0.1` 连接串当作 Compose 后端连接串。

构建和启动：

```bash
docker compose config --quiet
docker compose up -d --build
docker compose ps
docker compose logs --tail=100 backend
```

`docker compose config --quiet` 只验证 Compose 配置，不输出 `.env` 内容。`docker compose ps` 和有限日志可用于检查服务状态，避免把完整环境变量或敏感日志复制到工单。

### 6.2 Compose 中的全新数据库初始化

容器镜像在构建时以 root 安装依赖并生成 Prisma Client，运行时切换为 `USER node`。不要在运行中的容器里用会再次触发 `prisma generate` 的初始化脚本；root 拥有的 `node_modules` 可能导致 `node` 用户无法写入生成目录。

对全新的空 Compose MySQL，使用跳过生成的结构同步命令：

```bash
docker compose exec backend \
  pnpm exec prisma db push --schema prisma/schema.prisma --skip-generate
docker compose exec backend pnpm run server:seed-admin
```

如果 `backend` 尚未就绪，先等待：

```bash
docker compose ps
docker compose logs --tail=100 backend
```

上面的 `db push` 只适用于空数据库。Compose 不会自动替你执行 schema 初始化或管理员 seed。

### 6.3 Compose 中的既有数据库

先备份宿主机可访问的 MySQL 或使用受控的数据库备份流程。当前 checkout 没有迁移目录，因此不要直接执行：

```bash
docker compose exec backend pnpm run server:db:migrate
```

只有在仓库已提交完整、审核过的 `prisma/migrations/`，并且数据库迁移状态符合该历史时，才使用 `migrate deploy`。不要自动运行 `migrate resolve`。

### 6.4 停止和数据卷

```bash
docker compose stop
docker compose down
```

`down` 会保留命名卷。不要使用 `docker compose down -v`，除非已经确认要删除 MySQL 数据和资产数据。

## 7. ComfyUI

### 7.1 官方来源和安装原则

当前官方代码仓库是：

```text
https://github.com/Comfy-Org/ComfyUI
```

官方组织页：

```text
https://github.com/Comfy-Org
```

请以仓库当前 README 和发行说明为准，按操作系统、显卡、Python 和自定义节点安装。不要从本项目复制未经验证的模型下载地址。

ComfyUI 官方安装说明可能随版本变化。创建独立 Python 虚拟环境：

Linux/macOS：

```bash
python3 --version
python3 -m venv .venv
source .venv/bin/activate
python --version
```

Windows PowerShell：

```powershell
py --version
py -m venv .venv
.\.venv\Scripts\Activate.ps1
python --version
```

Python 版本应以当前 ComfyUI 官方说明为准，不能由本项目的 Node 版本推导。使用官方仓库的 `requirements.txt` 和安装命令，不要把 ComfyUI 依赖装进系统 Python。

PyTorch 安装使用官方选择器：

```text
https://pytorch.org/get-started/locally
```

先确认驱动，再在选择器中选择实际 OS、Python 包管理方式和 CPU/CUDA/ROCm。不要在本项目文档中强行指定 CUDA 或 PyTorch wheel 版本。NVIDIA 主机可先运行：

```bash
nvidia-smi
```

### 7.2 网络可达性

Compose 已为后端提供 `host.docker.internal:host-gateway` 映射，但宿主机上的 ComfyUI 如果只监听 `127.0.0.1`，容器通常无法通过该地址访问。可选方案：

1. 将 ComfyUI 与后端放在同一个 Docker 网络，并使用服务名访问。
2. 在宿主机受信任的私有接口上监听 ComfyUI，例如 `192.168.x.x`，只允许 Docker 主机或后端容器网段通过防火墙访问。
3. 使用明确的内网/VPN 地址，并在防火墙中拒绝公网来源。

不要为了让容器可达而把 ComfyUI 管理 API 暴露到公网。启动参数以当前官方版本为准，常见形式如下：

```bash
python main.py --listen <TRUSTED_PRIVATE_IP> --port 8188
```

验证：

```bash
curl -fsS http://<COMFY_HOST>:8188/system_stats
curl -fsS http://<COMFY_HOST>:8188/object_info > /tmp/comfy-object-info.json
```

### 7.3 项目配置

将 URL 的精确 host 加入白名单，例如：

```dotenv
ALLOWED_AI_HOSTS=host.docker.internal:8188,192.168.1.20:8188
```

在管理页面创建 ComfyUI 实例，填写完整 base URL。项目调用 `/prompt`、`/history/:promptId`、`/view`、`/system_stats` 和 `/object_info`。工作流必须是 API 格式 JSON，并且需要匹配实际节点、模型、自定义节点和 mapping；仓库中的占位 workflow 不代表可直接执行。

## 8. Ollama 和 OpenAI-compatible 服务

### 8.1 Ollama 官方安装

官方主页和下载页：

```text
https://ollama.com/
https://ollama.com/download
```

Linux 按官方安装页的当前命令安装；常见入口是：

```bash
curl -fsSL https://ollama.com/install.sh | sh
ollama --version
```

macOS 和 Windows 使用官方下载页的安装包或官方说明，不要使用来源不明的脚本。Windows 下载页：

```text
https://ollama.com/download/windows
```

服务启动后验证：

```bash
curl -fsS http://127.0.0.1:11434/api/tags
```

选择实际可用的模型后再执行：

```bash
ollama pull <MODEL_NAME>
curl http://127.0.0.1:11434/api/chat \
  -H 'Content-Type: application/json' \
  -d '{"model":"<MODEL_NAME>","messages":[{"role":"user","content":"只回复 OK"}],"stream":false}'
```

模型名称、大小、量化方式和硬件要求由 Ollama 模型及本机资源决定，`<MODEL_NAME>` 只是占位符。

如果 Ollama 在宿主机而后端在 Compose 容器中，容器内的 `127.0.0.1` 指向容器自己。使用 `host.docker.internal:11434` 或受信任私有接口，并将精确 host 加入 `ALLOWED_AI_HOSTS`；不要把 Ollama API 公网开放。

### 8.2 OpenAI-compatible 服务

配置实际服务的 base URL 和 API Key。后端会请求 base URL 下的 `/models` 和 `/chat/completions`，并将密钥加密保存。不要把 API Key 放进前端构建变量、浏览器 localStorage 或 URL。

标准 HTTPS URL 的 allowlist 示例：

```dotenv
ALLOWED_AI_HOSTS=api.example.com
```

这是因为代码比较 `URL.host`，而 `https://api.example.com` 的 `URL.host` 为 `api.example.com`，默认端口 443 不会显示。非标准端口才写 `api.example.com:8443`。

## 9. 开发和生产启动

### 9.1 Mock 开发

不需要数据库、NestJS、ComfyUI 或 Ollama：

```bash
pnpm dev
```

默认访问 `http://127.0.0.1:8060/`。这是明确标注的 Demo/Mock 模式，不代表真实 AI、数据库或管理员登录可用。

### 9.2 真实开发

先配置可用的 MySQL 和环境变量，再执行：

```bash
npm run dev:real
```

该命令启动 Vite 前端和 NestJS 后端。访问：

```text
http://127.0.0.1:8060/
```

`npm run dev:backend` 只启动后端，不提供前端页面。数据库、ComfyUI 和 Ollama 不会被开发启动器自动安装或启动。

### 9.3 非 Docker 生产

```bash
pnpm install --frozen-lockfile
pnpm exec prisma generate
pnpm server:build
pnpm build
```

数据库初始化或升级必须按第 5 节选择空数据库路径或既有数据库路径。后端可监听本机回环地址：

```bash
NODE_ENV=production HOST=127.0.0.1 PORT=8061 \
  node --env-file-if-exists=.env apps/server/dist/main.js
```

由 Nginx、Caddy 或其他反向代理提供 `dist/`，并将 `/api/` 转发到后端。生产构建强制真实模式，不启用 Mock 权限绕过。

## 10. HTTPS 和公网入口

当前 `docker-compose.yml` 中的 `proxy` 使用仓库内 `deploy/Caddyfile`：

```text
:80 {
  reverse_proxy frontend:80
}
```

它只在容器内提供 HTTP 80，并映射到宿主机 `127.0.0.1:${PROD_PORT}:80`。只把 Caddyfile 中的 `:80` 改成域名，不能自动完成公网 HTTPS：Compose 当前没有发布宿主机 80/443，也没有证书数据卷。

推荐让宿主机上的 Caddy 终止 TLS，再反代到本机 Compose 入口。宿主机 Caddyfile 示例：

```caddyfile
app.example.com {
    reverse_proxy 127.0.0.1:8060
}
```

然后：

1. 将 DNS 的 A/AAAA 记录指向宿主机。
2. 在防火墙只开放宿主机 80/443；保持 Compose 的 8060 只监听 `127.0.0.1`。
3. 让宿主机 Caddy 管理证书，并按其官方文档准备持久化目录。
4. 将 `.env` 改为：

```dotenv
ALLOWED_ORIGINS=https://app.example.com
CORS_ORIGIN=https://app.example.com
COOKIE_SECURE=true
```

5. 重新创建 backend，使环境变量生效：

```bash
docker compose up -d --build --force-recreate backend
```

外部 HTTPS 入口必须与 `ALLOWED_ORIGINS` 完全一致，包含协议和端口（如有非默认端口），不包含路径。不要把 `COOKIE_SECURE=true` 用在没有 HTTPS 的 HTTP 入口上，否则浏览器不会发送 refresh cookie。

## 11. 验证

### 11.1 服务检查

```bash
npm run check:services
```

该脚本只做 TCP 可达性检查，不能证明数据库认证成功、AI 服务鉴权成功、ComfyUI 工作流可用或模型能生成。

后端存活和数据库检查：

```bash
curl -i http://127.0.0.1:8061/api/health/live
curl -i http://127.0.0.1:8061/api/health
```

Compose 入口：

```bash
curl -i http://127.0.0.1:8060/api/health/live
curl -i http://127.0.0.1:8060/api/health
```

`/api/health/live` 返回 200 只表示进程存活；`/api/health` 返回 200 才表示数据库就绪。数据库不可用时预期为 503。

### 11.2 自动检查

```bash
pnpm typecheck
pnpm server:typecheck
pnpm server:test:typecheck
pnpm lint
pnpm build
pnpm server:build
pnpm exec prisma validate
pnpm test
```

浏览器测试需要先安装 Chromium：

```bash
pnpm exec playwright install chromium
pnpm test:e2e
```

这些测试不替代真实 MySQL、ComfyUI、Ollama、GPU 或生产 HTTPS 联调。

### 11.3 最小人工验收

1. 确认 `/api/health/live` 和 `/api/health` 状态符合预期。
2. 使用 seed 创建的管理员登录。
3. 确认首次登录要求修改密码；密码以 scrypt hash 保存。
4. 创建一个内容系列和一个任务，确认任务属于当前用户。
5. 配置 AI 服务并执行连接测试。
6. 使用低成本模型创建一次文本任务，检查 Execution 状态和 Asset 归档。
7. 如果配置 ComfyUI，使用已经验证过的 API workflow 执行一次小任务。
8. 检查资产预览和下载，并确认未授权用户不能读取。

只有完成真实 ComfyUI workflow 提交、轮询、归档、预览和下载，才可以声明真实图像/视频生成链路可用。

## 12. 备份、升级和停止

至少备份：

- MySQL 数据库。
- `STORAGE_PATH` 或 Compose 的 `asset-data` 卷。
- 受控保存的 `.env`。
- 实际使用的 workflow JSON、mapping、自定义节点和模型清单。

MySQL 备份示例：

```bash
mysqldump --single-transaction --routines --triggers \
  -h <DB_HOST> -P <DB_PORT> -u <DB_USER> -p <DB_NAME> \
  > backup-$(date +%Y%m%d-%H%M%S).sql
```

升级前：

```bash
git fetch origin
git status
git checkout <REVIEWED_BRANCH_OR_TAG>
git pull --ff-only
pnpm install --frozen-lockfile
pnpm exec prisma validate
```

只有在目标版本包含完整且审核过的 `prisma/migrations/` 时，才运行：

```bash
pnpm server:db:migrate
```

生产升级不使用 `migrate reset`、`db push --force-reset` 或未经审查的 `migrate resolve`。

## 13. 故障排查

### 后端启动但 `/api/health` 返回 503

确认 `DATABASE_URL` 的主机、端口、数据库和凭据：

```bash
node --env-file-if-exists=.env -e "console.log(new URL(process.env.DATABASE_URL).host)"
mysqladmin -h <DB_HOST> -P <DB_PORT> ping
pnpm exec prisma validate
```

### `HOST_NOT_ALLOWED`

确认 AI 服务 URL 的 `URL.host` 精确存在于 `ALLOWED_AI_HOSTS`。不能放路径、用户名、密码、query、hash 或通配符。容器中的 `127.0.0.1` 不是宿主机地址。

### ComfyUI TCP 可达但任务无法提交

依次检查服务类型、workflow 所属实例、workflow 是否 ACTIVE、是否存在 API JSON 和 mapping，以及节点、模型和自定义节点是否安装。TCP 成功不等于工作流可执行。

### 资产无法读取

确认资产卷仍存在、容器用户可以读取 `/app/storage/assets`，并通过同源授权接口访问。不要把 storage 目录直接挂到公网静态目录。

## 14. 本次准确性审查的验证证据

以下表格记录本次审查使用的仓库事实和会话中已提供的基线证据。它不代表真实生产环境已经部署。

| 项目          | 结果       | 证据或限制                                                                             |
| ------------- | ---------- | -------------------------------------------------------------------------------------- |
| 迁移 baseline | 未找到     | 当前 checkout 没有 `prisma/migrations/`，且 `.gitignore` 未忽略它                      |
| Compose 服务  | 已静态核对 | `docker-compose.yml` 定义 mysql/backend/frontend/proxy；proxy 默认只绑定回环地址       |
| 容器用户      | 已静态核对 | `deploy/Dockerfile.server` 构建阶段生成 Prisma Client，运行阶段 `USER node`            |
| refresh 认证  | 已静态核对 | `auth.controller.ts` 生成随机 cookie，数据库保存 SHA-256 hash；JWT 只用于 access token |
| 密码存储      | 已静态核对 | `common/security.ts` 使用 `scryptSync` 和随机 salt                                     |
| `TRUST_PROXY` | 已静态核对 | 后端源码没有读取该变量                                                                 |
| AI allowlist  | 已静态核对 | 比较 `URL.host`；默认 HTTPS 443 不出现在 host 中；IPv6 使用括号形式                    |
| 自动化基线    | 已提供记录 | 测试结果为 1 failed、221 passed、6 skipped；本次没有复制完整日志                       |
| TCP 检查      | 已提供记录 | 使用现有 `check:services` 脚本的基线检查记录；它只证明 TCP 可达                        |
| 真实部署      | 未验证     | 本次未启动真实 MySQL、ComfyUI、Ollama、GPU 或公网 HTTPS                                |

本次审查没有执行数据库写入、迁移、Compose 启停、GPU 推理或真实 AI 请求。工作区中原有的未提交代码修改被保留。
