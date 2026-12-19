/**
 * Zero-dependency PNG & XWD image codecs + perceptual/pixel equivalence metrics
 * (PSNR, SSIM, MAE, pixel match %, channel stats, and amplified diff PNG generation).
 */

import zlib from 'node:zlib';

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

// Standard IEEE 802.3 CRC32 table for PNG chunks
const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  CRC_TABLE[n] = c >>> 0;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/**
 * Decodes an 8-bit RGB (colorType=2) or RGBA (colorType=6) non-interlaced PNG into packed RGB Uint8Array.
 */
export function decodePng(buf) {
  if (!Buffer.isBuffer(buf)) buf = Buffer.from(buf);
  if (buf.length < 8 || !buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new Error('Invalid PNG signature');
  }

  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  const idatChunks = [];

  let off = 8;
  let sawIhdr = false;
  while (off + 8 <= buf.length) {
    const len = buf.readUInt32BE(off);
    if (len > buf.length - (off + 12)) {
      throw new Error('Truncated or overflowing PNG chunk length');
    }
    const type = buf.subarray(off + 4, off + 8).toString('ascii');
    const dataStart = off + 8;
    const dataEnd = dataStart + len;
    const expectedCrc = buf.readUInt32BE(dataEnd);
    const actualCrc = crc32(buf.subarray(off + 4, dataEnd));
    if (actualCrc !== expectedCrc) {
      throw new Error(`PNG chunk CRC32 mismatch in ${type}: expected 0x${expectedCrc.toString(16)}, got 0x${actualCrc.toString(16)}`);
    }

    if (type === 'IHDR') {
      if (len !== 13) throw new Error(`Invalid PNG IHDR length: ${len} (expected 13)`);
      sawIhdr = true;
      width = buf.readUInt32BE(dataStart);
      height = buf.readUInt32BE(dataStart + 4);
      bitDepth = buf[dataStart + 8];
      colorType = buf[dataStart + 9];
      const interlace = buf[dataStart + 12];
      if (bitDepth !== 8) throw new Error(`Unsupported PNG bit depth: ${bitDepth}`);
      if (colorType !== 2 && colorType !== 6) {
        throw new Error(`Unsupported PNG color type: ${colorType}`);
      }
      if (interlace !== 0) throw new Error('Interlaced PNGs are not supported');
    } else if (type === 'IDAT') {
      idatChunks.push(buf.subarray(dataStart, dataEnd));
    } else if (type === 'IEND') {
      break;
    }
    off = dataEnd + 4;
  }

  if (!sawIhdr || width <= 0 || height <= 0) throw new Error('Missing or invalid PNG IHDR');

  const channels = colorType === 6 ? 4 : 3;
  const stride = width * channels;
  const raw = zlib.inflateSync(Buffer.concat(idatChunks));
  const expectedLen = (stride + 1) * height;
  if (raw.length < expectedLen) {
    throw new Error(`Decompressed PNG too short: ${raw.length} < ${expectedLen}`);
  }

  const recon = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const srcRow = y * (stride + 1) + 1;
    const dstRow = y * stride;
    const prevRow = (y - 1) * stride;

    for (let x = 0; x < stride; x++) {
      const val = raw[srcRow + x];
      const a = x >= channels ? recon[dstRow + x - channels] : 0;
      const b = y > 0 ? recon[prevRow + x] : 0;
      const c = (x >= channels && y > 0) ? recon[prevRow + x - channels] : 0;

      let out;
      switch (filter) {
        case 0: out = val; break;
        case 1: out = (val + a) & 0xff; break;
        case 2: out = (val + b) & 0xff; break;
        case 3: out = (val + ((a + b) >> 1)) & 0xff; break;
        case 4: out = (val + paethPredictor(a, b, c)) & 0xff; break;
        default: throw new Error(`Unknown PNG filter type: ${filter}`);
      }
      recon[dstRow + x] = out;
    }
  }

  if (channels === 3) {
    return { width, height, rgb: recon };
  }

  const rgb = new Uint8Array(width * height * 3);
  for (let i = 0, s = 0, d = 0; i < width * height; i++, s += 4, d += 3) {
    rgb[d] = recon[s];
    rgb[d + 1] = recon[s + 1];
    rgb[d + 2] = recon[s + 2];
  }
  return { width, height, rgb };
}

/**
 * Encodes a packed RGB Uint8Array into a valid PNG Buffer.
 */
