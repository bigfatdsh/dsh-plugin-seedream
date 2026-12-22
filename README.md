# dsh-plugin-seedream 0.1.0

火山方舟（Volcengine Ark）Seedream 图像生成/编辑插件，为 DeepSeek Harness 提供一组同步生图工具：文生图、多参考图融合/编辑、组图、payload 预演 + 费用估算、自动下载到本地、任务记录与体检。

- 接口：`POST https://ark.cn-beijing.volces.com/api/v3/images/generations`（同步返回，没有视频那套 taskId/轮询）
- 鉴权：`Authorization: Bearer $ARK_API_KEY`；默认复用 `~/.dsh/secrets/ark-api-key`（与 Seedance 视频插件共用同一把方舟 Key）
- 默认模型：`doubao-seedream-5-5-261028`（2K、无水印、单图，输出 ≤261 万像素 0.13 元/张）
- 运行依赖：Node >= 18（全局 `fetch`），无需任何 npm 依赖或构建步骤

## 工具

| 工具 | 作用 |
|---|---|
| `seedream_preview` | dry-run：校验参数、把本地参考图解析成 data URI、返回**脱敏后**的完整请求体与费用估算。**不发网络请求、不扣费。** |
| `seedream_generate` | 真实生成。同步调用方舟，把每张结果下载到 `output/seedream/<taskId>/image-NN.<ext>`，并写入 `.seedream/tasks/<taskId>.json`。`dry_run=true` 等价 preview。 |
| `seedream_doctor` | 体检：Key 来源（不泄露内容）、`GET /models` 连通性、当前模型是否在内置能力表、输出/任务目录是否可写，并列出内置模型 ID。 |
| `seedream_tasks` | 列出本机任务记录（按时间倒序），或传 `taskId` 查看完整记录。超时/报错后先看记录再决定是否重发。 |

### 主要参数（`seedream_generate` / `seedream_preview`）

- `prompt`（必填）：生成/编辑提示词。编辑任务用「图1 / 图2」指代参考图顺序。官方建议中文不超过 300 字、英文不超过 600 词。
- `model`：默认取配置里的 `model`。
- `images`：参考图数组——公网 `http(s)` URL、base64 `data:` URI，或**本地图片路径**（相对当前工作目录，自动转 base64）。5.5 / 5.0 pro / 5.0 flash 最多 10 张；4.0 最多 14 张。单张 ≤30MB、宽高比 1/16–16、每边 >14px、总像素 196–3600 万。本地文件与 base64 data URI 会在发请求前做**几何预检**（见下）；公网 URL 由方舟侧检查。
- `size`：档位字符串或显式像素 `宽x高`（受总像素与宽高比限制）：
  - 5.5：`1K` / `1.5K` / `2K`（默认 2K）；像素总范围 1280×720 – 2880×2880
  - 5.0 pro / 5.0 flash：`1K` / `1.5K` / `2K`（默认 2K）；像素总范围 1280×720 – 4624220
  - 4.0：`1K` / `2K` / `4K`；像素总范围 1280×720 – 4096×4096（默认 2048×2048）
  - 省略用配置 `defaultSize`（2K）。
- `max_images`：1-15，默认 1。>1 时发 `sequential_image_generation=auto` + `sequential_image_generation_options.max_images`。**当前只有 Seedream 4.0 支持组图**（参考图 + 生成数 ≤ 15）；其他模型会报错。实际张数可能少于请求值。
- `response_format`：`url`（默认）或 `b64_json`。
- `watermark`：默认 `false`（方舟接口默认是 true）。
- `optimize_prompt`：true 时发 `optimize_prompt_options: { mode: "standard" }`（4.0 还支持 fast，但本插件固定用 standard）。
- `output_format`：`jpeg` / `png`，仅 5.5（默认 png）、5.0 pro / 5.0 flash（默认 jpeg）支持；4.0 不支持。
- `background`：`auto` / `transparent` / `opaque`。5.5 支持三种（文生图可直接透明）；5.0 pro/flash 只有 `opaque` / `transparent`，且 transparent 图生图只允许 1 张带 alpha 通道的参考图。`transparent` 时会自动把 `output_format` 设为 `png`。

### 示例

```json
{"prompt": "雨夜霓虹街头的机械猫，电影感广角，青橙色调", "size": "2K"}
```

```json
{"prompt": "把图1的服装换成图2的服装，保持人物和姿势不变", "images": ["outfit.png", "model.png"], "size": "2K"}
```

```json
{"prompt": "一枚透明背景的像素风药水瓶图标", "background": "transparent", "output_format": "png"}
```

