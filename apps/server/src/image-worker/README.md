# LocModel 图片 Worker 核心 — 阶段 6.3.1

只提供独立进程的技术执行核心、有限输入列表和离线测试。未注册为 Nest provider，
不导入 AppModule、DatabaseService、FileStore、Orchestrator 或 Asset importer；
不创建或修改业务 Task。未部署 LaunchAgent，未验证真实模型运行。

## 来源与模块

技术来源是已存在的 `/tmp/sd-launchd-768x1024-series3/series-worker.cjs`、
`series-core.cjs`、`series-storage.cjs`，不是运行时依赖。保留单 owned child、
健康/监听归属检查、串行单次 POST、持久提交护栏、UNKNOWN 阻断和 SIGTERM 清理。
不复制固定模型路径、1234 端口、三任务限制、实验资源门禁或旧 PNG 解码器。
实验文件及其 `passed=false` 历史验证结果保持原状。

- `contracts.ts`：技术结果、资源摘要和清理回执，不是业务状态。
- `config.ts`：严格字段/路径形态/数值白名单；独立只读 runtime path preflight。
- `engine.ts`：单次 spawn、监听 PID/checkpoint 核验、提前退出事件、单次 owned-child SIGTERM。
- `resources.ts`：macOS 资源采样、PID 匹配、新鲜度/异常/阈值安全门禁。
- `validator.ts`：HTTP 图片结果和落盘文件校验，直接复用 `../assets/png.ts`。
- `storage.ts`：私有技术证据和一次性 operation 声明，不是新业务数据库。
- `executor.ts`：并发恒为 1，单次 HTTP、提交/响应/图片回执。
- `lifecycle.ts`：有限队列、资源门禁、取消、清理与最终报告。
- `cli.ts`：显式独立 Node 入口，import 无启动副作用。

## 生命周期

配置语法校验 → 私有证据目录/run 声明 → runtime path preflight →
启动前资源采样 → 单次启动引擎 → 健康/归属/checkpoint →
当前 engine PID 资源采样 → 再次核验归属 → 一个 POST →
响应及 PNG 回读 → 下一个请求或停止 → 停止资源采样 →
一次 SIGTERM → 等待真实 close 和端口空 → 最终报告。

独立进程不依赖 Nest/Vue/请求生命周期，stdin 不参与执行。
从交互终端直接启动仍可能受到终端会话的影响；真正脱离终端需要后续 supervisor/
LaunchAgent 托管。本阶段不宣称已部署、支持无限队列或长期常驻。

清理超时返回 `complete:false` 和 `ENGINE_CLEANUP_TIMEOUT`；不 SIGKILL、不 pkill、
不按端口 PID 杀进程、不自动重启。CLI 输出不完整报告后，若 owned child 尚未真实
close，保留信号/异常 handlers 并等待它关闭，不强制退出、不重复发送 SIGTERM。
此时进程可能继续存活，需人工检查；不能把“报告已输出”当作“进程已退出”。
端口出现外部 listener 只报告未释放，绝不因此获得终止它的权限。
无法捕捉 SIGKILL、系统崩溃或断电；已落盘的可能发送标记阻止后续盲目重发。

## 配置和构建

当前 Node 20.19.4；根包 ESM、server 包 CommonJS。现有 `pnpm server:build`
自动编译此目录与纯 PNG 模块，无需改 tsconfig 或 Nest 入口：

```sh
# 只校验配置语法，不读取模型、不创建证据、不启动引擎：
node apps/server/dist/image-worker/cli.js --config /absolute/config.json --validate-only
```

去掉 `--validate-only` 会实际启动配置指定引擎；**本阶段没有执行该真实运行命令**。
完整配置必须显式提供所有字段，没有任意 argv 或自动环境变量配置回退：

```json
{
  "schema": "locmodel-image-worker/v1",
  "evidenceRoot": "/absolute/private/worker-evidence",
  "engine": {
    "executable": "/absolute/LocModel-engine/sd-server",
    "modelDirectories": ["/absolute/models"],
    "diffusionModel": "/absolute/models/diffusion.gguf",
    "encoder": "/absolute/models/encoder.gguf",
    "vae": "/absolute/models/vae.safetensors",
    "checkpoint": "configured-checkpoint",
    "host": "127.0.0.1",
    "port": 12400,
    "encoderBackend": "cpu",
    "vaeTiling": true
  },
  "parameters": {
    "width": 768, "height": 1024, "steps": 8, "cfg_scale": 1,
    "seed": 123456, "batch_size": 1,
    "sampler_name": "euler", "scheduler": "normal"
  },
  "timing": {
    "healthTimeoutMs": 3000, "startupTimeoutMs": 1800000,
    "healthPollMs": 1000, "requestTimeoutMs": 3600000,
    "cleanupTimeoutMs": 90000, "portPollMs": 1000
  },
  "resources": {
    "intervalMs": 5000, "sampleTimeoutMs": 3000, "maxGapMs": 15000,
    "maxConsecutiveErrors": 2, "minimumFreeMiB": 256,
    "minimumFreePercent": 20, "maximumSwapMiB": 16384,
    "maximumWorkerRssMiB": 1024, "maximumEngineRssMiB": 8192,
    "stopOnPressure": ["critical"]
  },
  "requests": [
    { "operationId": "caller-owned-operation", "prompt": "caller-provided prompt" }
  ]
}
```

这些数值仅说明配置格式，**不是经实验认证的生产阈值或运行推荐**。
所有超时和资源阈值由配置给定；请求达到配置 deadline 后记 UNKNOWN，不根据 ETA
重发。配置只允许 loopback 非特权端口、参数白名单和 1–100 个不同 operation。
更大队列和 sampler/backend 能力扩展须独立验收。

