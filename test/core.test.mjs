import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_MODEL,
  MODEL_SPECS,
  buildPayload,
  estimateCost,
  extensionForFormat,
  extractImageItems,
  findModelSpec,
  formatFromContentType,
  isSecureBaseUrl,
  parseKeyFile,
  pixelsForSize,
  redactPayload,
  resolveReferenceImage,
  resolveReferenceImages,
  sniffImageFormat,
} from "../lib/core.js";
import { probeImage } from "../lib/image-info.js";

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAAUUlEQVR42u3PMQ0AMAgAMJhChCERMVPBQdI6aFZPXPbiOAEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAYF9Hy/VAjhVP88fAAAAAElFTkSuQmCC",
  "base64",
);

function pngWithSize(width, height) {
  const buffer = Buffer.from(PNG.subarray(0, 33));
  buffer.writeUInt32BE(width, 16);
  buffer.writeUInt32BE(height, 20);
  return buffer;
}

const config = {
  model: DEFAULT_MODEL,
  defaultSize: "2K",
  defaultResponseFormat: "url",
  defaultWatermark: false,
  optimizePrompt: false,
  maxRefImages: 14,
};

test("default model is the account's current Seedream 5.5 and payload is a plain single 2K request", () => {
  assert.equal(DEFAULT_MODEL, "doubao-seedream-5-5-261028");
  const { payload, plan, spec } = buildPayload({ prompt: "一只在窗台的橘猫" }, config);
  assert.deepEqual(payload, {
    model: DEFAULT_MODEL,
    prompt: "一只在窗台的橘猫",
    size: "2K",
    response_format: "url",
    watermark: false,
  });
  assert.equal(spec.label, "Seedream 5.5");
  assert.equal(plan.maxImages, 1);
  assert.equal(plan.cost.minCny, 0.23);
  assert.equal(plan.cost.maxCny, 0.23);
  assert.equal(plan.cost.exact, true);
});

test("prompt is required and trimmed", () => {
  assert.throws(() => buildPayload({ prompt: "   " }, config), /prompt 不能为空/);
  assert.equal(buildPayload({ prompt: " hi " }, config).payload.prompt, "hi");
});

test("one reference image is a string, several are an array", () => {
  const one = buildPayload({ prompt: "edit", images: ["https://x/1.png"] }, config).payload;
  assert.equal(one.image, "https://x/1.png");
  assert.equal(one.sequential_image_generation, undefined);
  const two = buildPayload({ prompt: "edit", images: ["https://x/1.png", "https://x/2.png"] }, config).payload;
  assert.deepEqual(two.image, ["https://x/1.png", "https://x/2.png"]);
});

test("Seedream 4.0 is the only grouped-generation model in the built-in table", () => {
  assert.throws(
    () => buildPayload({ prompt: "x", max_images: 3 }, config),
    /不支持组图生成.*仅 Seedream 4.0 支持/,
  );
  const four = "doubao-seedream-4-0-20260415";
  const { payload, plan } = buildPayload(
    { prompt: "四格漫画", model: four, images: ["u1", "u2"], max_images: 3, size: "2K" },
    config,
  );
  assert.equal(payload.sequential_image_generation, "auto");
  assert.deepEqual(payload.sequential_image_generation_options, { max_images: 3 });
  assert.equal(plan.imageCount, 2);
  assert.equal(plan.maxImages, 3);
  assert.equal(plan.cost.minCny, 0.2);
  assert.equal(plan.cost.maxCny, 0.6);
  assert.equal(plan.cost.exact, false);
  // same spec under its older snapshot id
  assert.equal(findModelSpec("doubao-seedream-4-0-250828").label, "Seedream 4.0");
});

test("reference and group limits are enforced locally", () => {
  const eleven = Array.from({ length: 11 }, (_, i) => `u${i}`);
  assert.throws(() => buildPayload({ prompt: "x", images: eleven }, config), /参考图数量超限/);
  const fifteen = Array.from({ length: 15 }, (_, i) => `u${i}`);
  assert.throws(
    () => buildPayload({ prompt: "x", model: "doubao-seedream-4-0-20260415", images: fifteen }, config),
    /参考图数量超限/,
  );

  const four = "doubao-seedream-4-0-20260415";
  assert.throws(
    () => buildPayload({ prompt: "x", model: four, images: ["a", "b", "c", "d"], max_images: 12 }, config),
    /组图总数超限/,
  );
  assert.throws(() => buildPayload({ prompt: "x", model: four, max_images: 16 }, config), /1-15/);
  assert.throws(() => buildPayload({ prompt: "x", model: four, max_images: 0 }, config), /1-15/);
  assert.throws(() => buildPayload({ prompt: "x", model: four, max_images: 1.5 }, config), /1-15/);
});