```json
{"prompt": "同一只橘猫的四格漫画：起床、喝咖啡、赶地铁、加班", "model": "doubao-seedream-4-0-20260415", "max_images": 4, "size": "2K"}
```

## 能力矩阵与定价（2026-12 内置表）

| Model ID | 参考图 | 组图 | size 档位 | 输出/透明背景 | 估算单价 |
|---|---|---|---|---|---|
| `doubao-seedream-5-5-261028` | ≤10 | 不支持 | 1K / 1.5K / 2K | png(默认)/jpeg；background 三种 | 输出 ≤261 万像素 0.13 元/张；>261 万像素 0.23 元/张；每张输入图 0.05 元/张 |
| `doubao-seedream-5-0-pro-260628` | ≤10 | 不支持 | 1K / 1.5K / 2K | jpeg(默认)/png；opaque/transparent | 按约 0.60 元/张估算；第 2 张起输入图 0.02 元/张 |
| `doubao-seedream-5-0-flash-260915` | ≤10 | 不支持 | 1K / 1.5K / 2K | jpeg(默认)/png；opaque/transparent | 0.12 元/张，输入图免费 |
| `doubao-seedream-4-0-20260415` / `doubao-seedream-4-0-250828` | ≤14 | **唯一支持组图**的模型 | 1K / 2K / 4K | 不支持 output_format / background | 0.20 元/张 |

- 能力表来自 2026-12 的官方《图片生成 API》文档；`doubao-seedream-4-5-251128`、`doubao-seedream-5-0-lite-260128` 等不在当前文档与当前账号 `GET /models` 列表中，已移出内置表。传入表外模型（例如新的 Model ID、接入点 `ep-...`）时只做最小校验，其余参数透传给方舟，并在 `warnings` 里说明；能力与计费以方舟返回为准。
- 明确不支持的组合会在**发请求前**被拒绝（`SEEDREAM_UNSUPPORTED_CAPABILITY`）。
- **`/models` 可见 ≠ 账号已开通**：列表里有某模型，真实调用仍可能返回 HTTP 404 `has not activated the model`（错误码 `SEEDREAM_MODEL_NOT_ACTIVATED`）。首次使用某模型，建议先 `seedream_preview` 再小额单张验证；未开通请到方舟控制台开通。
- 价格是**估算**（5.5 输入图 0.05 元/张、5.0 pro 高档按 0.60 元/张），实际以方舟账单为准。`cost` 返回 `minCny`/`maxCny`；组图按最多 N 张估算上限。单张且处于已确认价格档时 `exact=true`；尺寸超出已知报价档（5.5 超过 463 万像素）或价格口径本身不确定（5.0 pro）时 `approximate=true`，`note` 会注明。

## 配置

`cordis.patch.yml` 里的默认值：

| 键 | 默认 | 说明 |
|---|---|---|
| `enabled` | `true` | 插件总开关 |
| `apiKeyEnv` | `ARK_API_KEY` | 优先读这个环境变量 |
| `apiKeyFile` | `~/.dsh/secrets/ark-api-key` | 环境变量为空时读这个文件（一行 Key，或 `ARK_API_KEY=...`） |
| `baseUrl` | `https://ark.cn-beijing.volces.com/api/v3` | 国际站 BytePlus 用 `https://ark.ap-southeast.bytepluses.com/api/v3` |
| `model` | `doubao-seedream-5-5-261028` | 默认模型 |
| `defaultSize` | `2K` | 未传 `size` 时使用；可设为空字符串表示由模型默认 |
| `defaultResponseFormat` | `url` | `url` 或 `b64_json` |
| `defaultWatermark` | `false` | 默认关闭水印 |
| `optimizePrompt` | `false` | 是否默认启用提示词优化 |
| `outputDir` | `output/seedream` | 相对项目根目录（或绝对路径） |
| `taskDir` | `.seedream/tasks` | 任务记录目录 |
| `autoDownload` | `true` | `url` 响应是否自动下载到本地；false 时只返回远程 URL（`b64_json` 仍会落盘） |
| `requestTimeoutMs` | `240000` | 同步生图请求超时 |
| `downloadTimeoutMs` | `120000` | 单张图片下载超时 |
| `maxRefImages` | `14` | 参考图数量安全上限（与模型上限取小） |
| `maxRefImageBytes` | `30000000` | 单张参考图大小上限（30 MB，方舟文档口径） |
| `maxDownloadBytes` | `104857600` | 单张输出图片下载大小上限（100 MiB）；超限则保留远程 URL |

项目根目录：从会话 cwd 向上找 `.git` / `shotlist.json` / `.dsh/project.json`，都没找到就用 cwd。

## 行为约定（重要）