export function encodePng(width, height, rgb) {
  const stride = width * 3;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    const dst = y * (stride + 1);
    raw[dst] = 0; // Filter type 0 (None)
    raw.set(rgb.subarray(y * stride, (y + 1) * stride), dst + 1);
  }
  const idatData = zlib.deflateSync(raw, { level: 6 });

  const makeChunk = (type, data) => {
    const typeBuf = Buffer.from(type, 'ascii');
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32BE(data.length, 0);
    const crcInput = Buffer.concat([typeBuf, data]);
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(crcInput), 0);
    return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
  };

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // color type: Truecolor RGB
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  return Buffer.concat([
    PNG_SIGNATURE,
    makeChunk('IHDR', ihdr),
    makeChunk('IDAT', idatData),
    makeChunk('IEND', Buffer.alloc(0)),
  ]);
}

/**
 * Decodes Xvfb's memory-mapped XWD framebuffer (`Xvfb_screen0`, 24/32-bit TrueColor) into packed RGB.
 */
export function decodeXwd(buf) {
  if (!Buffer.isBuffer(buf)) buf = Buffer.from(buf);
  if (buf.length < 100) throw new Error('Invalid XWD buffer');

  const headerSize = buf.readUInt32BE(0);
  if (headerSize < 100 || headerSize > buf.length) {
    throw new Error(`Invalid XWD header size: ${headerSize}`);
  }
  const fileVersion = buf.readUInt32BE(4);
  if (fileVersion !== 7) throw new Error(`Unsupported XWD version: ${fileVersion}`);

  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  if (width <= 0 || height <= 0) {
    throw new Error(`Invalid XWD dimensions: ${width}x${height}`);
  }
  const byteOrder = buf.readUInt32BE(28); // 0 = LSBFirst (BGRA on x86_64), 1 = MSBFirst
  const bpp = buf.readUInt32BE(44);
  const bytesPerLine = buf.readUInt32BE(48);
  const redMask = buf.readUInt32BE(56);
  const greenMask = buf.readUInt32BE(60);
  const blueMask = buf.readUInt32BE(64);
  const ncolors = buf.readUInt32BE(76);

  const bytesPerPixel = bpp / 8;
  if (bytesPerPixel !== 3 && bytesPerPixel !== 4) {
    throw new Error(`Unsupported XWD bits_per_pixel: ${bpp}`);
  }
  if (bytesPerLine < width * bytesPerPixel) {
    throw new Error(`Invalid XWD bytes_per_line: ${bytesPerLine} < ${width * bytesPerPixel}`);
  }
  const colorTableBytes = ncolors * 12;
  const pixelOffset = headerSize + colorTableBytes;
  if (!Number.isSafeInteger(pixelOffset) || pixelOffset > buf.length || height * bytesPerLine > buf.length - pixelOffset) {
    throw new Error('Truncated XWD pixel data');
  }

  const shiftForMask = (mask) => {
    if (!mask) return 0;
    let s = 0;
    while (((mask >>> s) & 1) === 0 && s < 32) s++;
    return s;
  };
  const rShift = shiftForMask(redMask || 0x00ff0000);
  const gShift = shiftForMask(greenMask || 0x0000ff00);
  const bShift = shiftForMask(blueMask || 0x000000ff);

  const rgb = new Uint8Array(width * height * 3);
  for (let y = 0; y < height; y++) {
    const rowOff = pixelOffset + y * bytesPerLine;
    for (let x = 0; x < width; x++) {
      const pOff = rowOff + x * bytesPerPixel;
      let px;
      if (bytesPerPixel === 4) {
        px = byteOrder === 0 ? buf.readUInt32LE(pOff) : buf.readUInt32BE(pOff);
      } else {
        px = byteOrder === 0
          ? (buf[pOff] | (buf[pOff + 1] << 8) | (buf[pOff + 2] << 16))
          : ((buf[pOff] << 16) | (buf[pOff + 1] << 8) | buf[pOff + 2]);
      }
      const dst = (y * width + x) * 3;
      rgb[dst] = (px >>> rShift) & 0xff;
      rgb[dst + 1] = (px >>> gShift) & 0xff;
      rgb[dst + 2] = (px >>> bShift) & 0xff;
    }
  }
  return { width, height, rgb };
}

export function computeImageStats(img) {
  const { width, height, rgb } = img;
  const pixels = width * height;
  let nonBlack = 0;
  let rSum = 0;
  let gSum = 0;
  let bSum = 0;
  const colors = new Set();

  for (let i = 0, p = 0; i < pixels; i++, p += 3) {
    const r = rgb[p];
    const g = rgb[p + 1];
    const b = rgb[p + 2];
    if (r || g || b) nonBlack++;
    rSum += r;
    gSum += g;
    bSum += b;
    if (colors.size < 20000) colors.add((r << 16) | (g << 8) | b);
  }
  return {
    width,
    height,
    nonBlackPct: Number(((nonBlack * 100) / pixels).toFixed(2)),
    uniqueColors: colors.size,
    avgRGB: [
      Number((rSum / pixels).toFixed(2)),
      Number((gSum / pixels).toFixed(2)),
      Number((bSum / pixels).toFixed(2)),
    ],
  };
}