test("optimize_prompt and output_format follow the current model matrix", () => {
  const five = buildPayload({ prompt: "x", optimize_prompt: true, output_format: "png" }, config);
  assert.deepEqual(five.payload.optimize_prompt_options, { mode: "standard" });
  assert.equal(five.payload.output_format, "png");

  const four = "doubao-seedream-4-0-20260415";
  assert.deepEqual(
    buildPayload({ prompt: "x", model: four, optimize_prompt: true }, config).payload.optimize_prompt_options,
    { mode: "standard" },
  );
  assert.throws(() => buildPayload({ prompt: "x", model: four, output_format: "png" }, config), /不支持 output_format/);
});

test("background: 5.5 supports transparent text-to-image, 5.0 needs PNG and one alpha image", () => {
  const five = buildPayload({ prompt: "透明背景的图标", background: "transparent" }, config);
  assert.equal(five.payload.background, "transparent");
  // Seedream 5.5 already defaults to PNG, so output_format can stay omitted.
  assert.equal(five.payload.output_format, undefined);
  assert.equal(findModelSpec(DEFAULT_MODEL).defaultOutputFormat, "png");

  const flash = "doubao-seedream-5-0-flash-260915";
  const autoPng = buildPayload({ prompt: "x", model: flash, background: "transparent" }, config);
  assert.equal(autoPng.payload.output_format, "png");
  assert.match(autoPng.warnings.join(""), /已自动设置 output_format=png/);
  assert.throws(
    () => buildPayload({ prompt: "x", model: flash, background: "transparent", images: ["a", "b"] }, config),
    /仅支持 1 张带 alpha 通道的参考图/,
  );
  const withOne = buildPayload(
    { prompt: "x", model: flash, background: "transparent", images: ["a"] },
    config,
  );
  assert.match(withOne.warnings.join(""), /alpha 通道/);
  assert.throws(() => buildPayload({ prompt: "x", model: flash, background: "auto" }, config), /不支持 background=auto/);
  assert.throws(
    () => buildPayload({ prompt: "x", model: "doubao-seedream-4-0-20260415", background: "transparent" }, config),
    /不支持 background=transparent/,
  );
  assert.throws(() => buildPayload({ prompt: "x", background: "hologram" }, config), /只能是 auto/);
});

test("size presets and pixel bounds follow the current model spec", () => {
  assert.equal(buildPayload({ prompt: "x", size: "1.5k" }, config).payload.size, "1.5K");
  assert.equal(buildPayload({ prompt: "x", size: "2048 X 2048" }, config).payload.size, "2048x2048");
  assert.equal(buildPayload({ prompt: "x", size: "2880x2880" }, config).payload.size, "2880x2880");
  assert.throws(() => buildPayload({ prompt: "x", size: "4K" }, config), /仅支持 1K \/ 1.5K \/ 2K/);
  assert.throws(() => buildPayload({ prompt: "x", size: "800x800" }, config), /总像素范围/);
  assert.throws(() => buildPayload({ prompt: "x", size: "16384x256" }, config), /宽高比/);
  assert.throws(() => buildPayload({ prompt: "x", size: "big" }, config), /无法识别/);

  const pro = "doubao-seedream-5-0-pro-260628";
  assert.equal(buildPayload({ prompt: "x", model: pro, size: "2048x2048" }, config).payload.size, "2048x2048");
  assert.throws(() => buildPayload({ prompt: "x", model: pro, size: "2880x2880" }, config), /总像素范围/);

  const four = "doubao-seedream-4-0-20260415";
  assert.equal(buildPayload({ prompt: "x", model: four, size: "4K" }, config).payload.size, "4K");
  assert.equal(buildPayload({ prompt: "x", model: four, size: "1280x720" }, config).payload.size, "1280x720");
  assert.throws(() => buildPayload({ prompt: "x", model: four, size: "800x600" }, config), /总像素范围/);
  assert.throws(() => buildPayload({ prompt: "x", model: four, size: "32768x512" }, config), /宽高比/);
});

test("retired or unknown model ids pass through with a warning", () => {
  const built = buildPayload(
    { prompt: "x", model: "doubao-seedream-4-5-251128", output_format: "png", size: "4K" },
    config,
  );
  assert.equal(built.plan.knownModel, false);
  assert.equal(built.payload.output_format, "png");
  assert.equal(built.payload.size, "4K");
  assert.equal(built.plan.cost, null);
  assert.match(built.warnings.join(""), /不在内置能力表/);
  assert.ok(Object.keys(MODEL_SPECS).includes("doubao-seedream-5-5-261028"));
  assert.ok(!Object.keys(MODEL_SPECS).includes("doubao-seedream-4-5-251128"));
});