runtime path preflight 要求引擎可读/可执行、模型可读、普通文件或目录、无 symlink、
同 uid/root 可信所有者及不可组/他人写入的祖先。evidenceRoot 必须为私有绝对规范路径，
不接受共享 `/tmp` 或 symlink 祖先；测试用可信 home 下唯一 `mkdtemp` 临时目录。
同 uid/root 恶意进程、远程文件系统和断电持久性不在当前保证范围。

## 请求事实和 UNKNOWN

1. 以 operationId 的 SHA256 作为目录名，原始 operationId 不参与路径。
2. 原子 mkdir 是全 evidenceRoot 跨 run/进程的永久独占声明。已有声明但无快照，
   损坏或不可读取均阻断，不当作“未执行”。不回收或接管这些声明。
3. 先持久化 NOT_SUBMITTED、请求及 wire 摘要；再持久化
   `MAY_HAVE_BEEN_SENT + UNKNOWN_OUTCOME`，确认后才构造 HTTP 请求。
4. 该标记不证明服务端接受；标记之后、实际发送之前崩溃也保守禁止重发。
5. 完整非 200 响应为 FAILED；断连、deadline、取消、partial、无可靠 PNG 或
   归档未确认为 UNKNOWN。FAILED 也不自动重试。
6. `requestDigest` 绑定 wire 参数，`executionConfigDigest` 绑定引擎路径、模型配置、
   checkpoint、backend、tiling、监听地址及 endpoint。缺失/不一致阻断。
   不声称这些路径摘要是模型文件内容哈希或远端幂等保证。
7. 同 op 返回原记录且不发 POST；返回 SUCCEEDED 前必须重新验证图片。
   缺失/损坏不会修补、重建或改写历史成功证据。
8. 原子快照提交或证据写入无法确认即冻结本 store 后续写入。
   不以旧内存状态覆盖可能已提交的新结果。不可变 revisions、partial 和历史均保留。

没有远端 request ID/query 支持，因此 UNKNOWN 只能等待后续人工/上层对账协议；
本阶段不实现“recover 后重新生成”。停止后剩余已知未发送输入为 NOT_SUBMITTED。
历史成功图片与当前 Worker 的清理成败分别报告，不互相覆盖。

## PNG 和 Asset 关系

统一 PNG 规则：文件最多 16 MiB、每边最多 1024、总像素最多 768×1024；
8bit 非交错 grayscale/RGB/gray-alpha/RGBA，CRC/结构/有界 inflate/filters 0–4。
不支持 PLTE/tRNS/APNG/未知 critical chunks。1024×1024 被拒绝。
模型输出必须与配置尺寸完全一致；导入预算不是模型可生成能力声明。
HTTP JSON 有界为 24 MiB、单图片 canonical base64；支持明确 PNG data URL。

Worker 成功输出的是技术证据目录中的私有 PNG 路径及 SHA256，不是 Asset ID。
未来由后端从可信身份/任务上下文调用：

```ts
await importer.importImage({
  sourcePath: technicalResult.image.path,
  sourceHash: technicalResult.image.sha256,
  operationId: trustedImportOperationId,
  userId: trustedUserId,
  taskId: trustedImageTaskId,
  metadata: { workerRunId: technicalResult.workerRunId }
})
```

本阶段没有这个调用。Worker 不持有 userId、Task、Asset importer 或 FileStore。
正式 Asset 导入继续使用阶段 6.2 的原子归档、幂等注册及恢复协议。
技术成功不自动表示业务任务成功或 Asset 登记完成。

## 资源与结果协议

macOS sampler 使用无 shell 的 vm_stat、memory_pressure、sysctl、ps，
记录自由页 MiB、free%、pressure、swap 和 Worker/engine RSS。自由页不是完整
“可回收可用内存”估计，RSS 不是 Metal footprint/GPU 利用率。
未知平台/压力/命令解析异常不伪装健康。采样不重叠且必须匹配当前 PID，
异常上限、deadline 或新鲜度不足停止工作。事件循环彻底冻结无法由同线程 watchdog
即时发现；正常返回后的新鲜度门禁仍阻止后续提交。
统计仅覆盖启动/执行；清理前停止采样，避免把清理数据混入执行峰值。
不复刻实验中 60–120 秒 swap 稳定观察门禁，不宣称长期资源恢复已验证。

技术结果只区分 SUCCEEDED / FAILED / UNKNOWN_OUTCOME / NOT_SUBMITTED。
报告还包含 run ID、operation ID、engine PID、开始/结束时间、提交事实、
HTTP status、参数/配置摘要、响应路径/hash、PNG path/尺寸/大小/hash、
资源摘要、真实 exit/close/信号结果、端口释放及结构化错误。
stdout 仅机器可读 JSON；错误信息不包含任意引擎输出、路径或 prompt。
engine stdout/stderr 排空但不原样落盘，避免无限日志及敏感信息泄露。

```json
{
  "schema": "locmodel-image-worker-report/v1",
  "workerRunId": "unique-run-id",
  "complete": false,
  "stopReason": { "code": "UNKNOWN_OUTCOME", "message": "Unreconciled request blocks further generation" },
  "results": [{
    "operationId": "caller-owned-operation",
    "outcome": "UNKNOWN_OUTCOME",
    "submission": "MAY_HAVE_BEEN_SENT",
    "httpStatus": null, "image": null
  }],
  "engineExit": {
    "closed": true, "signal": "SIGTERM",
    "signalAttempted": true, "signalSent": true, "portReleased": true
  }
}
```

示例省略其余字段；技术 report.json 为私有、独占写且不覆盖。
报告写入未确认时 stdout 明确 complete=false；磁盘已保留文件不能因回执未知被删除。
证据清理、保留/配额策略、恢复查询、正式托管部署与业务对接留到后续阶段。