/**
 * Compares two same-sized RGB images and computes PSNR, SSIM, MAE, match %, and an amplified diff image.
 */
export function compareImages(refImg, testImg, opts = {}) {
  const pixelTolerance = opts.pixelTolerance ?? 12;
  if (refImg.width !== testImg.width || refImg.height !== testImg.height) {
    throw new Error(
      `Image dimension mismatch: native=${refImg.width}x${refImg.height} vs web=${testImg.width}x${testImg.height}`
    );
  }

  const { width, height } = refImg;
  const pixels = width * height;
  const a = refImg.rgb;
  const b = testImg.rgb;
  const diffRgb = new Uint8Array(pixels * 3);

  let absErrSum = 0;
  let sqErrSum = 0;
  let matchedPixels = 0;
  const lumA = new Float32Array(pixels);
  const lumB = new Float32Array(pixels);

  for (let i = 0, p = 0; i < pixels; i++, p += 3) {
    const dr = Math.abs(a[p] - b[p]);
    const dg = Math.abs(a[p + 1] - b[p + 1]);
    const db = Math.abs(a[p + 2] - b[p + 2]);

    absErrSum += dr + dg + db;
    sqErrSum += dr * dr + dg * dg + db * db;
    if (dr <= pixelTolerance && dg <= pixelTolerance && db <= pixelTolerance) {
      matchedPixels++;
    }

    // Visual diff image: dim grayscale reference + bright magenta/red amplified error
    const maxD = Math.max(dr, dg, db);
    if (maxD <= pixelTolerance) {
      const gray = Math.round((a[p] * 0.299 + a[p + 1] * 0.587 + a[p + 2] * 0.114) * 0.35);
      diffRgb[p] = gray;
      diffRgb[p + 1] = gray;
      diffRgb[p + 2] = gray;
    } else {
      diffRgb[p] = Math.min(255, 80 + dr * 3);
      diffRgb[p + 1] = Math.min(255, dg * 2);
      diffRgb[p + 2] = Math.min(255, 80 + db * 3);
    }

    lumA[i] = 0.299 * a[p] + 0.587 * a[p + 1] + 0.114 * a[p + 2];
    lumB[i] = 0.299 * b[p] + 0.587 * b[p + 1] + 0.114 * b[p + 2];
  }

  const mae = absErrSum / (pixels * 3);
  const mse = sqErrSum / (pixels * 3);
  const psnr = mse === 0 ? Infinity : 10 * Math.log10((255 * 255) / mse);
  const matchPct = (matchedPixels * 100) / pixels;

  // Compute luminance SSIM over non-overlapping 8x8 blocks (Wang et al. 2004 constants)
  const C1 = (0.01 * 255) ** 2;
  const C2 = (0.03 * 255) ** 2;
  const blockSize = 8;
  let ssimSum = 0;
  let blockCount = 0;

  for (let by = 0; by + blockSize <= height; by += blockSize) {
    for (let bx = 0; bx + blockSize <= width; bx += blockSize) {
      let sumA = 0;
      let sumB = 0;
      const n = blockSize * blockSize;
      for (let dy = 0; dy < blockSize; dy++) {
        const row = (by + dy) * width + bx;
        for (let dx = 0; dx < blockSize; dx++) {
          sumA += lumA[row + dx];
          sumB += lumB[row + dx];
        }
      }
      const muA = sumA / n;
      const muB = sumB / n;

      let varA = 0;
      let varB = 0;
      let covAB = 0;
      for (let dy = 0; dy < blockSize; dy++) {
        const row = (by + dy) * width + bx;
        for (let dx = 0; dx < blockSize; dx++) {
          const da = lumA[row + dx] - muA;
          const db = lumB[row + dx] - muB;
          varA += da * da;
          varB += db * db;
          covAB += da * db;
        }
      }
      varA /= n - 1;
      varB /= n - 1;
      covAB /= n - 1;

      const ssimBlock =
        ((2 * muA * muB + C1) * (2 * covAB + C2)) /
        ((muA * muA + muB * muB + C1) * (varA + varB + C2));
      ssimSum += ssimBlock;
      blockCount++;
    }
  }

  const ssim = blockCount > 0 ? ssimSum / blockCount : 0;

  return {
    width,
    height,
    mae: Number(mae.toFixed(3)),
    psnr: Number.isFinite(psnr) ? Number(psnr.toFixed(2)) : Infinity,
    ssim: Number(ssim.toFixed(4)),
    matchPct: Number(matchPct.toFixed(2)),
    nativeStats: computeImageStats(refImg),
    webStats: computeImageStats(testImg),
    diffImg: { width, height, rgb: diffRgb },
  };
}