test("model ids are canonicalized before being sent to Ark", () => {
  const built = buildPayload({ prompt: "x", model: "DOUBAO-SEEDREAM-5-5-261028" }, config);
  assert.equal(built.plan.knownModel, true);
  assert.equal(built.payload.model, "doubao-seedream-5-5-261028");
  assert.equal(built.plan.model, "doubao-seedream-5-5-261028");
});

test("baseUrl must be https except for localhost probes", () => {
  assert.equal(isSecureBaseUrl("https://ark.cn-beijing.volces.com/api/v3"), true);
  assert.equal(isSecureBaseUrl("http://localhost:8080/api/v3"), true);
  assert.equal(isSecureBaseUrl("http://127.0.0.1:8080"), true);
  assert.equal(isSecureBaseUrl("http://ark.cn-beijing.volces.com/api/v3"), false);
  assert.equal(isSecureBaseUrl("ftp://example.com"), false);
  assert.equal(isSecureBaseUrl("not a url"), false);
});

test("cost estimate uses size tiers and input image pricing", () => {
  const spec = findModelSpec("doubao-seedream-5-5-261028");
  assert.equal(pixelsForSize("2K"), 2048 * 2048);
  assert.equal(pixelsForSize("1024x768"), 786432);
  assert.equal(pixelsForSize("bogus"), null);

  assert.equal(estimateCost(spec, { maxImages: 1, imageCount: 0, size: "1.5K" }).minCny, 0.13);
  assert.equal(estimateCost(spec, { maxImages: 1, imageCount: 0, size: "2K" }).minCny, 0.23);
  const withInputs = estimateCost(spec, { maxImages: 1, imageCount: 2, size: "1024x1024" });
  assert.equal(withInputs.minCny, 0.23); // 0.13 + 2 * 0.05
  assert.equal(estimateCost(findModelSpec("doubao-seedream-5-0-flash-260915"), { size: "2K" }).minCny, 0.12);
  const pro = estimateCost(findModelSpec("doubao-seedream-5-0-pro-260628"), { maxImages: 2, imageCount: 3, size: "2K" });
  assert.equal(pro.minCny, 0.64);
  assert.equal(pro.maxCny, 1.24);
  assert.equal(pro.approximate, true);
  assert.equal(pro.exact, false);
  const big = estimateCost(spec, { maxImages: 1, size: "2880x2880" });
  assert.equal(big.approximate, true);
  assert.equal(big.exact, false);
  assert.match(big.note, /超过已知报价档/);
});

test("payload redaction hides base64 bodies but keeps URLs", () => {
  const built = buildPayload(
    {
      prompt: "x",
      images: [`data:image/png;base64,${"A".repeat(200)}`, "https://example.com/a.png"],
    },
    config,
  );
  const redacted = redactPayload(built.payload);
  assert.equal(redacted.image[0], "data:image/png;base64,<omitted 200 chars>");
  assert.equal(redacted.image[1], "https://example.com/a.png");
  // the original payload is untouched
  assert.match(built.payload.image[0], /A{200}/);
});

test("local reference images become data URIs; missing/oversized/odd files fail", async () => {
  const dir = await mkdtemp(join(tmpdir(), "seedream-core-"));
  const pngPath = join(dir, "ref.png");
  await writeFile(pngPath, PNG);
  const resolved = await resolveReferenceImage(pngPath);
  assert.equal(resolved.source, "file");
  assert.equal(resolved.bytes, PNG.length);
  assert.match(resolved.value, /^data:image\/png;base64,/);

  const passthrough = await resolveReferenceImage("https://example.com/a.png");
  assert.equal(passthrough.source, "url");
  assert.equal(passthrough.value, "https://example.com/a.png");

  await assert.rejects(() => resolveReferenceImage(join(dir, "missing.png")), /找不到参考图文件/);
  await assert.rejects(() => resolveReferenceImage(pngPath, { maxBytes: 5 }), /超过大小上限/);

  const txtPath = join(dir, "note.txt");
  await writeFile(txtPath, "hello");
  await assert.rejects(() => resolveReferenceImage(txtPath), /不支持的参考图/);

  const many = await resolveReferenceImages([pngPath, "https://example.com/a.png"]);
  assert.equal(many.length, 2);
  assert.equal(many[1].source, "url");
  assert.deepEqual(await resolveReferenceImages(undefined), []);
});

