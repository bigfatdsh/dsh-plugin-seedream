// DSH plugin entry: registers the Seedream image tools and a short system
// prompt section. All business logic lives in core.js / service.js so it can
// be tested without the Harness runtime.

import z from "@deepseek-ai/schemastery";
import { defineTool } from "@deepseek-ai/dsh-tools";
import {
  CN_BASE_URL,
  DEFAULT_MODEL,
  DEFAULT_SIZE,
  MAX_REF_IMAGE_BYTES,
  isSecureBaseUrl,
  jsonSafe,
  listModelSpecs,
} from "./core.js";
import { createSeedreamService } from "./service.js";

export const name = "tool-seedream";
export const inject = ["tools", "systemPrompt"];

export const Config = z.object({
  enabled: z.boolean().default(true),
  apiKeyEnv: z.string().default("ARK_API_KEY"),
  apiKeyFile: z.string().default("~/.dsh/secrets/ark-api-key"),
  baseUrl: z.string().default(CN_BASE_URL),
  model: z.string().default(DEFAULT_MODEL),
  defaultSize: z.string().default(DEFAULT_SIZE),
  defaultResponseFormat: z.string().default("url"),
  defaultWatermark: z.boolean().default(false),
  optimizePrompt: z.boolean().default(false),
  outputDir: z.string().default("output/seedream"),
  taskDir: z.string().default(".seedream/tasks"),
  autoDownload: z.boolean().default(true),
  requestTimeoutMs: z.number().default(240000),
  downloadTimeoutMs: z.number().default(120000),
  maxRefImages: z.number().default(14),
  maxRefImageBytes: z.number().default(MAX_REF_IMAGE_BYTES),
  maxDownloadBytes: z.number().default(104857600),
});

function assertConfig(config) {
  if (!isSecureBaseUrl(config.baseUrl)) {
    throw new Error(`tool-seedream: baseUrl 必须是 https URL（仅 localhost 允许 http），收到 ${config.baseUrl}`);
  }
  if (typeof config.model !== "string" || config.model.trim() === "") throw new Error("tool-seedream: model 不能为空");
  if (typeof config.defaultSize !== "string") throw new Error("tool-seedream: defaultSize 必须是字符串");
  if (!["url", "b64_json"].includes(config.defaultResponseFormat)) {
    throw new Error("tool-seedream: defaultResponseFormat 必须是 url 或 b64_json");
  }
  for (const key of ["requestTimeoutMs", "downloadTimeoutMs", "maxRefImageBytes", "maxDownloadBytes"]) {
    if (!Number.isInteger(config[key]) || config[key] < 1) throw new Error(`tool-seedream: ${key} 必须是正整数`);
  }
  if (!Number.isInteger(config.maxRefImages) || config.maxRefImages < 0) {
    throw new Error("tool-seedream: maxRefImages 必须是非负整数");
  }
  if (typeof config.apiKeyEnv !== "string" || config.apiKeyEnv.trim() === "") {
    throw new Error("tool-seedream: apiKeyEnv 不能为空");
  }
  if (typeof config.apiKeyFile !== "string" || config.apiKeyFile.trim() === "") {
    throw new Error("tool-seedream: apiKeyFile 不能为空");
  }
  if (typeof config.outputDir !== "string" || config.outputDir.trim() === "") {
    throw new Error("tool-seedream: outputDir 不能为空");
  }
  if (typeof config.taskDir !== "string" || config.taskDir.trim() === "") {
    throw new Error("tool-seedream: taskDir 不能为空");
  }
}

function sessionCwd(exec) {
  const cwd = exec?.agent?.session?.header?.cwd;
  return typeof cwd === "string" && cwd.length > 0 ? cwd : process.cwd();
}

function errorText(error) {
  const lines = [String(error?.message ?? error)];
  if (error?.code) lines.push(`错误码: ${error.code}`);
  if (error?.status) lines.push(`HTTP 状态: ${error.status}`);
  if (error?.requestId) lines.push(`requestId: ${error.requestId}`);
  if (error?.details?.taskId) lines.push(`taskId: ${error.details.taskId}`);
  if (error?.details?.taskFile) lines.push(`任务记录: ${error.details.taskFile}`);
  return lines.join("\n");
}

