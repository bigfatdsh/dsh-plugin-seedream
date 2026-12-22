import test from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_MODEL, SeedreamError } from "../lib/core.js";
import { createSeedreamService } from "../lib/service.js";

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAAUUlEQVR42u3PMQ0AMAgAMJhChCERMVPBQdI6aFZPXPbiOAEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAYF9Hy/VAjhVP88fAAAAAElFTkSuQmCC",
  "base64",
);

const KEY = "test-key-do-not-leak";

async function fixture(overrides = {}) {
  const dir = await mkdtemp(join(tmpdir(), "seedream-service-"));
  const keyFile = join(dir, "ark-api-key");
  await writeFile(keyFile, `${KEY}\n`, "utf8");
  const config = {
    enabled: true,
    apiKeyEnv: "SEEDREAM_TEST_KEY_ENV_UNSET_XYZ",
    apiKeyFile: keyFile,
    baseUrl: "https://ark.test/api/v3",
    model: DEFAULT_MODEL,
    defaultSize: "2K",
    defaultResponseFormat: "url",
    defaultWatermark: false,
    optimizePrompt: false,
    outputDir: join(dir, "output", "seedream"),
    taskDir: join(dir, "tasks"),
    autoDownload: true,
    requestTimeoutMs: 5000,
    downloadTimeoutMs: 5000,
    maxRefImages: 10,
    maxRefImageBytes: 1048576,
    ...overrides,
  };
  return { dir, keyFile, config };
}