test("image header probing reads dimensions for PNG/JPEG/GIF/WebP", () => {
  assert.deepEqual(probeImage(PNG), { format: "png", width: 64, height: 64, hasAlpha: false });

  const jpeg = Buffer.alloc(16);
  jpeg.set([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x01, 0x2c, 0x02, 0x80], 0);
  assert.deepEqual(probeImage(jpeg), { format: "jpeg", width: 640, height: 300, hasAlpha: false });

  const gif = Buffer.alloc(16);
  gif.write("GIF89a", 0, "ascii");
  gif.writeUInt16LE(320, 6);
  gif.writeUInt16LE(200, 8);
  assert.equal(probeImage(gif).format, "gif");
  assert.equal(probeImage(gif).width, 320);
  assert.equal(probeImage(gif).height, 200);

  const webp = Buffer.alloc(36);
  webp.write("RIFF", 0, "ascii");
  webp.write("WEBP", 8, "ascii");
  webp.write("VP8X", 12, "ascii");
  webp.writeUIntLE(1600 - 1, 24, 3);
  webp.writeUIntLE(900 - 1, 27, 3);
  assert.equal(probeImage(webp).format, "webp");
  assert.equal(probeImage(webp).width, 1600);
  assert.equal(probeImage(webp).height, 900);

  assert.equal(probeImage(Buffer.from("not an image at all")), null);
});

test("local reference preflight rejects invalid dimensions and sniffs real content, not the extension", async () => {
  const dir = await mkdtemp(join(tmpdir(), "seedream-preflight-"));
  const good = join(dir, "good.png");
  await writeFile(good, PNG);
  assert.equal((await resolveReferenceImage(good)).width, 64);

  const tooSmall = join(dir, "tiny.png");
  await writeFile(tooSmall, pngWithSize(1000, 10));
  await assert.rejects(() => resolveReferenceImage(tooSmall), /尺寸不合规/);

  const wide = join(dir, "wide.png");
  await writeFile(wide, pngWithSize(1000, 20000));
  await assert.rejects(() => resolveReferenceImage(wide), /宽高比不合规/);

  const huge = join(dir, "huge.png");
  await writeFile(huge, pngWithSize(5000, 8000));
  await assert.rejects(() => resolveReferenceImage(huge), /总像素不合规/);

  const mislabeled = join(dir, "photo.jpg");
  await writeFile(mislabeled, PNG);
  const probed = await resolveReferenceImage(mislabeled);
  assert.equal(probed.mime, "image/png");
  assert.match(probed.value, /^data:image\/png;base64,/);
});

test("base64 data-URI reference images get the same preflight as local files", async () => {
  const good = `data:image/png;base64,${PNG.toString("base64")}`;
  const resolved = await resolveReferenceImage(good);
  assert.equal(resolved.source, "data");
  assert.equal(resolved.width, 64);
  assert.equal(resolved.height, 64);
  assert.equal(resolved.mime, "image/png");

  const tiny = `data:image/png;base64,${pngWithSize(10, 10).toString("base64")}`;
  await assert.rejects(() => resolveReferenceImage(tiny), /尺寸不合规/);
  await assert.rejects(() => resolveReferenceImage("data:image/png,abc"), /base64/);
  await assert.rejects(() => resolveReferenceImage("data:image/png;base64,AAAA"), /无法识别/);
});

test("key file parsing accepts a raw line, KEY=value, quotes and comments", () => {
  assert.equal(parseKeyFile("ark-abc123\n"), "ark-abc123");
  assert.equal(parseKeyFile("# comment\nARK_API_KEY='ark-xyz'\n"), "ark-xyz");
  assert.equal(parseKeyFile('OTHER=x\nARK_API_KEY="ark-1"\n'), "ark-1");
  assert.equal(parseKeyFile("   "), "");
});

test("response item extraction keeps partial errors and image bytes sniffing works", () => {
  const items = extractImageItems({
    data: [
      { url: "https://cdn/1.png", size: "2048x2048" },
      { error: { code: "OutputImageSensitiveContentDetected", message: "blocked" } },
      { b64_json: PNG.toString("base64"), size: "1024x1024" },
      {},
    ],
  });
  assert.equal(items.length, 3);
  assert.equal(items[0].url, "https://cdn/1.png");
  assert.equal(items[1].error.message, "blocked");
  assert.ok(items[2].b64_json);

  assert.equal(sniffImageFormat(PNG), "png");
  assert.equal(sniffImageFormat(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0])), "jpeg");
  assert.equal(sniffImageFormat(Buffer.from("not an image at all")), null);
  assert.equal(formatFromContentType("image/png; charset=binary"), "png");
  assert.equal(formatFromContentType("image/jpeg"), "jpeg");
  assert.equal(formatFromContentType("text/plain"), null);
  assert.equal(extensionForFormat("jpeg"), "jpg");
  assert.equal(extensionForFormat("png"), "png");
});