- **同步接口**：没有可轮询的 taskId。`seedream_generate` 超时、断网或收到非 JSON 响应时，任务记录标 `status: "unknown"`，并且**绝不自动重试**——请求可能已经到达方舟并计费。错误信息里带 `taskId` 和任务记录路径，先看 `seedream_tasks({ taskId })` 或方舟账单，再决定是否重新生成。
- **任务记录**：`.seedream/tasks/<taskId>.json`。发请求前先写 `submitting` 记录，结束后更新为 `succeeded` / `failed` / `unknown`；含模型、参数（base64 参考图已脱敏）、费用估算、usage、输出路径、错误码与 requestId。如果进程在提交中途退出而留下过期的 `submitting` 记录，`seedream_tasks` 会把它呈现为 `unknown` + `stale: true`（不修改文件），提示先核对账单、不要盲目重发。
- **输出**：`output/seedream/<taskId>/image-NN.<ext>`。扩展名按实际文件头（PNG/JPEG/WebP/GIF/BMP）判断，而不是只看 URL；下载回来但文件头不是图片（例如 CDN 返回的 HTTP 200 HTML 错误页）会被拒绝并记入 `downloadError`，不会当图片保存。`response_format=url` 时远程地址约 24 小时有效，下载失败的作品会在 `outputs[]` 里保留 `url` 与 `downloadError`，状态仍为 `succeeded`。`content-length` 与实际字节数都会受 `maxDownloadBytes` 限制。
- **组图部分失败**：某张失败时，`itemErrors[]` 记录失败项（index/code/message），成功项照常下载，总状态仍为 `succeeded`（`imageCount` 是实际返回张数）。
- **参考图预检**：本地文件与 base64 data URI 都按**实际文件头**识别格式（不信任扩展名），支持 png / jpeg / webp / gif / bmp / tiff / heic；对 png / jpeg / webp / gif / bmp 还会解析宽高并校验每边 >14px、宽高比 1/16–16、总像素 196–3600 万——不合规会在发请求前报 `SEEDREAM_REFERENCE_IMAGE_INVALID_DIMENSIONS`，不扣费。tiff / heic 的尺寸暂不解析（交给方舟校验）。本地路径转 `data:image/...;base64,...` 只发给 `baseUrl` 的方舟接口；下载结果时不向第三方 CDN 发送 `Authorization` 头。
- **Key 安全**：`seedream_doctor` 只报告来源，不回显 Key；payload/task 记录里的 base64 参考图统一替换为 `<omitted N chars>`。
- **传输安全**：`baseUrl` 必须是 `https://`（仅 localhost / 127.0.0.1 允许 http），否则配置校验直接拒绝，避免 Bearer Key 明文出网。
- **不支持流式**：插件始终使用非流式响应（不发 `stream`）。
- **图层拆分**（`layer_decomposition`）是 5.5 / 5.0 pro / 5.0 flash 的独立能力，本插件目前没有暴露。

## 安装 / 更新

- 本地目录 link 安装（DSH 的 `plugin_manager` `install_bundle`，target 传插件目录绝对路径）：安装后新会话可用；若已安装，改代码后在 Plugin Manager 里重新启用一次该插件即可触发重载（HMR）。
- 只想要手动安装：在 **Plugins → Add plugin** 里选这个本地目录。

## 测试

```bash
node --test test/*.test.mjs
```

覆盖 38 条用例：能力矩阵拦截、尺寸校验、组图上限、费用估算与近似标记、背景/透明校验、参考图预检（本地文件与 data URI、格式探测、尺寸/像素/宽高比）、脱敏、响应解析、下载内容校验与大小上限、模型未开通错误、doctor 目录可写性与 live 模型列表、过期 submitting 记录；以及用 mock fetch 跑通 preview → generate（url 下载 / b64_json）→ 任务记录 / 错误 / 超时 unknown 全链路，全部离线，不消耗额度。

## 已知限制

- 插件以内置的 4 个当前模型（外加 4.0 的旧快照 `doubao-seedream-4-0-250828`）为能力表。这些模型还需要在方舟控制台**开通**才能真实调用；`seedream_doctor` 可以列出账号 `/models` 里看到的图片模型，但无法判断是否已开通。
- 验证范围（2026-12-22）：Seedream 5.5 的文生图 2K、图生图（本地参考图 base64）、透明背景 1K 均已真实跑通；5.0 pro / 5.0 flash / 4.0 在测试环境返回 404 未开通，因此它们的生成链路只经过 mock 单测，未经真实调用验证。
- 不支持流式输出（SSE）、图层拆分，也不支持图片生成之外的能力（视频生成请用 `dsh-plugin-seedance`）。
- 是同步请求，长任务（4K 组图、5.5 高像素）会占用一次工具调用直到完成或超时。
