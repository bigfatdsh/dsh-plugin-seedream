// Dependency-free image header probing used for local reference preflight.
// Reads only the in-memory Buffer; never decodes pixels or touches the network.

const MIME_BY_FORMAT = Object.freeze({
  png: "image/png",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  bmp: "image/bmp",
  tiff: "image/tiff",
  heic: "image/heic",
});

export const SUPPORTED_IMAGE_FORMATS = Object.freeze(Object.keys(MIME_BY_FORMAT));

export function mimeForFormat(format) {
  return MIME_BY_FORMAT[format] ?? null;
}

function ascii(buffer, start, end) {
  return buffer.subarray(start, end).toString("ascii");
}

function pngHasTransparencyChunk(buffer) {
  let offset = 8;
  while (offset + 8 <= buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = ascii(buffer, offset + 4, offset + 8);
    if (type === "tRNS") return true;
    if (type === "IEND") break;
    offset += 12 + length;
    if (offset <= 0) break;
  }
  return false;
}

function jpegDimensions(buffer) {
  let offset = 2;
  while (offset + 4 <= buffer.length) {
    if (buffer[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    let marker = buffer[offset + 1];
    while (marker === 0xff) {
      offset += 1;
      marker = buffer[offset + 1];
    }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      offset += 2;
      continue;
    }
    if (marker === 0xd9 || marker === 0xda) break; // EOI / start of scan: no SOF found
    if (offset + 4 > buffer.length) break;
    const length = buffer.readUInt16BE(offset + 2);
    if (length < 2) break;
    const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isSof && offset + 9 <= buffer.length) {
      return { height: buffer.readUInt16BE(offset + 5), width: buffer.readUInt16BE(offset + 7) };
    }
    offset += 2 + length;
  }
  return null;
}

function webpDimensions(buffer) {
  if (buffer.length < 30) return null;
  const chunk = ascii(buffer, 12, 16);
  if (chunk === "VP8 ") {
    return {
      width: buffer.readUInt16LE(26) & 0x3fff,
      height: buffer.readUInt16LE(28) & 0x3fff,
    };
  }
  if (chunk === "VP8L") {
    const bits = buffer.readUInt32LE(21);
    return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
  }
  if (chunk === "VP8X") {
    return { width: 1 + buffer.readUIntLE(24, 3), height: 1 + buffer.readUIntLE(27, 3) };
  }
  return null;
}

/**
 * @param {Buffer} buffer
 * @returns {{format: string, width: number|null, height: number|null, hasAlpha: boolean|null}|null}
 */
export function probeImage(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return null;

  // PNG: 89 50 4E 47 0D 0A 1A 0A, IHDR width/height at bytes 16..23.
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) {
    if (buffer.length < 33 || ascii(buffer, 12, 16) !== "IHDR") return null;
    const colorType = buffer[25];
    return {
      format: "png",
      width: buffer.readUInt32BE(16),
      height: buffer.readUInt32BE(20),
      hasAlpha: colorType === 4 || colorType === 6 || pngHasTransparencyChunk(buffer),
    };
  }

  // GIF87a / GIF89a: logical screen width/height are little-endian at 6..9.
  const head6 = ascii(buffer, 0, 6);
  if (head6 === "GIF87a" || head6 === "GIF89a") {
    return { format: "gif", width: buffer.readUInt16LE(6), height: buffer.readUInt16LE(8), hasAlpha: null };
  }

  // BMP: "BM", width/height are signed 32-bit little-endian at 18..25.
  if (buffer[0] === 0x42 && buffer[1] === 0x4d && buffer.length >= 26) {
    return {
      format: "bmp",
      width: Math.abs(buffer.readInt32LE(18)),
      height: Math.abs(buffer.readInt32LE(22)),
      hasAlpha: null,
    };
  }

  // WebP: RIFF....WEBP
  if (ascii(buffer, 0, 4) === "RIFF" && ascii(buffer, 8, 12) === "WEBP") {
    const dims = webpDimensions(buffer);
    return { format: "webp", width: dims?.width ?? null, height: dims?.height ?? null, hasAlpha: null };
  }

  // JPEG: FF D8, scan for a Start-Of-Frame marker.
  if (buffer[0] === 0xff && buffer[1] === 0xd8) {
    const dims = jpegDimensions(buffer);
    return { format: "jpeg", width: dims?.width ?? null, height: dims?.height ?? null, hasAlpha: false };
  }

  // TIFF (II*\0 or MM\0*): dimensions are not parsed, but the format is known.
  if (
    (buffer[0] === 0x49 && buffer[1] === 0x49 && buffer[2] === 0x2a && buffer[3] === 0x00) ||
    (buffer[0] === 0x4d && buffer[1] === 0x4d && buffer[2] === 0x00 && buffer[3] === 0x2a)
  ) {
    return { format: "tiff", width: null, height: null, hasAlpha: null };
  }

  // HEIC/HEIF: ISO-BMFF "ftyp" box with a HEIF brand.
  if (buffer.length >= 12 && ascii(buffer, 4, 8) === "ftyp") {
    const brand = ascii(buffer, 8, 12);
    if (["heic", "heix", "hevc", "hevx", "mif1", "msf1"].includes(brand)) {
      return { format: "heic", width: null, height: null, hasAlpha: null };
    }
  }

  return null;
}
