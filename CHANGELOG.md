# Changelog

## 0.1.0 — 2026-12-22

首个版本。

### 新增

- 4 个 DSH 工具：`seedream_preview`（本地校验 + 费用估算）、`seedream_generate`（同步生图）、`seedream_doctor`（体检）、`seedream_tasks`（任务记录）。
- 火山方舟 Seedream 同步生图：文生图、参考图编辑/多图融合、组图（Seedream 4.0）、透明背景（`background`）、输出格式（`output_format`）、提示词优化。
- 内置 2026-12 官方能力矩阵（5.5 / 5.0 pro / 5.0 flash / 4.0），发请求前拒绝不支持的参数组合与超限尺寸。
- 参考图本地预检：按文件头识别格式（png/jpeg/webp/gif/bmp/tiff/heic），解析宽高并校验每边 >14px、宽高比 1/16–16、总像素 196–3600 万；本地文件与 base64 data URI 都生效。
- payload 预演与费用估算：随尺寸档位与输入图数量变化；超出已知报价档或口径不确定时标 `approximate: true`。
- 同步接口超时 / 网络失败 / 无法解析的响应一律记为 `unknown` 并**不自动重试**；任务记录原子写入 `.seedream/tasks/<taskId>.json`。
- 自动下载到 `output/seedream/<taskId>/`：按文件头确定扩展名，拒绝非图片响应（如 HTTP 200 的 HTML 错误页），下载大小上限 `maxDownloadBytes`。
- `seedream_doctor`：Key 来源（不回显）、`/models` 连通性、live 图片模型列表、目录可写性（真实写入探针）、内置能力表模型列表。
- 隐私：payload / 任务记录中的 base64 参考图统一脱敏；下载图片时不向 CDN 发送 `Authorization`。
- 传输安全：`baseUrl` 仅允许 https（localhost / 127.0.0.1 例外）。
- 识别 404 `has not activated the model` 为 `SEEDREAM_MODEL_NOT_ACTIVATED` 并给出开通提示。

### 测试

- 38 个离线单元测试（`node --test test/*.test.mjs`），不消耗生图额度。