const jsonOutput = {
  schema: { type: "object", properties: {}, additionalProperties: true },
  render: (_args, value) => [{ type: "text", text: JSON.stringify(value, null, 2) }],
};

const imageParameters = {
  prompt: {
    type: "string",
    required: true,
    description:
      "生成/编辑提示词。写清主体、场景、构图、风格、材质、光线，以及需要的文字内容；编辑任务用自然语言说明如何修改参考图，例如「把图1的服装换成图2的服装」。",
  },
  model: {
    type: "string",
    description: `Seedream Model ID，默认 ${DEFAULT_MODEL}。也可传方舟接入点 ep-...（不在能力表内时按最小校验透传，能力/计费以方舟为准）。`,
  },
  images: {
    type: "array",
    items: { type: "string" },
    description:
      "参考图数组：公网 http(s) URL、data URI，或本地图片路径（相对 cwd；会自动转 base64 上传，单张 ≤30MB）。Seedream 5.5 / 5.0 pro / 5.0 flash 最多 10 张，Seedream 4.0 最多 14 张。用于图生图、多图融合与编辑；提示词里用「图1/图2」指代顺序。",
  },
  size: {
    type: "string",
    description:
      "输出尺寸：档位或显式像素。5.5 / 5.0 pro / 5.0 flash 支持 1K/1.5K/2K；4.0 支持 1K/2K/4K；也可传「宽x高」（如 2048x2048，受模型总像素与宽高比限制）。省略用配置 defaultSize（2K）。",
  },
  max_images: {
    type: "integer",
    description:
      "最多生成几张，1-15，默认 1（单图）。>1 时启用 sequential_image_generation=auto 组图——当前仅 Seedream 4.0 支持组图（5.5 / 5.0 pro / 5.0 flash 不支持，会报错）。参考图数 + 生成数 ≤ 15。实际张数可能少于该值。",
  },
  response_format: {
    type: "string",
    enum: ["url", "b64_json"],
    description: "方舟返回格式：url（默认）或 b64_json。两种都会落盘到 output/seedream/<taskId>/。",
  },
  watermark: {
    type: "boolean",
    description: "是否让方舟加 AI 生成水印。默认 false（关闭，来自配置 defaultWatermark）。",
  },
  optimize_prompt: {
    type: "boolean",
    description: "是否启用方舟提示词优化（optimize_prompt_options.mode=standard）。默认 false。内置模型均支持 standard。",
  },
  output_format: {
    type: "string",
    enum: ["jpeg", "png"],
    description: "输出文件格式。仅 Seedream 5.5（默认 png）、5.0 pro/flash（默认 jpeg）支持；4.0 不支持此字段。",
  },
  background: {
    type: "string",
    enum: ["auto", "transparent", "opaque"],
    description:
      "透明通道模式（仅 5.5 / 5.0 pro / 5.0 flash 支持）。5.5 可选 auto/transparent/opaque（文生图可直接透明）；5.0 pro/flash 可选 opaque/transparent，且 transparent 图生图只允许 1 张带 alpha 通道的参考图。background=transparent 会自动把 output_format 设为 png。",
  },
};

