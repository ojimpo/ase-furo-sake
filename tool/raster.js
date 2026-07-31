/* PNG入出力とラスタライズ (Node専用・依存なし)。convert.js と reflow.js で共用。 */
'use strict';
const zlib = require('zlib');

// ---------- 最小限のPNGデコーダ (8/16bit, gray/RGB/palette/alpha, 非インターレース) ----------
function decodePNG(buf) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  if (!buf.subarray(0, 8).equals(sig)) throw new Error('PNGではありません');
  let pos = 8, w = 0, h = 0, depth = 0, colorType = 0, interlace = 0;
  let palette = null;
  const idat = [];
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('ascii', pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      w = data.readUInt32BE(0); h = data.readUInt32BE(4);
      depth = data[8]; colorType = data[9]; interlace = data[12];
    } else if (type === 'PLTE') palette = Buffer.from(data);
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    pos += 12 + len;
  }
  if (interlace) throw new Error('インターレースPNGは未対応です');
  if (depth !== 8 && depth !== 16) throw new Error(`bit depth ${depth} は未対応です`);
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colorType];
  if (channels == null) throw new Error(`colorType ${colorType} は未対応です`);
  const bpp = channels * (depth / 8);
  const stride = w * bpp;
  const raw = zlib.inflateSync(Buffer.concat(idat));

  // フィルタ解除
  const img = Buffer.alloc(h * stride);
  for (let y = 0; y < h; y++) {
    const filter = raw[y * (stride + 1)];
    const src = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const cur = img.subarray(y * stride, (y + 1) * stride);
    const prev = y > 0 ? img.subarray((y - 1) * stride, y * stride) : null;
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev ? prev[i] : 0;
      const c = (prev && i >= bpp) ? prev[i - bpp] : 0;
      let v = src[i];
      if (filter === 1) v += a;
      else if (filter === 2) v += b;
      else if (filter === 3) v += (a + b) >> 1;
      else if (filter === 4) {
        const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        v += (pa <= pb && pa <= pc) ? a : (pb <= pc ? b : c);
      }
      cur[i] = v & 0xff;
    }
  }

  // グレースケール化 (アルファは白背景に合成)
  const gray = new Uint8Array(w * h);
  const step = depth / 8;
  for (let i = 0; i < w * h; i++) {
    const o = i * bpp;
    let r, g, b, alpha = 255;
    if (colorType === 0) r = g = b = img[o];
    else if (colorType === 2) { r = img[o]; g = img[o + step]; b = img[o + step * 2]; }
    else if (colorType === 3) { const pi = img[o] * 3; r = palette[pi]; g = palette[pi + 1]; b = palette[pi + 2]; }
    else if (colorType === 4) { r = g = b = img[o]; alpha = img[o + step]; }
    else { r = img[o]; g = img[o + step]; b = img[o + step * 2]; alpha = img[o + step * 3]; }
    let y = (r * 77 + g * 151 + b * 28) >> 8;
    if (alpha < 255) y = (y * alpha + 255 * (255 - alpha)) / 255 | 0;
    gray[i] = y;
  }
  return { gray, width: w, height: h };
}

