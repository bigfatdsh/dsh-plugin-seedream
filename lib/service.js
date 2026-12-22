// Network, file persistence and diagnostics for the Seedream plugin.
// Kept free of Harness imports so tests can drive it through an injected fetch.

import { randomBytes } from "node:crypto";
import { mkdir, readFile, readdir, rename, unlink, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  CN_BASE_URL,
  DEFAULT_MODEL,
  MAX_REF_IMAGE_BYTES,
  SeedreamError,
  USER_AGENT,
  buildPayload,
  expandHome,
  extensionForFormat,
  extractImageItems,
  findModelSpec,
  findProjectRoot,
  isSecureBaseUrl,
  listModelSpecs,
  redactPayload,
  resolveApiKey,
  resolveReferenceImages,
  sniffImageFormat,
} from "./core.js";

const TASK_ID_PATTERN = /^[A-Za-z0-9._-]+$/;

function positiveInt(value, fallback) {
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

function clampInt(value, fallback, min, max) {
  const number = Number(value);
  if (!Number.isInteger(number)) return fallback;
  return Math.min(max, Math.max(min, number));
}

function nowStamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, "0");
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

function newTaskId(date = new Date()) {
  return `sr-${nowStamp(date)}-${randomBytes(4).toString("hex")}`;
}

function truncate(text, max) {
  const value = String(text ?? "");
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

function withTimeout(signal, timeoutMs) {
  const controller = new AbortController();
  let timedOut = false;
  const timeoutError = new Error(`请求超时（${timeoutMs}ms）`);
  timeoutError.name = "TimeoutError";
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(timeoutError);
  }, timeoutMs);
  if (typeof timer.unref === "function") timer.unref();
  const onAbort = () => controller.abort(signal.reason);
  if (signal) {
    if (signal.aborted) controller.abort(signal.reason);
    else signal.addEventListener("abort", onAbort, { once: true });
  }
  return {
    signal: controller.signal,
    didTimeout: () => timedOut,
    cleanup() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    },
  };
}

function parseErrorBody(text) {
  let body;
  try {
    body = text ? JSON.parse(text) : undefined;
  } catch {
    body = undefined;
  }
  const error = body?.error;
  return {
    code: typeof error?.code === "string" ? error.code : typeof body?.code === "string" ? body.code : undefined,
    message:
      typeof error?.message === "string"
        ? error.message
        : typeof body?.message === "string"
          ? body.message
          : typeof body?.error === "string"
            ? body.error
            : String(text || "").slice(0, 600),
    body,
  };
}

function requestIdOf(response) {
  const headers = response?.headers;
  if (!headers || typeof headers.get !== "function") return undefined;
  return headers.get("x-request-id") ?? headers.get("x-tt-logid") ?? headers.get("x-client-request-id") ?? undefined;
}