export function apply(ctx, config) {
  if (config.enabled === false) return;
  assertConfig(config);
  const logger = ctx.logger ?? console;
  const service = createSeedreamService({ config, logger });

  ctx.systemPrompt.section({
    name: "tool:seedream",
    order: 121,
    text:
      "Image generation: the seedream_* tools call Volcengine Ark Seedream synchronously (no task id, no polling). " +
      "Use seedream_preview first to validate a paid call and see its cost; seedream_generate returns local file paths under output/seedream/<taskId>/ and a task record under .seedream/tasks/. " +
      `Defaults: model ${DEFAULT_MODEL}, size ${DEFAULT_SIZE}, watermark off, single image. ` +
      "images accepts public URLs, data URIs or local paths and enables image editing/multi-image fusion (5.5 / 5.0 pro / 5.0 flash allow up to 10 reference images; 4.0 allows up to 14). " +
      "max_images>1 turns on grouped generation, which only Seedream 4.0 supports (reference images + requested outputs must stay within 15). " +
      "output_format and background only work on Seedream 5.5 / 5.0 pro / 5.0 flash (5.5 supports transparent text-to-image; 5.0 pro/flash transparent image-to-image accepts one alpha reference image). " +
      "After a timeout or network error the outcome is recorded as unknown: the request may already be billed, so do not retry automatically — inspect the task record or Ark console first. " +
      "Report saved paths, actual image counts and errors honestly; never claim an image exists before the tool returned its path."
  });

  // ---------------------------------------------------------------- preview
  ctx.tools.register(defineTool({
    name: "seedream_preview",
    description:
      "Dry-run a Seedream image request: validate arguments against the model capability matrix, resolve local reference images to data URIs, and return the exact (redacted) Volcengine Ark payload plus a cost estimate. Sends no network request and spends no credits.",
    parameters: imageParameters,
    output: jsonOutput,
    timeoutMs: 60000,
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      try {
        return jsonSafe(await service.preview(args, { cwd: sessionCwd(exec) }));
      } catch (error) {
        throw new Error(errorText(error));
      }
    },
  }));

  // ---------------------------------------------------------------- generate
  ctx.tools.register(defineTool({
    name: "seedream_generate",
    description:
      "Generate or edit images synchronously with Volcengine Ark Seedream (text-to-image, reference-image editing, multi-image fusion, grouped images). " +
      "Validates locally against the model capability matrix, saves every returned image under output/seedream/<taskId>/, and records the task in .seedream/tasks/. " +
      "This is a paid call: use seedream_preview first when unsure. On timeout or network failure the plugin records an unknown outcome and never retries automatically because the request may already be billed. " +
      "Pass dry_run=true to get the preview instead of spending money.",
    parameters: {
      ...imageParameters,
      dry_run: {
        type: "boolean",
        description: "true 时等价 seedream_preview：只校验并返回 payload，不发送请求、不扣费。",
      },
    },
    output: jsonOutput,
    timeoutMs: Math.max(120000, config.requestTimeoutMs + config.downloadTimeoutMs + 60000),
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      try {
        return jsonSafe(await service.generate(args, { cwd: sessionCwd(exec), signal: exec?.signal }));
      } catch (error) {
        throw new Error(errorText(error));
      }
    },
  }));

  // ---------------------------------------------------------------- doctor
  ctx.tools.register(defineTool({
    name: "seedream_doctor",
    description:
      "Diagnose the Seedream setup without spending credits: API key source, Ark /models reachability, available image model ids, whether the configured model is in the capability matrix, and output/task directory writability. " +
      "Note that a model appearing in /models does not guarantee the account has activated it: an unactivated model returns HTTP 404 'has not activated the model' on a real call (code SEEDREAM_MODEL_NOT_ACTIVATED).",
    parameters: {},
    output: jsonOutput,
    timeoutMs: 90000,
    isConcurrencySafe: () => true,
    async execute(_args, exec) {
      try {
        return jsonSafe(await service.doctor({ cwd: sessionCwd(exec), signal: exec?.signal }));
      } catch (error) {
        throw new Error(errorText(error));
      }
    },
  }));

  // ---------------------------------------------------------------- tasks
  ctx.tools.register(defineTool({
    name: "seedream_tasks",
    description:
      "List local Seedream task records (newest first; prompts truncated) or read one full record by taskId. Records live under .seedream/tasks/ and contain status, outputs, usage, cost estimate and errors. Useful after a timeout or before re-generating.",
    parameters: {
      taskId: { type: "string", description: "要查看完整记录的任务 id（例如 sr-20261222-183000-ab12cd）。省略时返回最近的任务列表。" },
      limit: { type: "integer", description: "列表最多返回多少条（1-100，默认 10）。" },
    },
    output: jsonOutput,
    timeoutMs: 30000,
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      try {
        return jsonSafe(await service.listTasks(args, { cwd: sessionCwd(exec) }));
      } catch (error) {
        throw new Error(errorText(error));
      }
    },
  }));
}

export { listModelSpecs };
export default { name, inject, Config, apply };