// ---------- PNGエンコーダ ----------
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function pngChunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'ascii');
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}
// pixels: Uint8Array (gray: w*h / rgb: w*h*3)
function encodePNG(pixels, w, h, rgb) {
  const bpp = rgb ? 3 : 1;
  const raw = Buffer.alloc(h * (w * bpp + 1));
  for (let y = 0; y < h; y++) {
    Buffer.from(pixels.buffer, pixels.byteOffset + y * w * bpp, w * bpp)
      .copy(raw, y * (w * bpp + 1) + 1);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = rgb ? 2 : 0;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw, { level: 6 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

// ---------- ラスタライズ (even-odd スキャンライン) ----------
// SVG円弧(largeArc=0)を折れ線に展開
function arcPoints(p0, p1, r, sweep) {
  const mx = (p0[0] + p1[0]) / 2, my = (p0[1] + p1[1]) / 2;
  const dx = (p0[0] - p1[0]) / 2, dy = (p0[1] - p1[1]) / 2;
  const d2 = dx * dx + dy * dy;
  if (d2 < 1e-12) return [p1];
  let rr = r * r;
  if (rr < d2) rr = d2; // 丸め誤差対策
  const k = Math.sqrt((rr - d2) / d2) * (sweep ? 1 : -1);
  const cx = mx + k * dy, cy = my - k * dx;
  const rad = Math.sqrt(rr);
  let a0 = Math.atan2(p0[1] - cy, p0[0] - cx);
  let a1 = Math.atan2(p1[1] - cy, p1[0] - cx);
  if (sweep && a1 < a0) a1 += 2 * Math.PI;
  if (!sweep && a1 > a0) a1 -= 2 * Math.PI;
  const n = Math.max(2, Math.ceil(Math.abs(a1 - a0) * rad / 0.4));
  const pts = [];
  for (let i = 1; i <= n; i++) {
    const a = a0 + (a1 - a0) * i / n;
    pts.push([cx + rad * Math.cos(a), cy + rad * Math.sin(a)]);
  }
  return pts;
}

// buildPaths の segs → 折れ線ループ群
function flattenPaths(paths, scale) {
  const loops = [];
  for (const p of paths) {
    const pts = [];
    const n = p.segs.length;
    for (let k = 0; k < n; k++) {
      const s = p.segs[k];
      pts.push(s.t1.slice());
      if (s.r > 0.01) pts.push(...arcPoints(s.t1, s.t2, s.r, s.sweep));
      else if (s.t2[0] !== s.t1[0] || s.t2[1] !== s.t1[1]) pts.push(s.t2.slice());
    }
    loops.push(pts.map(q => [q[0] * scale, q[1] * scale]));
  }
  return loops;
}

// アンチエイリアス付きラスタライズ (縦ssサブサンプル + 横は被覆率で積分)
// 戻り値: Uint8Array w*h, 0..255 のインク被覆率
function rasterizeAA(loops, w, h, ss) {
  const cov = new Uint8Array(w * h);
  const acc = new Float64Array(w);
  const xs = [];
  for (let y = 0; y < h; y++) {
    acc.fill(0);
    for (let sy = 0; sy < ss; sy++) {
      const yc = y + (sy + 0.5) / ss;
      xs.length = 0;
      for (const pts of loops) {
        for (let i = 0, n = pts.length; i < n; i++) {
          const [x0, y0] = pts[i], [x1, y1] = pts[(i + 1) % n];
          if ((y0 <= yc) === (y1 <= yc)) continue;
          xs.push(x0 + (yc - y0) / (y1 - y0) * (x1 - x0));
        }
      }
      xs.sort((a, b) => a - b);
      for (let i = 0; i + 1 < xs.length; i += 2) {
        let a = Math.max(0, xs[i]), b = Math.min(w, xs[i + 1]);
        if (b <= a) continue;
        const ia = Math.floor(a), ib = Math.min(w - 1, Math.floor(b));
        if (ia === ib) { acc[ia] += b - a; continue; }
        acc[ia] += ia + 1 - a;
        for (let x = ia + 1; x < ib; x++) acc[x] += 1;
        if (b > ib) acc[ib] += b - ib;
      }
    }
    for (let x = 0; x < w; x++) {
      cov[y * w + x] = Math.min(255, Math.round(acc[x] / ss * 255));
    }
  }
  return cov;
}

function rasterize(loops, w, h) {
  const mask = new Uint8Array(w * h);
  const xs = [];
  for (let y = 0; y < h; y++) {
    const yc = y + 0.5;
    xs.length = 0;
    for (const pts of loops) {
      for (let i = 0, n = pts.length; i < n; i++) {
        const [x0, y0] = pts[i], [x1, y1] = pts[(i + 1) % n];
        if ((y0 <= yc) === (y1 <= yc)) continue;
        xs.push(x0 + (yc - y0) / (y1 - y0) * (x1 - x0));
      }
    }
    xs.sort((a, b) => a - b);
    for (let i = 0; i + 1 < xs.length; i += 2) {
      const x0 = Math.max(0, Math.ceil(xs[i] - 0.5));
      const x1 = Math.min(w - 1, Math.floor(xs[i + 1] - 0.5));
      for (let x = x0; x <= x1; x++) mask[y * w + x] = 1;
    }
  }
  return mask;
}

module.exports = { decodePNG, encodePNG, arcPoints, flattenPaths, rasterizeAA, rasterize };
