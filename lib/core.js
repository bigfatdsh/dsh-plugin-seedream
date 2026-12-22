// Pure helpers for the Seedream (Volcengine Ark) image tools.
// No Harness or network imports: tests can exercise every rule with plain Node.

import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, resolve } from "node:path";
import { mimeForFormat, probeImage, SUPPORTED_IMAGE_FORMATS } from "./image-info.js";

export const CN_BASE_URL = "https://ark.cn-beijing.volces.com/api/v3";
export const DEFAULT_MODEL = "doubao-seedream-5-5-261028";
export const DEFAULT_SIZE = "2K";
export const MAX_OUTPUT_IMAGES = 15;
export const USER_AGENT = "dsh-plugin-seedream/0.1.0";
export const MAX_REF_IMAGE_BYTES = 30_000_000; // Ark limit: 30 MB per reference image
// Ark image-input requirements (official "图片生成 API", 2026-12).
export const REFERENCE_LIMITS = Object.freeze({
  minEdgePx: 14,
  minAspect: 1 / 16,
  maxAspect: 16,
  minPixels: 196,
  maxPixels: 36_000_000,
});

export function isSecureBaseUrl(value) {
  try {
    const url = new URL(String(value));
    if (url.protocol === "https:") return true;
    if (url.protocol === "http:") {
      return ["localhost", "127.0.0.1", "[::1]", "::1"].includes(url.hostname);
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Capability matrix for the Seedream models this plugin knows about.
 * Only gates that the public Ark documentation states unambiguously are
 * enforced; anything else is passed through and left to Ark's own validation.
 */
function makeSpec({
  id,
  label,
  family,
  maxRefImages,
  sequential,
  sizePresets = [],
  pixelBounds = null,
  optimizePromptModes = [],
  outputFormats = [],
  defaultOutputFormat = null,
  background = [],
  pricing = null,
}) {
  return Object.freeze({
    id,
    label,
    family,
    maxRefImages,
    sequential,
    maxTotalImages: 15,
    sizePresets,
    pixelBounds,
    optimizePromptModes,
    outputFormats,
    defaultOutputFormat,
    background,
    pricing,
  });
}

function seedream40Spec(id) {
  return makeSpec({
    id,
    label: "Seedream 4.0",
    family: "4.0",
    maxRefImages: 14,
    sequential: true,
    sizePresets: ["1K", "2K", "4K"],
    pixelBounds: { min: 1280 * 720, max: 4096 * 4096, minAspect: 1 / 16, maxAspect: 16 },
    optimizePromptModes: ["standard", "fast"],
    pricing: { outputCny: 0.2, note: "0.2 元/张（2026-12 方舟模型页）。" },
  });
}

// Sourced from the official "图片生成 API" document (updated 2026-12) and the
// account's GET /models listing. Models that are not listed here (retired 4.5 /
// 5.0-lite or newer ids) pass through with a warning instead of being blocked.
export const MODEL_SPECS = Object.freeze({
  "doubao-seedream-5-5-261028": makeSpec({
    id: "doubao-seedream-5-5-261028",
    label: "Seedream 5.5",
    family: "5.5",
    maxRefImages: 10,
    sequential: false,
    sizePresets: ["1K", "1.5K", "2K"],
    pixelBounds: { min: 1280 * 720, max: 2880 * 2880, minAspect: 1 / 16, maxAspect: 16 },
    optimizePromptModes: ["standard"],
    outputFormats: ["png", "jpeg"],
    defaultOutputFormat: "png",
    background: ["auto", "transparent", "opaque"],
    pricing: {
      outputCny: 0.13,
      outputCnyHigh: 0.23,
      pixelThreshold: 2_610_000,
      pricedUpToPixels: 4_630_000,
      inputCny: 0.05,
      note: "输出图 ≤261 万像素 0.13 元/张，>261 万像素 0.23 元/张；每张输入图 0.05 元/张。更大尺寸与其它场景以方舟账单为准。",
    },
  }),
  "doubao-seedream-5-0-pro-260628": makeSpec({
    id: "doubao-seedream-5-0-pro-260628",
    label: "Seedream 5.0 pro",
    family: "5.0-pro",
    maxRefImages: 10,
    sequential: false,
    sizePresets: ["1K", "1.5K", "2K"],
    pixelBounds: { min: 1280 * 720, max: 4_624_220, minAspect: 1 / 16, maxAspect: 16 },
    optimizePromptModes: ["standard", "fast"],
    outputFormats: ["jpeg", "png"],
    defaultOutputFormat: "jpeg",
    background: ["opaque", "transparent"],
    pricing: {
      outputCny: 0.6,
      extraInputCny: 0.02,
      approximate: true,
      note: "按单图约 0.60 元/张（>261 万像素档）估算；第 2 张起输入图 0.02 元/张，低档位与其它场景以方舟账单为准。",
    },
  }),
  "doubao-seedream-5-0-flash-260915": makeSpec({
    id: "doubao-seedream-5-0-flash-260915",
    label: "Seedream 5.0 flash",
    family: "5.0-flash",
    maxRefImages: 10,
    sequential: false,
    sizePresets: ["1K", "1.5K", "2K"],
    pixelBounds: { min: 1280 * 720, max: 4_624_220, minAspect: 1 / 16, maxAspect: 16 },
    optimizePromptModes: ["standard"],
    outputFormats: ["jpeg", "png"],
    defaultOutputFormat: "jpeg",
    background: ["opaque", "transparent"],
    pricing: { outputCny: 0.12, note: "0.12 元/张，输入图免费（2026-12 方舟模型页）。" },
  }),
  "doubao-seedream-4-0-20260415": seedream40Spec("doubao-seedream-4-0-20260415"),
  "doubao-seedream-4-0-250828": seedream40Spec("doubao-seedream-4-0-250828"),
});

export function findModelSpec(model) {
  if (typeof model !== "string") return undefined;
  return MODEL_SPECS[model.trim().toLowerCase()];
}

export function listModelSpecs() {
  const seen = new Set();
  const rows = [];
  for (const spec of Object.values(MODEL_SPECS)) {
    if (seen.has(spec.id)) continue;
    seen.add(spec.id);
    rows.push({
      id: spec.id,
      label: spec.label,
      sizePresets: spec.sizePresets,
      supportsReferenceImages: spec.maxRefImages > 0,
      supportsGroups: spec.sequential,
      outputFormats: spec.outputFormats,
      background: spec.background,
      pricing: spec.pricing ? spec.pricing.note : "未收录定价，以方舟账单为准。",
    });
  }
  return rows;
}

export function normalizeImageList(images) {
  if (images === undefined || images === null || images === "") return [];
  const list = Array.isArray(images) ? images : [images];
  const out = [];
  for (const value of list) {
    if (typeof value !== "string") throw new SeedreamError("images 的每一项都必须是字符串");
    const trimmed = value.trim();
    if (trimmed !== "") out.push(trimmed);
  }
  return out;
}

export class SeedreamError extends Error {
  constructor(message, { code = "SEEDREAM_ERROR", status, requestId, details } = {}) {
    super(message);
    this.name = "SeedreamError";
    this.code = code;
    if (status !== undefined) this.status = status;
    if (requestId !== undefined) this.requestId = requestId;
    if (details !== undefined) this.details = details;
  }
}

const PRESET_PIXELS = {
  "1K": 1024 * 1024,
  "1.5K": 1536 * 1536,
  "2K": 2048 * 2048,
  "3K": 3072 * 3072,
  "4K": 4096 * 4096,
};

export function pixelsForSize(size) {
  if (typeof size !== "string") return null;
  const text = size.trim();
  if (PRESET_PIXELS[text.toUpperCase()] !== undefined) return PRESET_PIXELS[text.toUpperCase()];
  const match = /^(\d+)\s*[xX×]\s*(\d+)$/.exec(text);
  if (match) return Number(match[1]) * Number(match[2]);
  return null;
}

export function estimateCost(spec, { maxImages = 1, imageCount = 0, size } = {}) {
  if (!spec?.pricing) return null;
  const {
    outputCny,
    outputCnyHigh,
    pixelThreshold,
    pricedUpToPixels,
    inputCny = 0,
    extraInputCny = 0,
    note,
  } = spec.pricing;
  const pixels = pixelsForSize(size);
  let unit = outputCny;
  if (outputCnyHigh !== undefined && pixelThreshold !== undefined && pixels !== null && pixels > pixelThreshold) {
    unit = outputCnyHigh;
  }
  let approximate = Boolean(spec.pricing.approximate);
  let effectiveNote = note;
  if (pricedUpToPixels !== undefined && pixels !== null && pixels > pricedUpToPixels) {
    approximate = true;
    effectiveNote = `${note} 注意：所选尺寸（${pixels} 像素）超过已知报价档（${pricedUpToPixels} 像素），实际价格可能更高。`;
  }
  const inputCost = inputCny * imageCount + extraInputCny * Math.max(0, imageCount - 1);
  const minCny = roundMoney(unit + inputCost);
  const maxCny = roundMoney(unit * maxImages + inputCost);
  return {
    minCny,
    maxCny,
    currency: "CNY",
    exact: maxImages === 1 && !approximate,
    approximate,
    note: effectiveNote,
  };
}

function roundMoney(value) {
  return Math.round(value * 1000) / 1000;
}

/**
 * Turn tool arguments into an Ark /images/generations payload plus a human
 * readable plan. Throws SeedreamError before any network call when a known
 * model cannot do what was asked.
 */
export function buildPayload(args = {}, config = {}) {
  const warnings = [];
  const requestedModel = normalizeModel(args.model) || normalizeModel(config.model) || DEFAULT_MODEL;
  const spec = findModelSpec(requestedModel);
  const model = spec ? spec.id : requestedModel;
  if (!spec) {
    warnings.push(
      `模型 ${model} 不在内置能力表（${listModelSpecs().map((row) => row.id).join(" / ")}）中：已跳过大部分组合校验，能力与计费以方舟返回为准。`,
    );
  }

  const prompt = typeof args.prompt === "string" ? args.prompt.trim() : "";
  if (prompt === "") throw new SeedreamError("prompt 不能为空", { code: "SEEDREAM_INVALID_ARGUMENT" });

  const images = normalizeImageList(args.images);
  const configuredCap = Number.isInteger(config.maxRefImages) && config.maxRefImages >= 0 ? config.maxRefImages : 14;
  const modelCap = spec ? spec.maxRefImages : Number.POSITIVE_INFINITY;
  const refCap = Math.min(modelCap, configuredCap);
  if (images.length > 0 && refCap === 0) {
    throw new SeedreamError(
      `${spec?.label ?? "该模型"} 不接受参考图（images）。请改用支持参考图的 Seedream 5.5 / 5.0 pro / 5.0 flash / 4.0，或去掉 images。`,
      { code: "SEEDREAM_UNSUPPORTED_CAPABILITY" },
    );
  }
  if (images.length > refCap) {
    throw new SeedreamError(`参考图数量超限：收到 ${images.length} 张，上限 ${refCap} 张。`, {
      code: "SEEDREAM_UNSUPPORTED_CAPABILITY",
    });
  }

  let maxImages = args.max_images === undefined || args.max_images === null ? 1 : Number(args.max_images);
  if (!Number.isInteger(maxImages) || maxImages < 1 || maxImages > MAX_OUTPUT_IMAGES) {
    throw new SeedreamError(`max_images 必须是 1-${MAX_OUTPUT_IMAGES} 的整数，收到 ${args.max_images}`, {
      code: "SEEDREAM_INVALID_ARGUMENT",
    });
  }
  if (maxImages > 1) {
    if (spec && !spec.sequential) {
      throw new SeedreamError(
        `${spec.label} 不支持组图生成（sequential_image_generation；当前仅 Seedream 4.0 支持）。请把 max_images 设为 1。`,
        {
        code: "SEEDREAM_UNSUPPORTED_CAPABILITY",
        },
      );
    }
    if (images.length + maxImages > MAX_OUTPUT_IMAGES) {
      throw new SeedreamError(
        `组图总数超限：参考图 ${images.length} 张 + 生成 ${maxImages} 张 > ${MAX_OUTPUT_IMAGES} 张。请减少参考图或 max_images。`,
        { code: "SEEDREAM_UNSUPPORTED_CAPABILITY" },
      );
    }
  }

  const rawSize =
    args.size !== undefined && args.size !== null && String(args.size).trim() !== ""
      ? String(args.size).trim()
      : String(config.defaultSize ?? "").trim();
  const size = normalizeSize(rawSize, spec, warnings);

  const responseFormat = String(args.response_format ?? config.defaultResponseFormat ?? "url");
  if (!["url", "b64_json"].includes(responseFormat)) {
    throw new SeedreamError(`response_format 必须是 url 或 b64_json，收到 ${responseFormat}`, {
      code: "SEEDREAM_INVALID_ARGUMENT",
    });
  }

  const watermark =
    typeof args.watermark === "boolean"
      ? args.watermark
      : typeof config.defaultWatermark === "boolean"
        ? config.defaultWatermark
        : false;

  const payload = { model, prompt };
  if (images.length > 0) payload.image = images.length === 1 ? images[0] : images;
  if (maxImages > 1) {
    payload.sequential_image_generation = "auto";
    payload.sequential_image_generation_options = { max_images: maxImages };
  }
  if (size) payload.size = size;
  payload.response_format = responseFormat;
  payload.watermark = watermark;

  const optimizePrompt =
    typeof args.optimize_prompt === "boolean" ? args.optimize_prompt : Boolean(config.optimizePrompt);
  if (optimizePrompt) {
    if (spec && spec.optimizePromptModes.length === 0) {
      throw new SeedreamError(`${spec.label} 不支持提示词优化（optimize_prompt_options）。`, {
        code: "SEEDREAM_UNSUPPORTED_CAPABILITY",
      });
    }
    payload.optimize_prompt_options = { mode: "standard" };
  }

  if (args.output_format !== undefined && args.output_format !== null && String(args.output_format).trim() !== "") {
    let format = String(args.output_format).trim().toLowerCase();
    if (format === "jpg") format = "jpeg";
    if (!["jpeg", "png"].includes(format)) {
      throw new SeedreamError(`output_format 只能是 jpeg 或 png，收到 ${args.output_format}`, {
        code: "SEEDREAM_INVALID_ARGUMENT",
      });
    }
    if (spec && !spec.outputFormats.includes(format)) {
      const who = spec.outputFormats.length > 0 ? `仅 ${spec.outputFormats.join(" / ")}` : "该模型不支持";
      throw new SeedreamError(`${spec.label} 不支持 output_format（${who}；仅 Seedream 5.5 / 5.0 pro / 5.0 flash 支持）。`, {
        code: "SEEDREAM_UNSUPPORTED_CAPABILITY",
      });
    }
    payload.output_format = format;
  }

  let background = null;
  if (args.background !== undefined && args.background !== null && String(args.background).trim() !== "") {
    background = String(args.background).trim().toLowerCase();
    if (!["auto", "transparent", "opaque"].includes(background)) {
      throw new SeedreamError(`background 只能是 auto / transparent / opaque，收到 ${args.background}`, {
        code: "SEEDREAM_INVALID_ARGUMENT",
      });
    }
    if (spec && !spec.background.includes(background)) {
      const who = spec.background.length > 0 ? spec.background.join(" / ") : "该模型不支持";
      throw new SeedreamError(
        `${spec.label} 不支持 background=${background}（可选 ${who}；仅 Seedream 5.5 / 5.0 pro / 5.0 flash 支持）。`,
        { code: "SEEDREAM_UNSUPPORTED_CAPABILITY" },
      );
    }
    if (background === "transparent") {
      if (spec && !spec.family.startsWith("5.5")) {
        if (images.length > 1) {
          throw new SeedreamError(
            `${spec.label} 的透明背景图生图仅支持 1 张带 alpha 通道的参考图（收到 ${images.length} 张）。`,
            { code: "SEEDREAM_UNSUPPORTED_CAPABILITY" },
          );
        }
        if (images.length === 1) {
          warnings.push(
            `${spec.label} 的 transparent 图生图要求唯一参考图带 alpha 通道（PNG/WebP）；JPEG 没有透明通道。`,
          );
        }
      }
      const effectiveFormat = payload.output_format ?? spec?.defaultOutputFormat ?? "jpeg";
      if (spec && effectiveFormat === "jpeg") {
        if (!spec.outputFormats.includes("png")) {
          throw new SeedreamError(`${spec.label} 无法输出透明背景（需要 PNG output_format，但该模型不支持）。`, {
            code: "SEEDREAM_UNSUPPORTED_CAPABILITY",
          });
        }
        payload.output_format = "png";
        warnings.push("background=transparent 需要 PNG 输出，已自动设置 output_format=png。");
      }
    }
    payload.background = background;
  }

  const plan = {
    model,
    label: spec?.label ?? "自定义模型",
    family: spec?.family ?? "unknown",
    knownModel: Boolean(spec),
    imageCount: images.length,
    maxImages,
    size: size ?? null,
    responseFormat,
    watermark,
    optimizePrompt,
    background,
    cost: estimateCost(spec, { maxImages, imageCount: images.length, size: size ?? null }),
    warnings,
  };

  return { payload, model, spec, warnings, plan };
}

function normalizeModel(value) {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : "";
}

function normalizeSize(rawSize, spec, warnings) {
  if (rawSize === "") return undefined;
  const preset = /^(\d+(?:\.\d+)?)\s*[kK]$/.exec(rawSize);
  if (preset) {
    const normalized = `${preset[1]}K`;
    if (spec && spec.sizePresets.length === 0) {
      warnings.push(`${spec.label} 只支持显式像素尺寸（宽x高），不支持 ${normalized} 档位；已省略 size，由模型使用默认尺寸。`);
      return undefined;
    }
    if (spec && !spec.sizePresets.includes(normalized)) {
      throw new SeedreamError(
        `${spec.label} 的 size 仅支持 ${spec.sizePresets.join(" / ")} 档位或显式像素（宽x高），收到 ${rawSize}`,
        { code: "SEEDREAM_UNSUPPORTED_CAPABILITY" },
      );
    }
    return normalized;
  }
  const pixel = /^(\d+)\s*[xX×]\s*(\d+)$/.exec(rawSize);
  if (!pixel) {
    throw new SeedreamError(
      `size 无法识别：${rawSize}。传档位（如 2K/3K/4K）或显式像素（如 2048x2048）。`,
      { code: "SEEDREAM_INVALID_ARGUMENT" },
    );
  }
  const width = Number(pixel[1]);
  const height = Number(pixel[2]);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    throw new SeedreamError(`size 宽高必须是正整数，收到 ${rawSize}`, { code: "SEEDREAM_INVALID_ARGUMENT" });
  }
  if (spec?.pixelBounds) {
    const { min, max, minAspect, maxAspect } = spec.pixelBounds;
    const total = width * height;
    const aspect = width / height;
    if (total < min || total > max) {
      throw new SeedreamError(
        `size=${rawSize} 超出 ${spec.label} 的总像素范围（${formatPixels(min)}-${formatPixels(max)} 像素）。`,
        { code: "SEEDREAM_UNSUPPORTED_CAPABILITY" },
      );
    }
    if (aspect < minAspect || aspect > maxAspect) {
      throw new SeedreamError(
        `size=${rawSize} 的宽高比 ${aspect.toFixed(3)} 超出 ${spec.label} 允许范围（1/16-16）。`,
        { code: "SEEDREAM_UNSUPPORTED_CAPABILITY" },
      );
    }
  }
  return `${width}x${height}`;
}

function formatPixels(value) {
  return `${value}（约 ${(value / 1_000_000).toFixed(2)}MP）`;
}

export function redactMediaRef(value) {
  if (typeof value !== "string") return value;
  if (!/^data:/i.test(value)) return value;
  const comma = value.indexOf(",");
  const header = comma >= 0 ? value.slice(0, comma + 1) : "data:,";
  const bodyLength = comma >= 0 ? value.length - comma - 1 : value.length;
  return `${header}<omitted ${bodyLength} chars>`;
}

export function redactPayload(payload) {
  if (!payload || typeof payload !== "object") return payload;
  const copy = { ...payload };
  if (copy.image !== undefined) {
    copy.image = Array.isArray(copy.image)
      ? copy.image.map(redactMediaRef)
      : redactMediaRef(copy.image);
  }
  return copy;
}

// ------------------------------------------------------------------ files

export function expandHome(path) {
  const value = String(path ?? "");
  if (value === "~") return homedir();
  if (value.startsWith("~/")) return resolve(homedir(), value.slice(2));
  return value;
}

export async function resolveApiKey(config) {
  const envName = config.apiKeyEnv || "ARK_API_KEY";
  const fromEnv = process.env[envName];
  if (typeof fromEnv === "string" && fromEnv.trim() !== "") return { key: fromEnv.trim(), source: `env:${envName}` };
  const file = expandHome(config.apiKeyFile || "~/.dsh/secrets/ark-api-key");
  try {
    const raw = await readFile(file, "utf8");
    const key = parseKeyFile(raw, envName);
    if (key !== "") return { key, source: `file:${file}` };
    return { key: "", source: "missing", file };
  } catch (error) {
    if (error?.code !== "ENOENT") {
      return { key: "", source: "unreadable", file, error: String(error?.message ?? error) };
    }
    return { key: "", source: "missing", file };
  }
}

export function parseKeyFile(raw, envName = "ARK_API_KEY") {
  if (typeof raw !== "string") return "";
  const lines = raw.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  for (const line of lines) {
    if (line.startsWith("#")) continue;
    const match = /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (match) {
      if (match[1] === envName || match[1] === "ARK_API_KEY") return stripQuotes(match[2]);
      continue;
    }
    return stripQuotes(line);
  }
  return "";
}

function stripQuotes(value) {
  const text = String(value).trim();
  if ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'"))) {
    return text.slice(1, -1).trim();
  }
  return text;
}

export async function findProjectRoot(cwd) {
  let current = resolve(cwd || process.cwd());
  for (let depth = 0; depth < 10; depth += 1) {
    for (const marker of [".git", "shotlist.json", ".dsh/project.json"]) {
      try {
        const info = await stat(resolve(current, marker));
        if (info) return current;
      } catch {
        /* keep walking */
      }
    }
    const parent = resolve(current, "..");
    if (parent === current) break;
    current = parent;
  }
  return resolve(cwd || process.cwd());
}

function isHttpUrl(value) {
  return /^https?:\/\//i.test(value);
}

function validateReferenceGeometry(info, absolute) {
  const { minEdgePx, minAspect, maxAspect, minPixels, maxPixels } = REFERENCE_LIMITS;
  if (info.width <= minEdgePx || info.height <= minEdgePx) {
    throw new SeedreamError(
      `参考图尺寸不合规：${info.width}x${info.height}（宽和高都必须大于 ${minEdgePx}px）：${absolute}`,
      { code: "SEEDREAM_REFERENCE_IMAGE_INVALID_DIMENSIONS" },
    );
  }
  const aspect = info.width / info.height;
  if (aspect < minAspect || aspect > maxAspect) {
    throw new SeedreamError(
      `参考图宽高比不合规：${info.width}x${info.height}（允许 1/16-16）：${absolute}`,
      { code: "SEEDREAM_REFERENCE_IMAGE_INVALID_DIMENSIONS" },
    );
  }
  const pixels = info.width * info.height;
  if (pixels < minPixels || pixels > maxPixels) {
    throw new SeedreamError(
      `参考图总像素不合规：${info.width}x${info.height}=${pixels}（允许 196-36000000）：${absolute}`,
      { code: "SEEDREAM_REFERENCE_IMAGE_INVALID_DIMENSIONS" },
    );
  }
}

export async function resolveReferenceImage(value, { cwd = process.cwd(), maxBytes = 30 * 1024 * 1024 } = {}) {
  const text = String(value).trim();
  if (text === "") throw new SeedreamError("参考图路径不能为空", { code: "SEEDREAM_INVALID_ARGUMENT" });
  if (isHttpUrl(text)) return { value: text, source: "url", bytes: null };
  if (/^data:/i.test(text)) {
    const match = /^data:([^;,]+)?(;base64)?,(.*)$/is.exec(text);
    if (!match || !match[2]) {
      throw new SeedreamError("参考图的 data URI 必须是 base64 编码（data:image/png;base64,...）。", {
        code: "SEEDREAM_INVALID_ARGUMENT",
      });
    }
    const buffer = Buffer.from(match[3], "base64");
    if (buffer.length === 0) {
      throw new SeedreamError("参考图 data URI 内容为空。", { code: "SEEDREAM_INVALID_ARGUMENT" });
    }
    if (buffer.length > maxBytes) {
      throw new SeedreamError(`参考图超过大小上限（${buffer.length} > ${maxBytes} 字节）。`, {
        code: "SEEDREAM_REFERENCE_IMAGE_TOO_LARGE",
      });
    }
    const probed = probeImage(buffer);
    if (!probed) {
      throw new SeedreamError(
        `不支持的参考图：data URI 内容无法识别为图片（支持 ${SUPPORTED_IMAGE_FORMATS.join(" / ")}）。`,
        { code: "SEEDREAM_UNSUPPORTED_REFERENCE_IMAGE_FORMAT" },
      );
    }
    if (probed.width !== null && probed.height !== null) validateReferenceGeometry(probed, "data URI");
    const mime = mimeForFormat(probed.format);
    return {
      value: `data:${mime};base64,${buffer.toString("base64")}`,
      source: "data",
      bytes: buffer.length,
      mime,
      format: probed.format,
      width: probed.width,
      height: probed.height,
    };
  }
  let ref = text;
  if (/^file:\/\//i.test(ref)) ref = decodeURIComponent(ref.replace(/^file:\/\//i, ""));
  if (ref.startsWith("~/")) ref = expandHome(ref);
  const absolute = isAbsolute(ref) ? ref : resolve(cwd, ref);
  const info = await stat(absolute).catch(() => undefined);
  if (!info || !info.isFile()) {
    throw new SeedreamError(`找不到参考图文件：${absolute}`, { code: "SEEDREAM_REFERENCE_IMAGE_NOT_FOUND" });
  }
  if (info.size > maxBytes) {
    throw new SeedreamError(`参考图超过大小上限（${info.size} > ${maxBytes} 字节）：${absolute}`, {
      code: "SEEDREAM_REFERENCE_IMAGE_TOO_LARGE",
    });
  }
  const buffer = await readFile(absolute);
  const probed = probeImage(buffer);
  if (!probed) {
    throw new SeedreamError(
      `不支持的参考图：无法识别图片格式（支持 ${SUPPORTED_IMAGE_FORMATS.join(" / ")}）：${absolute}`,
      { code: "SEEDREAM_UNSUPPORTED_REFERENCE_IMAGE_FORMAT" },
    );
  }
  if (probed.width !== null && probed.height !== null) validateReferenceGeometry(probed, absolute);
  const mime = mimeForFormat(probed.format);
  return {
    value: `data:${mime};base64,${buffer.toString("base64")}`,
    source: "file",
    path: absolute,
    bytes: buffer.length,
    mime,
    format: probed.format,
    width: probed.width,
    height: probed.height,
  };
}

export async function resolveReferenceImages(images, { cwd = process.cwd(), maxBytes = 30 * 1024 * 1024 } = {}) {
  const list = normalizeImageList(images);
  const resolved = [];
  for (const value of list) resolved.push(await resolveReferenceImage(value, { cwd, maxBytes }));
  return resolved;
}

// ------------------------------------------------------------- responses

export function extractImageItems(json) {
  const list = Array.isArray(json?.data) ? json.data : [];
  const items = [];
  for (const raw of list) {
    if (!raw || typeof raw !== "object") continue;
    if (raw.error) {
      const error = raw.error;
      items.push({
        error: {
          code: typeof error?.code === "string" ? error.code : undefined,
          message: typeof error?.message === "string" ? error.message : String(error),
        },
      });
      continue;
    }
    const item = {};
    if (typeof raw.url === "string" && raw.url !== "") item.url = raw.url;
    if (typeof raw.b64_json === "string" && raw.b64_json !== "") item.b64_json = raw.b64_json;
    if (typeof raw.size === "string" && raw.size !== "") item.size = raw.size;
    if (item.url || item.b64_json) items.push(item);
  }
  return items;
}

export function sniffImageFormat(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return null;
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) return "png";
  if (buffer[0] === 0xff && buffer[1] === 0xd8) return "jpeg";
  if (buffer.subarray(0, 4).toString("ascii") === "RIFF" && buffer.subarray(8, 12).toString("ascii") === "WEBP") {
    return "webp";
  }
  const head = buffer.subarray(0, 6).toString("ascii");
  if (head === "GIF87a" || head === "GIF89a") return "gif";
  if (buffer[0] === 0x42 && buffer[1] === 0x4d) return "bmp";
  return null;
}

export function formatFromContentType(contentType) {
  const mime = String(contentType || "").toLowerCase().split(";")[0].trim();
  if (mime === "image/png") return "png";
  if (mime === "image/jpeg" || mime === "image/jpg") return "jpeg";
  if (mime === "image/webp") return "webp";
  if (mime === "image/gif") return "gif";
  if (mime === "image/bmp") return "bmp";
  return null;
}

export function extensionForFormat(format) {
  if (format === "jpeg") return "jpg";
  if (format === "png" || format === "webp" || format === "gif" || format === "bmp") return format;
  return format || "bin";
}

export function jsonSafe(value) {
  return JSON.parse(
    JSON.stringify(value, (_key, inner) => (typeof inner === "bigint" ? inner.toString() : inner)),
  );
}
