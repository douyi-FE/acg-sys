# 内部 PNG Asset 导入

`ImageAssetImporter` 由 `AIModule` 提供并导出，没有新增 HTTP 上传接口，
构造时没有文件操作或恢复副作用。它只写 `assetImport` 和 `asset`，
读取可选 Task/Execution 的归属，不改变任务、生成、审核或发布状态。

```ts
const result = await importer.importImage({
  sourcePath, operationId, userId,
  taskId, executionId, sourceHash,
  metadata: { provider: 'locmodel', model: 'z-image-turbo' },
})
// assetId/storagePath/mimeType/sizeBytes/width/height/sha256/revision/existing
```

调用者负责先完成身份认证，并从可信任务上下文传入 userId，而不是信任客户端
提交的 userId。此接口只供内部后端使用；sourcePath 不会登记为最终 Asset 路径。

## 范围

- 最多 16 MiB，宽高各不超过 1024，像素数最多 768×1024。
- 8bit、非交错 grayscale/RGB/gray-alpha/RGBA。
- CRC、结构、zlib 完整消耗、扫描行和 filters 0–4 实际反过滤。
- 不支持调色板、tRNS、APNG、未知 critical chunk。
- 上限是导入与内存预算，不扩大任何图片模型的已验证生成能力。
- 当前面向具有 uid、O_NOFOLLOW 和目录 fsync 的本机 POSIX 环境；
  不宣称 Windows、远程文件系统或断电实测兼容。

## 文件提交

Asset 根目录沿用 `AI_ASSET_ROOT ?? STORAGE_PATH/assets`。
根目录及祖先必须可信；根目录归当前 uid 所有且不可由组/其他用户写入。
允许 root 所有的 sticky 临时祖先目录，不接受不可信共享可写配置。

先以 FileStore 回调事务写 PREPARED，记录随机私有目录和随机临时文件名。
随后独占创建临时文件、短写循环、文件 fsync、回读 PNG/大小/hash 校验，
rename 为私有目录的 image.png，再同步目录及必要祖先。
不覆盖已有最终文件，不删除失败临时文件。最后在同一 FileStore 回调事务
注册 Asset 并将回执置为 REGISTERED。

## 幂等与恢复

operationId 在同一个 FileStore 中唯一使用，用户、Task/Execution、规范化 metadata、
图片文件 hash 必须一致。多个导入器实例共享同 DB/operation 队列。
不同 operationId 的相同内容创建独立 Asset，不跨用户或任务自动合并。
sha256 是字节身份；revision 是当前 Asset 行版本，名称/公开性更新不等于字节损坏。

| 持久状态 | 含义 |
|---|---|
| PREPARED | 身份与预计文件已落盘；文件可能不存在、partial、完整 temp 或已 rename |
| FILE_COMMITTED | 已核对最终文件；Asset 注册可以继续 |
| REGISTERED | Asset 与回执登记事务完成 |
| INTEGRITY_ERROR | 已提交文件或登记身份缺失/不符，停止自动恢复，不覆盖或补造 |

```ts
const receipt = await importer.readReceipt(operationId, userId)
const result = await importer.recover(operationId, userId)
```

`recover` 无需源文件：完整 temp 或最终文件可继续；partial/缺少文件的 PREPARED
返回 INCOMPLETE，原证据保留。使用同一 operationId、原始字节重新 import 可继续，
损坏 temp 被保留并记录到 abandonedTempPaths（最多 32 个）。

REGISTERED 的文件或 Asset 丢失、hash 不符会记录 INTEGRITY_ERROR，
不以原图自动覆盖。root/目录权限问题直接拒绝并保留证据。

FileStore 提交未确认时返回 ImageImportError，带 filestoreOperationId/filestoreCode。
UNKNOWN 表示 FileStore 最终提交未知，不是图片生成失败。
FILESTORE_ERROR 同样可能需要 journal 恢复；不得推断文件未提交。
必须先让现有 FileStore journal 完成恢复，再用同一 operationId 调用 recover。
FileStore 未就绪时不会因内存 REGISTERED 快照而返回成功。
readReceipt 仅用于查看本地快照，最终成功应以 importImage/recover 的确认结果为准。

文件系统 EIO/EACCES 等异常保留原始错误；查询回执判断可恢复阶段。
没有自动扫描、清理、重新生成或模型调用。已注册但响应丢失时，
同 operationId 可命中原 Asset；源文件已移除则使用 recover。

## 测试边界

测试只在唯一临时目录中生成合成 PNG，使用真实 FileStore 和故障注入；
旧读取/下载控制器通过 mock Response 验证，没有启动模型或真实 Provider。
文件保留策略故意不自动清理，后续清理工具须单独授权设计。
信任同 uid/root 运行环境，不承诺抵御同 uid 恶意进程或磁盘离线篡改。