function jsonResponse(body, { status = 200, headers = {} } = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function apiUrl(config) {
  return `${config.baseUrl}/images/generations`;
}

test("generate: sync url response is downloaded and recorded; key never reaches the CDN", async () => {
  const { dir, config } = await fixture();
  const calls = [];
  const fetchFn = async (url, init = {}) => {
    const target = String(url);
    calls.push({ target, init });
    if (target === apiUrl(config)) {
      return jsonResponse(
        {
          model: DEFAULT_MODEL,
          created: 1,
          data: [{ url: "https://cdn.test/img-1.png", size: "2048x2048" }],
          usage: { generated_images: 1 },
        },
        { headers: { "x-request-id": "req-123" } },
      );
    }
    if (target === "https://cdn.test/img-1.png") {
      return new Response(PNG, { status: 200, headers: { "content-type": "image/png" } });
    }
    throw new Error(`unexpected fetch: ${target}`);
  };
  const service = createSeedreamService({ config, fetchFn });
  const result = await service.generate({ prompt: "橘猫" }, { cwd: dir });

  assert.equal(result.status, "succeeded");
  assert.equal(result.imageCount, 1);
  assert.equal(result.downloadedCount, 1);
  assert.equal(result.outputs[0].downloaded, true);
  assert.equal(result.outputs[0].format, "png");
  assert.ok(result.outputs[0].path.startsWith(join(dir, "output", "seedream")));

  const saved = await readFile(result.outputs[0].path);
  assert.deepEqual(saved, PNG);

  assert.equal(calls.length, 2);
  assert.equal(calls[0].init.method, "POST");
  assert.equal(calls[0].init.headers.Authorization, `Bearer ${KEY}`);
  assert.equal(calls[1].init.headers.Authorization, undefined);
  const sent = JSON.parse(calls[0].init.body);
  assert.deepEqual(sent, {
    model: DEFAULT_MODEL,
    prompt: "橘猫",
    size: "2K",
    response_format: "url",
    watermark: false,
  });

  const record = JSON.parse(await readFile(result.taskFile, "utf8"));
  assert.equal(record.status, "succeeded");
  assert.equal(record.outputs.length, 1);
  assert.equal(record.requestId, "req-123");
  assert.equal(record.usage.generated_images, 1);
  assert.ok(record.createdAt);
  assert.ok(record.finishedAt);
  assert.ok(!JSON.stringify(record).includes(KEY));
});

test("generate: b64_json responses are decoded and saved without a download call", async () => {
  const { dir, config } = await fixture();
  let calls = 0;
  const fetchFn = async () => {
    calls += 1;
    return jsonResponse({
      model: DEFAULT_MODEL,
      data: [{ b64_json: PNG.toString("base64"), size: "2048x2048" }],
    });
  };
  const service = createSeedreamService({ config, fetchFn });
  const result = await service.generate(
    { prompt: "x", response_format: "b64_json" },
    { cwd: dir },
  );
  assert.equal(calls, 1);
  assert.equal(result.status, "succeeded");
  assert.equal(result.outputs[0].format, "png");
  assert.equal(result.outputs[0].downloaded, true);
  assert.deepEqual(await readFile(result.outputs[0].path), PNG);
});

test("generate: Ark error becomes a SeedreamError, a failed record and no retry", async () => {
  const { dir, config } = await fixture();
  let calls = 0;
  const fetchFn = async () => {
    calls += 1;
    return jsonResponse(
      { error: { code: "InvalidParameter", message: "size is invalid", param: "size" } },
      { status: 400, headers: { "x-request-id": "req-400" } },
    );
  };
  const service = createSeedreamService({ config, fetchFn });
  await assert.rejects(
    () => service.generate({ prompt: "x" }, { cwd: dir }),
    (error) => {
      assert.ok(error instanceof SeedreamError);
      assert.equal(error.code, "SEEDREAM_API_ERROR");
      assert.equal(error.status, 400);
      assert.equal(error.requestId, "req-400");
      assert.match(error.message, /HTTP 400/);
      assert.match(error.message, /size is invalid/);
      assert.ok(error.details.taskFile);
      return true;
    },
  );
  assert.equal(calls, 1);
  const list = await createSeedreamService({ config, fetchFn }).listTasks({}, { cwd: dir });
  assert.equal(list.count, 1);
  assert.equal(list.tasks[0].status, "failed");
  assert.match(list.tasks[0].error, /size is invalid/);
});

test("generate: timeout or network failure is recorded as unknown and never retried", async () => {
  const { dir, config } = await fixture({ requestTimeoutMs: 50 });
  let calls = 0;
  const fetchFn = async () => {
    calls += 1;
    await new Promise((_, reject) => {
      const error = new Error("The operation was aborted due to timeout");
      error.name = "TimeoutError";
      reject(error);
    });
  };
  const service = createSeedreamService({ config, fetchFn });
  await assert.rejects(
    () => service.generate({ prompt: "x" }, { cwd: dir }),
    (error) => {
      assert.equal(error.code, "SEEDREAM_UNKNOWN_OUTCOME");
      assert.match(error.message, /unknown/);
      return true;
    },
  );
  assert.equal(calls, 1);
  const list = await service.listTasks({}, { cwd: dir });
  assert.equal(list.tasks[0].status, "unknown");
  assert.equal(list.tasks[0].error.length > 0, true);
});

test("generate: partial failure keeps successful images and reports itemErrors", async () => {
  const { dir, config } = await fixture();
  const fetchFn = async (url) => {
    const target = String(url);
    if (target === apiUrl(config)) {
      return jsonResponse({
        model: DEFAULT_MODEL,
        data: [
          { url: "https://cdn.test/ok.png", size: "2048x2048" },
          { error: { code: "OutputImageSensitiveContentDetected", message: "blocked by moderation" } },
        ],
      });
    }
    if (target === "https://cdn.test/ok.png") {
      return new Response(PNG, { status: 200, headers: { "content-type": "image/png" } });
    }
    throw new Error(`unexpected fetch: ${target}`);
  };
  const service = createSeedreamService({ config, fetchFn });
  const result = await service.generate(
    { prompt: "x", model: "doubao-seedream-4-0-20260415", max_images: 2 },
    { cwd: dir },
  );
  assert.equal(result.status, "succeeded");
  assert.equal(result.imageCount, 1);
  assert.equal(result.itemErrors.length, 1);
  assert.equal(result.itemErrors[0].message, "blocked by moderation");
  assert.ok(result.warnings.some((line) => line.includes("1 张图片生成失败")));
});

test("generate: a failed download falls back to the remote URL with a warning", async () => {
  const { dir, config } = await fixture();
  const fetchFn = async (url) => {
    const target = String(url);
    if (target === apiUrl(config)) {
      return jsonResponse({ data: [{ url: "https://cdn.test/gone.png", size: "2048x2048" }] });
    }
    return new Response("nope", { status: 500 });
  };
  const service = createSeedreamService({ config, fetchFn });
  const result = await service.generate({ prompt: "x" }, { cwd: dir });
  assert.equal(result.status, "succeeded");
  assert.equal(result.outputs[0].downloaded, false);
  assert.equal(result.outputs[0].url, "https://cdn.test/gone.png");
  assert.match(result.outputs[0].downloadError, /HTTP 500/);
  assert.equal(result.downloadedCount, 0);
});

test("preview: no network, redacted payload, cost and key source", async () => {
  const { dir, keyFile, config } = await fixture();
  await writeFile(join(dir, "ref.png"), PNG);
  let calls = 0;
  const fetchFn = async () => {
    calls += 1;
    throw new Error("preview must not fetch");
  };
  const service = createSeedreamService({ config, fetchFn });
  const result = await service.preview(
    { prompt: "把图1改成水彩", images: [join(dir, "ref.png")], size: "2K" },
    { cwd: dir },
  );
  assert.equal(calls, 0);
  assert.equal(result.dryRun, true);
  assert.equal(result.model, DEFAULT_MODEL);
  assert.equal(result.cost.maxCny, 0.28); // 0.23 output + 0.05 for one input image
  assert.equal(
    result.request.image,
    `data:image/png;base64,<omitted ${PNG.toString("base64").length} chars>`,
  );
  assert.equal(result.media[0].source, "file");
  assert.equal(result.media[0].bytes, PNG.length);
  assert.equal(result.media[0].width, 64);
  assert.equal(result.media[0].height, 64);
  assert.equal(result.apiKey.configured, true);
  assert.equal(result.apiKey.source, `file:${keyFile}`);
  assert.ok(!JSON.stringify(result).includes(KEY));
});

test("generate with dry_run=true returns the preview without calling the API", async () => {
  const { dir, config } = await fixture();
  let calls = 0;
  const service = createSeedreamService({
    config,
    fetchFn: async () => {
      calls += 1;
      throw new Error("should not fetch");
    },
  });
  const result = await service.generate({ prompt: "x", dry_run: true }, { cwd: dir });
  assert.equal(calls, 0);
  assert.equal(result.dryRun, true);
});

test("generate: missing key aborts before any network call", async () => {
  const { dir, config } = await fixture({ apiKeyFile: "/nonexistent/ark-api-key-nope" });
  let calls = 0;
  const service = createSeedreamService({
    config,
    fetchFn: async () => {
      calls += 1;
      throw new Error("should not fetch");
    },
  });
  await assert.rejects(
    () => service.generate({ prompt: "x" }, { cwd: dir }),
    (error) => error.code === "SEEDREAM_NO_KEY",
  );
  assert.equal(calls, 0);
});

test("doctor: reports key source, /models reachability, model and writable dirs without leaking the key", async () => {
  const { dir, config } = await fixture();
  const fetchFn = async (url, init = {}) => {
    assert.equal(String(url), `${config.baseUrl}/models`);
    assert.equal(init.headers.Authorization, `Bearer ${KEY}`);
    return jsonResponse({ data: [{ id: DEFAULT_MODEL }] });
  };
  const service = createSeedreamService({ config, fetchFn });
  const result = await service.doctor({ cwd: dir });
  assert.equal(result.ok, true);
  const byId = Object.fromEntries(result.checks.map((check) => [check.id, check]));
  assert.equal(byId["api-key"].ok, true);
  assert.equal(byId["ark-endpoint"].ok, true);
  assert.equal(byId["config-model"].ok, true);
  assert.equal(byId["output-dir"].ok, true);
  assert.equal(byId["task-dir"].ok, true);
  assert.ok(result.knownModels.includes(DEFAULT_MODEL));
  assert.ok(!JSON.stringify(result).includes(KEY));
  assert.ok((await stat(join(dir, "output", "seedream"))).isDirectory());
});

test("doctor: a 404 /models is inconclusive, not a hard failure", async () => {
  const { dir, config } = await fixture();
  const service = createSeedreamService({
    config,
    fetchFn: async () => new Response("not found", { status: 404 }),
  });
  const result = await service.doctor({ cwd: dir });
  const endpoint = result.checks.find((check) => check.id === "ark-endpoint");
  assert.equal(endpoint.level, "warn");
  assert.equal(result.ok, true);
});

test("tasks: list newest first, read one by id, handle missing ids", async () => {
  const { dir, config } = await fixture();
  const fetchFn = async (url) => {
    const target = String(url);
    if (target === apiUrl(config)) {
      return jsonResponse({ data: [{ b64_json: PNG.toString("base64"), size: "2048x2048" }] });
    }
    throw new Error(`unexpected fetch: ${target}`);
  };
  const service = createSeedreamService({ config, fetchFn });
  const first = await service.generate({ prompt: "first" }, { cwd: dir });
  const listed = await service.listTasks({}, { cwd: dir });
  assert.equal(listed.count, 1);
  assert.equal(listed.tasks[0].taskId, first.taskId);
  assert.equal(listed.tasks[0].imageCount, 1);
  assert.equal(listed.tasks[0].outputs.length, 1);

  const detailed = await service.listTasks({ taskId: first.taskId }, { cwd: dir });
  assert.equal(detailed.status, "found");
  assert.equal(detailed.task.prompt, "first");

  const missing = await service.listTasks({ taskId: "sr-nope" }, { cwd: dir });
  assert.equal(missing.status, "not_found");

  await assert.rejects(() => service.listTasks({ taskId: "../escape" }, { cwd: dir }), /taskId/);
});

test("generate: an HTML error page returned with HTTP 200 is not saved as an image", async () => {
  const { dir, config } = await fixture();
  const fetchFn = async (url) => {
    const target = String(url);
    if (target === apiUrl(config)) {
      return jsonResponse({ data: [{ url: "https://cdn.test/fake.png", size: "2048x2048" }] });
    }
    return new Response("<html><body>gateway error</body></html>", {
      status: 200,
      headers: { "content-type": "text/html" },
    });
  };
  const service = createSeedreamService({ config, fetchFn });
  const result = await service.generate({ prompt: "x" }, { cwd: dir });
  assert.equal(result.status, "succeeded");
  assert.equal(result.outputs[0].downloaded, false);
  assert.match(result.outputs[0].downloadError, /不是可识别的图片/);
  assert.equal(result.outputs[0].path, undefined);
  assert.equal(result.downloadedCount, 0);
  const taskDirs = await readdir(join(dir, "output", "seedream")).catch(() => []);
  assert.equal(taskDirs.length, 0);
});

test("generate: HTTP 404 'has not activated the model' gets a dedicated code and hint", async () => {
  const { dir, config } = await fixture();
  const fetchFn = async () =>
    jsonResponse(
      {
        error: {
          code: "ModelNotOpen",
          message:
            "Your account 123 has not activated the model doubao-seedream-5-0-flash-260915. Please activate the model service in the Ark Console.",
        },
      },
      { status: 404 },
    );
  const service = createSeedreamService({ config, fetchFn });
  await assert.rejects(
    () => service.generate({ prompt: "x", model: "doubao-seedream-5-0-flash-260915" }, { cwd: dir }),
    (error) => {
      assert.equal(error.code, "SEEDREAM_MODEL_NOT_ACTIVATED");
      assert.equal(error.status, 404);
      assert.match(error.message, /尚未开通/);
      return true;
    },
  );
  const list = await service.listTasks({}, { cwd: dir });
  assert.equal(list.tasks[0].status, "failed");
  assert.match(list.tasks[0].error, /not activated/);
});

test("doctor: lists live image models and notes that listing is not activation", async () => {
  const { dir, config } = await fixture();
  const fetchFn = async () =>
    jsonResponse({
      data: [
        { id: DEFAULT_MODEL, domain: "ImageGeneration", task_type: ["text_to_image", "image_to_image"] },
        { id: "deepseek-v4", domain: "LLM" },
        { id: "doubao-seedream-5-0-flash-260915", domain: "ImageGeneration" },
      ],
    });
  const service = createSeedreamService({ config, fetchFn });
  const result = await service.doctor({ cwd: dir });
  assert.deepEqual(result.liveImageModels, [DEFAULT_MODEL, "doubao-seedream-5-0-flash-260915"]);
  const endpoint = result.checks.find((check) => check.id === "ark-endpoint");
  assert.match(endpoint.detail, /图片模型 2 个/);
  assert.match(endpoint.detail, /可见 ≠ 账号已开通/);
});

test("doctor: an existing read-only directory is reported as not writable", async () => {
  const { dir, config } = await fixture();
  const readonly = join(dir, "readonly-output");
  await mkdir(readonly, { recursive: true });
  await chmod(readonly, 0o555);
  const service = createSeedreamService({
    config: { ...config, outputDir: readonly },
    fetchFn: async () => jsonResponse({ data: [] }),
  });
  try {
    const result = await service.doctor({ cwd: dir });
    const check = result.checks.find((entry) => entry.id === "output-dir");
    assert.equal(check.ok, false);
    assert.equal(check.level, "error");
    assert.equal(result.ok, false);
  } finally {
    await chmod(readonly, 0o755);
  }
});

test("tasks: an old interrupted 'submitting' record is surfaced as unknown/stale", async () => {
  const { dir, config } = await fixture();
  const taskRoot = join(dir, "tasks");
  await mkdir(taskRoot, { recursive: true });
  const old = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  await writeFile(
    join(taskRoot, "sr-old.json"),
    JSON.stringify({ taskId: "sr-old", createdAt: old, status: "submitting", prompt: "p", model: DEFAULT_MODEL }),
    "utf8",
  );
  const service = createSeedreamService({
    config,
    fetchFn: async () => {
      throw new Error("should not fetch");
    },
  });
  const list = await service.listTasks({}, { cwd: dir });
  assert.equal(list.tasks[0].status, "unknown");
  assert.match(list.tasks[0].error, /中断/);
  const one = await service.listTasks({ taskId: "sr-old" }, { cwd: dir });
  assert.equal(one.task.status, "unknown");
  assert.equal(one.task.stale, true);
});

test("generate: downloads above maxDownloadBytes fall back to the remote URL", async () => {
  const { dir, config } = await fixture({ maxDownloadBytes: 10 });
  const fetchFn = async (url) => {
    const target = String(url);
    if (target === apiUrl(config)) return jsonResponse({ data: [{ url: "https://cdn.test/big.png" }] });
    return new Response(PNG, { status: 200, headers: { "content-type": "image/png" } });
  };
  const service = createSeedreamService({ config, fetchFn });
  const result = await service.generate({ prompt: "x" }, { cwd: dir });
  assert.equal(result.status, "succeeded");
  assert.equal(result.outputs[0].downloaded, false);
  assert.match(result.outputs[0].downloadError, /下载大小上限/);
});

test("generate: an error object on HTTP 200 is treated as a failed call", async () => {
  const { dir, config } = await fixture();
  const fetchFn = async () =>
    jsonResponse({ error: { code: "SensitiveContentDetected", message: "blocked by moderation" } });
  const service = createSeedreamService({ config, fetchFn });
  await assert.rejects(
    () => service.generate({ prompt: "x" }, { cwd: dir }),
    (error) => {
      assert.equal(error.code, "SEEDREAM_API_ERROR");
      assert.equal(error.status, 200);
      assert.match(error.message, /blocked by moderation/);
      return true;
    },
  );
  const list = await service.listTasks({}, { cwd: dir });
  assert.equal(list.tasks[0].status, "failed");
});