async function writeRecord(file, record) {
  const temporary = `${file}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(temporary, JSON.stringify(record, null, 2), "utf8");
  await rename(temporary, file);
}

export function createSeedreamService({ config, logger = console, fetchFn } = {}) {
  if (!config || typeof config !== "object") throw new Error("seedream: missing config");
  const run = fetchFn ?? globalThis.fetch;
  if (typeof run !== "function") throw new Error("seedream: 当前运行时没有 fetch（需要 Node >= 18）");
  const baseUrl = String(config.baseUrl || CN_BASE_URL).replace(/\/+$/, "");
  const requestTimeoutMs = positiveInt(config.requestTimeoutMs, 240000);
  const downloadTimeoutMs = positiveInt(config.downloadTimeoutMs, 120000);
  const maxDownloadBytes = positiveInt(config.maxDownloadBytes, 100 * 1024 * 1024);
  const maxRefImageBytes = positiveInt(config.maxRefImageBytes, MAX_REF_IMAGE_BYTES);
  const userAgent = USER_AGENT;

  async function projectRoot(cwd) {
    return findProjectRoot(cwd || process.cwd());
  }

  function taskRootFor(root) {
    return resolve(root, expandHome(config.taskDir || ".seedream/tasks"));
  }

  function outputRootFor(root) {
    return resolve(root, expandHome(config.outputDir || "output/seedream"));
  }

  // Unlike the initial "submitting" write, later record writes must never mask
  // the real outcome (an API error or an already-generated image).
  async function persistRecord(file, record) {
    try {
      await writeRecord(file, record);
      return null;
    } catch (error) {
      const message = String(error?.message ?? error);
      logger?.warn?.(`seedream: 无法写入任务记录 ${file}: ${message}`);
      return message;
    }
  }

  async function prepare(args, root) {
    const refs = await resolveReferenceImages(args.images, {
      cwd: root,
      maxBytes: maxRefImageBytes,
    });
    const built = buildPayload({ ...args, images: refs.map((ref) => ref.value) }, config);
    return {
      ...built,
      refs: refs.map((ref) => ({
        source: ref.source,
        path: ref.path,
        bytes: ref.bytes,
        mime: ref.mime,
        format: ref.format,
        width: ref.width,
        height: ref.height,
      })),
    };
  }

  // ------------------------------------------------------------- preview

  async function preview(args = {}, { cwd } = {}) {
    const root = await projectRoot(cwd);
    const built = await prepare(args, root);
    const keyInfo = await resolveApiKey(config);
    return {
      dryRun: true,
      endpoint: `${baseUrl}/images/generations`,
      transport: "synchronous",
      model: built.model,
      label: built.plan.label,
      knownModel: built.plan.knownModel,
      request: redactPayload(built.payload),
      media: built.refs,
      plan: built.plan,
      cost: built.plan.cost,
      warnings: built.warnings,
      apiKey: { configured: Boolean(keyInfo.key), source: keyInfo.key ? keyInfo.source : undefined },
      notes: [
        "preview 只做本地校验：不发送网络请求、不扣费。",
        "真实生成请调用 seedream_generate（同样的参数，去掉或保持 dry_run=false）。",
      ],
    };
  }

  // --------------------------------------------------------------- generation

  async function fetchAndSave(url, { outDir, index, signal }) {
    const timeout = withTimeout(signal, downloadTimeoutMs);
    try {
      let response;
      try {
        response = await run(url, {
          method: "GET",
          headers: { "User-Agent": userAgent, Accept: "image/*" },
          signal: timeout.signal,
        });
      } catch (error) {
        throw new Error(`下载失败：${String(error?.message ?? error)}`);
      }
      if (!response.ok) throw new Error(`下载失败：HTTP ${response.status}`);
      const contentType = response.headers?.get?.("content-type") ?? "";
      const contentLength = Number(response.headers?.get?.("content-length") ?? NaN);
      if (Number.isFinite(contentLength) && contentLength > maxDownloadBytes) {
        throw new Error(`图片超过下载大小上限（content-length: ${contentLength} > ${maxDownloadBytes} 字节）`);
      }
      const buffer = Buffer.from(await response.arrayBuffer());
      if (buffer.length === 0) throw new Error("下载的图片为空");
      if (buffer.length > maxDownloadBytes) {
        throw new Error(`图片超过下载大小上限（${buffer.length} > ${maxDownloadBytes} 字节）`);
      }
      const format = sniffImageFormat(buffer);
      if (!format) {
        throw new Error(`下载内容不是可识别的图片（content-type: ${contentType || "unknown"}，${buffer.length} bytes）`);
      }
      await mkdir(outDir, { recursive: true });
      const path = resolve(outDir, `image-${String(index).padStart(2, "0")}.${extensionForFormat(format)}`);
      await writeFile(path, buffer);
      return { path, bytes: buffer.length, format };
    } finally {
      timeout.cleanup();
    }
  }

  async function generate(args = {}, { cwd, signal } = {}) {
    if (args.dry_run === true) return preview(args, { cwd });
    const root = await projectRoot(cwd);
    const built = await prepare(args, root);
    const { payload, plan, model, spec, warnings } = built;
    const keyInfo = await resolveApiKey(config);
    if (!keyInfo.key) {
      throw new SeedreamError(
        `找不到火山方舟 API Key：环境变量 ${config.apiKeyEnv || "ARK_API_KEY"} 为空，且 ${keyInfo.file ?? config.apiKeyFile} 中没有可用 Key。`,
        { code: "SEEDREAM_NO_KEY" },
      );
    }

    const taskId = newTaskId();
    const taskRoot = taskRootFor(root);
    const outputRoot = outputRootFor(root);
    const taskFile = resolve(taskRoot, `${taskId}.json`);
    const outDir = resolve(outputRoot, taskId);
    await mkdir(taskRoot, { recursive: true });

    const record = {
      taskId,
      createdAt: new Date().toISOString(),
      status: "submitting",
      model,
      label: spec?.label ?? null,
      size: plan.size ?? null,
      maxImages: plan.maxImages,
      watermark: plan.watermark,
      prompt: payload.prompt,
      request: redactPayload(payload),
      media: built.refs,
      cost: plan.cost,
      warnings: [...warnings],
      cwd: root,
      outputDir: outDir,
      outputs: [],
    };
    await writeRecord(taskFile, record);

    // The Ark image endpoint is synchronous: a timeout means the outcome is
    // unknown (the request may have been billed), so the plugin never retries.
    // The timer covers both the response headers and reading the body.
    const timeout = withTimeout(signal, requestTimeoutMs);
    let response;
    let text = "";
    try {
      try {
        response = await run(`${baseUrl}/images/generations`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${keyInfo.key}`,
            "Content-Type": "application/json",
            Accept: "application/json",
            "User-Agent": userAgent,
          },
          body: JSON.stringify(payload),
          signal: timeout.signal,
        });
      } catch (error) {
        const cancelled = Boolean(signal?.aborted);
        const timedOut = !cancelled && (timeout.didTimeout() || error?.name === "TimeoutError" || error?.name === "AbortError");
        const message = cancelled
          ? "请求已取消"
          : timedOut
            ? `请求超时（${requestTimeoutMs}ms）`
            : `网络错误：${String(error?.message ?? error)}`;
        record.status = "unknown";
        record.error = {
          code: "SEEDREAM_UNKNOWN_OUTCOME",
          message,
          hint: "同步接口没有可查询的任务状态。请求可能已到达并计费；插件不会自动重试，请先查看方舟账单/控制台，再决定是否重新调用。",
        };
        record.finishedAt = new Date().toISOString();
        await persistRecord(taskFile, record);
        throw new SeedreamError(
          `Seedream 生图${message}。任务 ${taskId} 已记为 unknown：请求可能已计费，插件未自动重试。`,
          { code: "SEEDREAM_UNKNOWN_OUTCOME", details: { taskId, taskFile } },
        );
      }

      try {
        text = await response.text();
      } catch (error) {
        const cancelled = Boolean(signal?.aborted);
        const timedOut = !cancelled && (timeout.didTimeout() || error?.name === "TimeoutError" || error?.name === "AbortError");
        const message = cancelled
          ? "响应读取被取消"
          : timedOut
            ? `响应读取超时（${requestTimeoutMs}ms）`
            : `读取响应失败：${String(error?.message ?? error)}`;
        record.status = "unknown";
        record.error = {
          code: "SEEDREAM_UNKNOWN_OUTCOME",
          message,
          hint: "生成可能已经成功并计费，请先看方舟账单再决定是否重发。",
        };
        record.finishedAt = new Date().toISOString();
        await persistRecord(taskFile, record);
        throw new SeedreamError(`Seedream 生图${message}（任务 ${taskId}）。`, {
          code: "SEEDREAM_UNKNOWN_OUTCOME",
          details: { taskId, taskFile },
        });
      }
    } finally {
      timeout.cleanup();
    }

    let json;
    let jsonParsed = true;
    try {
      json = text.trim() === "" ? {} : JSON.parse(text);
    } catch {
      jsonParsed = false;
      json = undefined;
    }

    if (!response.ok || (jsonParsed && json?.error)) {
      const parsed = parseErrorBody(text);
      const requestId = requestIdOf(response);
      const notActivated =
        response.status === 404 && /has not activated|not activated|未开通|未激活/i.test(parsed.message || "");
      const message = `Seedream API 失败：HTTP ${response.status}${parsed.message ? ` — ${parsed.message}` : ""}`;
      record.status = "failed";
      record.error = {
        code: parsed.code ?? "SEEDREAM_API_ERROR",
        message: parsed.message || `HTTP ${response.status}`,
        httpStatus: response.status,
        requestId,
      };
      if (notActivated) {
        record.error.hint =
          "该模型虽然在 /models 列表里，但当前账号尚未开通（/models 可见 ≠ 已开通）。请到火山方舟控制台开通该模型，或改用已开通的模型。";
      }
      record.finishedAt = new Date().toISOString();
      await persistRecord(taskFile, record);
      throw new SeedreamError(message + (notActivated ? `\n提示：${record.error.hint}` : ""), {
        code: notActivated ? "SEEDREAM_MODEL_NOT_ACTIVATED" : "SEEDREAM_API_ERROR",
        status: response.status,
        requestId,
        details: { taskId, taskFile, apiCode: parsed.code },
      });
    }

    if (!jsonParsed) {
      record.status = "unknown";
      record.error = {
        code: "SEEDREAM_UNKNOWN_OUTCOME",
        message: `响应不是 JSON：${text.slice(0, 200)}`,
        hint: "HTTP 200 但响应不可解析；请先核对账单，不要直接重发。",
      };
      record.finishedAt = new Date().toISOString();
      await persistRecord(taskFile, record);
      throw new SeedreamError(`Seedream 返回了非 JSON 响应（HTTP ${response.status}，任务 ${taskId}）。`, {
        code: "SEEDREAM_UNKNOWN_OUTCOME",
        details: { taskId, taskFile },
      });
    }

    const items = extractImageItems(json);
    record.usage = json?.usage ?? null;
    record.responseModel = json?.model ?? null;
    record.requestId = requestIdOf(response);

    if (items.length === 0) {
      record.status = "failed";
      record.error = {
        code: "SEEDREAM_EMPTY_RESPONSE",
        message: "方舟返回成功，但 data 里没有任何图片。",
      };
      record.finishedAt = new Date().toISOString();
      await persistRecord(taskFile, record);
      throw new SeedreamError(`Seedream 生成失败：${record.error.message}（任务 ${taskId}）`, {
        code: "SEEDREAM_EMPTY_RESPONSE",
        details: { taskId, taskFile },
      });
    }

    // Downloads run concurrently; numbering and record order stay in item order.
    const outcomes = await Promise.all(
      items.map(async (item, i) => {
        if (item.error) {
          return { kind: "itemError", itemError: { index: i + 1, code: item.error.code, message: item.error.message } };
        }
        try {
          if (item.b64_json) {
            const buffer = Buffer.from(item.b64_json, "base64");
            if (buffer.length === 0) throw new Error("b64_json 解码为空");
            const format = sniffImageFormat(buffer);
            if (!format) throw new Error("b64_json 解码后不是可识别的图片数据");
            return {
              kind: "output",
              output: {
                fileName: `image-${String(i + 1).padStart(2, "0")}.${extensionForFormat(format)}`,
                buffer,
                bytes: buffer.length,
                format,
                size: item.size ?? null,
                source: "b64_json",
              },
            };
          }
          if (item.url) {
            if (config.autoDownload === false) {
              return {
                kind: "output",
                output: { url: item.url, size: item.size ?? null, downloaded: false, source: "url" },
              };
            }
            try {
              const saved = await fetchAndSave(item.url, {
                outDir,
                index: i + 1,
                signal,
              });
              return {
                kind: "output",
                output: { ...saved, size: item.size ?? null, downloaded: true, source: "url" },
              };
            } catch (error) {
              return {
                kind: "output",
                output: {
                  url: item.url,
                  size: item.size ?? null,
                  downloaded: false,
                  downloadError: String(error?.message ?? error),
                  source: "url",
                },
              };
            }
          }
          return { kind: "itemError", itemError: { index: i + 1, code: "SEEDREAM_EMPTY_ITEM", message: "空图片项" } };
        } catch (error) {
          return {
            kind: "itemError",
            itemError: { index: i + 1, code: "SEEDREAM_SAVE_ERROR", message: String(error?.message ?? error) },
          };
        }
      }),
    );

    const outputs = [];
    const itemErrors = [];
    let outputIndex = 0;
    for (const outcome of outcomes) {
      if (outcome.kind === "itemError") {
        itemErrors.push(outcome.itemError);
        continue;
      }
      outputIndex += 1;
      const entry = outcome.output;
      if (entry.buffer) {
        await mkdir(outDir, { recursive: true });
        const path = resolve(outDir, entry.fileName);
        await writeFile(path, entry.buffer);
        outputs.push({
          index: outputIndex,
          path,
          bytes: entry.bytes,
          format: entry.format,
          size: entry.size,
          source: entry.source,
        });
      } else {
        outputs.push({ index: outputIndex, ...entry });
      }
    }

    record.outputs = outputs;
    record.itemErrors = itemErrors;
    record.finishedAt = new Date().toISOString();

    if (outputs.length === 0) {
      record.status = "failed";
      record.error = {
        code: "SEEDREAM_NO_IMAGE",
        message: itemErrors.map((entry) => entry.message).filter(Boolean).join("; ") || "方舟响应里没有可用的图片。",
      };
      await persistRecord(taskFile, record);
      throw new SeedreamError(`Seedream 生成失败：${record.error.message}（任务 ${taskId}）`, {
        code: "SEEDREAM_NO_IMAGE",
        details: { taskId, taskFile },
      });
    }

    record.status = "succeeded";
    const recordWriteError = await persistRecord(taskFile, record);

    const extraWarnings = [...warnings];
    if (recordWriteError) {
      extraWarnings.push(`图片已生成并保存，但任务记录写入失败（${recordWriteError}）；taskFile 可能不存在。`);
    }
    if (itemErrors.length > 0) extraWarnings.push(`有 ${itemErrors.length} 张图片生成失败（见 itemErrors）。`);
    const undownloaded = outputs.filter((entry) => entry.downloadError);
    if (undownloaded.length > 0) {
      extraWarnings.push(`有 ${undownloaded.length} 张图片下载失败，outputs 里保留了 24 小时有效的远程 URL。`);
    }

    return {
      status: "succeeded",
      taskId,
      taskFile,
      model,
      label: plan.label,
      size: plan.size ?? "default",
      requestedImages: plan.maxImages,
      imageCount: outputs.length,
      downloadedCount: outputs.filter((entry) => entry.path).length,
      outputs: outputs.map((entry) => ({
        index: entry.index,
        path: entry.path,
        url: entry.url,
        bytes: entry.bytes,
        format: entry.format,
        size: entry.size,
        downloaded: Boolean(entry.path),
        downloadError: entry.downloadError,
      })),
      itemErrors,
      usage: record.usage,
      cost: plan.cost,
      warnings: extraWarnings,
      notes: [
        "outputs[].path 是已下载到本机的图片绝对路径，可直接查看或继续编辑。",
        "response_format=url 时远程 URL 只有短期有效期（约 24 小时）；下载失败时请及时重试下载或重新生成。",
        "这是同步接口：没有 taskId 可轮询，任务记录见 taskFile。",
      ],
    };
  }

  // ---------------------------------------------------------------- doctor

  async function doctor({ cwd, signal } = {}) {
    const checks = [];
    const actions = [];
    let liveImageModels = null;
    const root = await projectRoot(cwd);
    const taskRoot = taskRootFor(root);
    const outputRoot = outputRootFor(root);
    const model = config.model || DEFAULT_MODEL;
    const spec = findModelSpec(model);

    const modelCheck = {
      id: "config-model",
      ok: Boolean(spec),
      level: spec ? "ok" : "warn",
      detail: spec
        ? `${model} → ${spec.label}；参考图上限 ${spec.maxRefImages} 张；${spec.sequential ? "支持组图" : "仅单图"}；定价：${spec.pricing ? spec.pricing.note : "未收录，以方舟账单为准"}`
        : `模型 ${model} 不在内置能力表里：参数会尽量透传，能力与计费由方舟判断。`,
      fix: spec ? undefined : "确认是新的 Seedream Model ID 或接入点 ep-... 可继续；否则改成内置模型。",
    };
    checks.push(modelCheck);
    if (!spec) actions.push(`当前模型 ${model} 未收录：请用 seedream_preview 检查请求，真实调用前确认方舟已开通。`);

    if (!isSecureBaseUrl(baseUrl)) {
      checks.push({
        id: "config-base-url",
        ok: false,
        level: "error",
        detail: `baseUrl 必须是 https URL（仅 localhost / 127.0.0.1 允许 http），收到 ${config.baseUrl}；明文 http 会泄露 Bearer Key。`,
        fix: "把 baseUrl 改成 https://ark.cn-beijing.volces.com/api/v3（或其他 Ark 区域 https 端点）。",
      });
      actions.push("修正 baseUrl 后重跑 seedream_doctor。");
    }

    const keyInfo = await resolveApiKey(config);
    const envName = config.apiKeyEnv || "ARK_API_KEY";
    const keyCheck = {
      id: "api-key",
      ok: Boolean(keyInfo.key),
      level: keyInfo.key ? "ok" : "error",
      detail: keyInfo.key
        ? `已找到（来源：${keyInfo.source}）`
        : `未找到可用的 Key：环境变量 ${envName} 为空，文件 ${keyInfo.file ?? config.apiKeyFile} 不可用${keyInfo.error ? `（${keyInfo.error}）` : ""}`,
      fix: keyInfo.key
        ? undefined
        : `把方舟 API Key 写入 ${config.apiKeyFile || "~/.dsh/secrets/ark-api-key"}（一行，chmod 600），或设置环境变量 ${envName}。`,
    };
    checks.push(keyCheck);
    if (!keyInfo.key) actions.push(`设置 API Key 后重跑 seedream_doctor；preview 不需要 Key。`);

    if (keyInfo.key) {
      const probe = withTimeout(signal, 20000);
      try {
        const response = await run(`${baseUrl}/models`, {
          method: "GET",
          headers: { Authorization: `Bearer ${keyInfo.key}`, Accept: "application/json", "User-Agent": userAgent },
          signal: probe.signal,
        });
        const text = await response.text().catch(() => "");
        if (response.status === 404) {
          checks.push({
            id: "ark-endpoint",
            ok: false,
            level: "warn",
            detail: "GET /models 返回 404：该端点可能未对当前账号暴露，无法据此判断 Key 有效性。可先用 seedream_preview 校验，再真实生成一张确认。",
          });
        } else if (!response.ok) {
          const parsed = parseErrorBody(text);
          checks.push({
            id: "ark-endpoint",
            ok: false,
            level: "error",
            detail: `GET /models 失败：HTTP ${response.status}${parsed.message ? ` — ${parsed.message}` : ""}`,
            fix: "检查 API Key 是否有效、是否在方舟开通了图片模型，以及 baseUrl 是否正确。",
          });
          actions.push("修复 API Key / 模型开通状态后重跑 seedream_doctor。");
        } else {
          let list = [];
          try {
            const body = JSON.parse(text);
            list = Array.isArray(body?.data) ? body.data : Array.isArray(body?.items) ? body.items : [];
          } catch {
            list = [];
          }
          const isEndpointId = String(model).startsWith("ep-");
          const found = list.some((entry) => entry?.id === model || entry?.name === model);
          liveImageModels = list
            .filter(
              (entry) =>
                entry?.domain === "ImageGeneration" ||
                (Array.isArray(entry?.task_type) && entry.task_type.includes("text_to_image")) ||
                (Array.isArray(entry?.modalities?.output_modalities) &&
                  entry.modalities.output_modalities.includes("image")),
            )
            .map((entry) => entry?.id ?? entry?.name)
            .filter(Boolean);
          const check = {
            id: "ark-endpoint",
            ok: true,
            level: "ok",
            detail:
              `GET /models 可达，返回 ${list.length} 个模型` +
              (liveImageModels.length > 0 ? `（图片模型 ${liveImageModels.length} 个：${liveImageModels.join("、")}）` : "") +
              `${found ? `，包含 ${model}` : ""}。` +
              "注意：/models 可见 ≠ 账号已开通；未开通时真实调用会返回 HTTP 404 not activated。",
          };
          if (list.length > 0 && !found && !isEndpointId) {
            check.level = "warn";
            check.detail = `GET /models 可达（${list.length} 个模型），但列表里没有 ${model}；可能只是未列出，需真实调用确认，或在方舟控制台确认已开通。`;
            actions.push(`在方舟控制台确认已开通模型 ${model}，或换成实际 Model ID / Endpoint ID。`);
          }
          checks.push(check);
        }
      } catch (error) {
        const cancelled = Boolean(signal?.aborted);
        const message = cancelled
          ? "探测被取消"
          : probe.didTimeout() || error?.name === "TimeoutError" || error?.name === "AbortError"
            ? "GET /models 超时（20000ms）"
            : `GET /models 网络错误：${String(error?.message ?? error)}`;
        checks.push({
          id: "ark-endpoint",
          ok: false,
          level: "error",
          detail: message,
          fix: "检查网络与代理，确认能访问 baseUrl。",
        });
        actions.push("恢复网络后重跑 seedream_doctor。");
      } finally {
        probe.cleanup();
      }
    }

    for (const [id, dir, label] of [
      ["output-dir", outputRoot, "outputDir"],
      ["task-dir", taskRoot, "taskDir"],
    ]) {
      try {
        await mkdir(dir, { recursive: true });
        const probeFile = resolve(dir, `.seedream-write-test-${process.pid}-${randomBytes(3).toString("hex")}`);
        await writeFile(probeFile, "ok", "utf8");
        await unlink(probeFile);
        checks.push({ id, ok: true, level: "ok", detail: dir });
      } catch (error) {
        checks.push({
          id,
          ok: false,
          level: "error",
          detail: `${dir}：${String(error?.message ?? error)}`,
          fix: `检查目录权限，或修改配置里的 ${label}。`,
        });
        actions.push(`让 ${dir} 可写后重跑 seedream_doctor。`);
      }
    }

    return {
      ok: !checks.some((check) => check.level === "error"),
      model,
      baseUrl,
      endpoint: `${baseUrl}/images/generations`,
      checks,
      actions,
      knownModels: listModelSpecs().map((row) => row.id),
      liveImageModels,
      defaultModel: DEFAULT_MODEL,
      cwd: root,
      outputDir: outputRoot,
      taskDir: taskRoot,
    };
  }

  // ---------------------------------------------------------------- tasks

  async function listTasks(args = {}, { cwd } = {}) {
    const root = await projectRoot(cwd);
    const taskRoot = taskRootFor(root);
    const staleAfterMs = requestTimeoutMs + downloadTimeoutMs + 90000;
    const settle = (record) => {
      if (record?.status !== "submitting") return record;
      const created = Date.parse(record.createdAt ?? "");
      if (!Number.isFinite(created) || Date.now() - created <= staleAfterMs) return record;
      return {
        ...record,
        status: "unknown",
        stale: true,
        error: {
          code: "SEEDREAM_UNKNOWN_OUTCOME",
          message: "任务在提交阶段中断（进程退出或工具超时），没有记录到结果。",
          hint: "请求可能已到达方舟并计费；请先查看方舟账单，不要直接重发。",
        },
      };
    };
    if (args.taskId !== undefined && args.taskId !== null && String(args.taskId).trim() !== "") {
      const id = String(args.taskId).trim();
      if (!TASK_ID_PATTERN.test(id)) {
        throw new SeedreamError("taskId 只能包含字母、数字、点、下划线和短横线。", { code: "SEEDREAM_INVALID_ARGUMENT" });
      }
      const taskFile = resolve(taskRoot, `${id}.json`);
      try {
        const record = settle(JSON.parse(await readFile(taskFile, "utf8")));
        return { status: "found", task: record, taskFile };
      } catch (error) {
        if (error?.code === "ENOENT") return { status: "not_found", taskId: id, taskDir: taskRoot };
        throw error;
      }
    }

    let files = [];
    try {
      files = await readdir(taskRoot);
    } catch {
      files = [];
    }
    const records = [];
    for (const file of files) {
      if (!file.endsWith(".json")) continue;
      try {
        const record = JSON.parse(await readFile(resolve(taskRoot, file), "utf8"));
        if (record?.taskId) records.push(settle(record));
      } catch {
        /* skip corrupt records */
      }
    }
    records.sort((a, b) => String(b.createdAt ?? "").localeCompare(String(a.createdAt ?? "")));
    const limit = clampInt(args.limit, 10, 1, 100);
    const rows = records.slice(0, limit).map((record) => ({
      taskId: record.taskId,
      status: record.status,
      createdAt: record.createdAt,
      finishedAt: record.finishedAt,
      model: record.model,
      size: record.size ?? null,
      maxImages: record.maxImages ?? 1,
      imageCount: Array.isArray(record.outputs) ? record.outputs.length : 0,
      prompt: truncate(record.prompt, 80),
      outputs: (record.outputs ?? []).map((entry) => entry.path ?? entry.url).filter(Boolean),
      cost: record.cost ?? null,
      error: record.error?.message ?? null,
    }));
    return { count: records.length, shown: rows.length, taskDir: taskRoot, tasks: rows };
  }

  return {
    preview,
    generate,
    doctor,
    listTasks,
    close() {},
  };
}

export { newTaskId, nowStamp, parseErrorBody, withTimeout };
