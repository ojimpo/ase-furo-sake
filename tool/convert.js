#!/usr/bin/env node
/* CLI変換ツール: PNG → クリーンSVG + レポートJSON
 * ブラウザ版(index.html)と同じ pipeline.js を使う。
 * Claude Code がヘッドレスで実行し、結果を確認・調整するためのもの。
 *
 * 使い方:
 *   node convert.js input.png [--out logo_clean.svg] [--report report.json]
 *     [--thresh N|auto] [--speck 20] [--eps 2] [--par 3] [--horiz 4]
 *     [--minlen 5] [--radius 2.5] [--width-mm 180] [--mirror]
 */
'use strict';
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const P = require('./pipeline.js');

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

// ---------- SVGパース (ベクター入力用) ----------
// path の M/L/H/V/C/S/Q/T/Z (大文字小文字) と polygon に対応。曲線は折れ線に展開。

function parsePathD(d) {
  const tokens = d.match(/[a-zA-Z]|-?(?:\d*\.\d+|\d+\.?)(?:e-?\d+)?/g) || [];
  const loops = [];
  let pts = null;
  let cx = 0, cy = 0, sx = 0, sy = 0;
  let prevCmd = '', pcx = 0, pcy = 0; // 直前の制御点 (S/T用)
  let i = 0;
  const num = () => parseFloat(tokens[i++]);

  function flushLoop() {
    if (pts && pts.length >= 3) loops.push(pts);
    pts = null;
  }
  function bezier(x1, y1, x2, y2, x3, y3) { // 現在点から3次ベジェ
    const est = Math.hypot(x1 - cx, y1 - cy) + Math.hypot(x2 - x1, y2 - y1) + Math.hypot(x3 - x2, y3 - y2);
    const n = Math.max(4, Math.min(60, Math.ceil(est / 2)));
    for (let k = 1; k <= n; k++) {
      const t = k / n, u = 1 - t;
      pts.push([
        u * u * u * cx + 3 * u * u * t * x1 + 3 * u * t * t * x2 + t * t * t * x3,
        u * u * u * cy + 3 * u * u * t * y1 + 3 * u * t * t * y2 + t * t * t * y3,
      ]);
    }
    pcx = x2; pcy = y2; cx = x3; cy = y3;
  }

  while (i < tokens.length) {
    let cmd = tokens[i];
    if (/[a-zA-Z]/.test(cmd)) i++;
    else cmd = { 'M': 'L', 'm': 'l' }[prevCmd] || prevCmd; // 暗黙の繰り返し
    const rel = cmd === cmd.toLowerCase();
    const C = cmd.toUpperCase();
    if (C === 'M') {
      flushLoop();
      const x = num() + (rel ? cx : 0), y = num() + (rel ? cy : 0);
      pts = [[x, y]];
      cx = sx = x; cy = sy = y;
    } else if (C === 'L') {
      const x = num() + (rel ? cx : 0), y = num() + (rel ? cy : 0);
      pts.push([x, y]); cx = x; cy = y;
    } else if (C === 'H') {
      const x = num() + (rel ? cx : 0);
      pts.push([x, cy]); cx = x;
    } else if (C === 'V') {
      const y = num() + (rel ? cy : 0);
      pts.push([cx, y]); cy = y;
    } else if (C === 'C') {
      const x1 = num() + (rel ? cx : 0), y1 = num() + (rel ? cy : 0);
      const x2 = num() + (rel ? cx : 0), y2 = num() + (rel ? cy : 0);
      const x3 = num() + (rel ? cx : 0), y3 = num() + (rel ? cy : 0);
      bezier(x1, y1, x2, y2, x3, y3);
    } else if (C === 'S') {
      const refl = 'CS'.includes(prevCmd.toUpperCase());
      const x1 = refl ? 2 * cx - pcx : cx, y1 = refl ? 2 * cy - pcy : cy;
      const x2 = num() + (rel ? cx : 0), y2 = num() + (rel ? cy : 0);
      const x3 = num() + (rel ? cx : 0), y3 = num() + (rel ? cy : 0);
      bezier(x1, y1, x2, y2, x3, y3);
    } else if (C === 'Q' || C === 'T') {
      let qx, qy;
      if (C === 'Q') { qx = num() + (rel ? cx : 0); qy = num() + (rel ? cy : 0); }
      else {
        const refl = 'QT'.includes(prevCmd.toUpperCase());
        qx = refl ? 2 * cx - pcx : cx; qy = refl ? 2 * cy - pcy : cy;
      }
      const x3 = num() + (rel ? cx : 0), y3 = num() + (rel ? cy : 0);
      // 2次→3次変換
      bezier(cx + 2 / 3 * (qx - cx), cy + 2 / 3 * (qy - cy),
        x3 + 2 / 3 * (qx - x3), y3 + 2 / 3 * (qy - y3), x3, y3);
      pcx = qx; pcy = qy;
    } else if (C === 'Z') {
      cx = sx; cy = sy;
      flushLoop();
    } else {
      throw new Error(`SVGパスコマンド ${cmd} は未対応です`);
    }
    prevCmd = cmd;
  }
  flushLoop();
  return loops;
}

function pointInLoop(x, y, pts) {
  let inside = false;
  for (let i = 0, n = pts.length; i < n; i++) {
    const [x0, y0] = pts[i], [x1, y1] = pts[(i + 1) % n];
    if ((y0 <= y) !== (y1 <= y) && x < x0 + (y - y0) / (y1 - y0) * (x1 - x0)) inside = !inside;
  }
  return inside;
}

// SVGテキスト → {loops, W, H}。内部処理用に幅を targetW に正規化。
function parseSVGSource(text, targetW) {
  const vbm = /viewBox\s*=\s*"([^"]+)"/.exec(text);
  if (!vbm) throw new Error('viewBox が見つかりません');
  const [vbx, vby, vbw, vbh] = vbm[1].trim().split(/[\s,]+/).map(Number);
  if (/transform\s*=/.test(text)) throw new Error('transform属性は未対応です');
  const k = targetW / vbw;
  const loops = [];
  for (const m of text.matchAll(/<path[^>]*\sd="([^"]+)"/g)) {
    for (const pts of parsePathD(m[1])) loops.push(pts);
  }
  for (const m of text.matchAll(/<polygon[^>]*\spoints="([^"]+)"/g)) {
    const nums = m[1].trim().split(/[\s,]+/).map(Number);
    const pts = [];
    for (let i = 0; i + 1 < nums.length; i += 2) pts.push([nums[i], nums[i + 1]]);
    if (pts.length >= 3) loops.push(pts);
  }
  const scaled = loops.map(pts => {
    // 重複する閉じ点を除去しつつスケール
    const out = pts.map(p => [(p[0] - vbx) * k, (p[1] - vby) * k]);
    const [a, b] = [out[0], out[out.length - 1]];
    if (Math.hypot(a[0] - b[0], a[1] - b[1]) < 1e-6) out.pop();
    return out;
  });
  return { loops: scaled, W: Math.round(vbw * k), H: Math.round(vbh * k) };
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

// ---------- 引数 ----------
function parseArgs(argv) {
  const opts = {
    out: 'logo_clean.svg', report: 'report.json', render: null, diff: null,
    renderScale: 2,
    thresh: 'auto', speck: 20, eps: 2, par: 3, horiz: 4,
    minlen: 5, radius: 2.5, widthMM: 180, mirror: false,
  };
  const pos = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--mirror') opts.mirror = true;
    else if (a.startsWith('--')) {
      const key = { 'out': 'out', 'report': 'report', 'render': 'render', 'diff': 'diff',
        'render-scale': 'renderScale', 'thresh': 'thresh', 'speck': 'speck',
        'eps': 'eps', 'par': 'par', 'horiz': 'horiz', 'minlen': 'minlen',
        'radius': 'radius', 'width-mm': 'widthMM' }[a.slice(2)];
      if (!key) { console.error(`不明なオプション: ${a}`); process.exit(1); }
      const v = argv[++i];
      const isPath = ['out', 'report', 'render', 'diff'].includes(key);
      opts[key] = (isPath || v === 'auto') ? v : parseFloat(v);
    } else pos.push(a);
  }
  if (pos.length !== 1) {
    console.error('使い方: node convert.js input.png [オプション]');
    process.exit(1);
  }
  opts.input = pos[0];
  return opts;
}

// ---------- 実行 ----------
const opts = parseArgs(process.argv.slice(2));
const isSVG = /\.svg$/i.test(opts.input);
let W, H, bin, raw, thresh = null;
if (isSVG) {
  // ベクター入力: パスを直接読み、トレースを飛ばす。幅1122に正規化(パラメータ互換のため)
  const src = parseSVGSource(fs.readFileSync(opts.input, 'utf8'), 1122);
  W = src.W; H = src.H;
  raw = src.loops.map(pts => {
    const c = pts[0];
    let depth = 0;
    for (const other of src.loops) {
      if (other !== pts && pointInLoop(c[0] + 0.013, c[1] + 0.017, other)) depth++;
    }
    return { pts, area: P.signedArea(pts), isHole: depth % 2 === 1 };
  });
  bin = rasterize(src.loops, W, H); // diff用の基準
} else {
  const png = decodePNG(fs.readFileSync(opts.input));
  W = png.width; H = png.height;
  thresh = opts.thresh === 'auto' ? P.otsuThreshold(png.gray) : opts.thresh;
  bin = P.despeckle(P.binarize(png.gray, W, H, thresh), W, H, opts.speck);
  raw = P.traceLoops(bin, W, H);
}
const simplified = raw.map(l => ({ ...l, pts: P.simplifyLoop(l.pts, opts.eps) }));
const { loops: straight, clusters } = P.straighten(simplified, {
  parallelTolDeg: opts.par, horizTolDeg: opts.horiz, minLen: opts.minlen,
});
const paths = P.buildPaths(straight, opts.radius);
const svg = P.buildSVG(paths, W, H, { widthMM: opts.widthMM, mirror: opts.mirror });
fs.writeFileSync(opts.out, svg);

// 結果PNG (白背景に黒塗り)
let diffStats = null;
if (opts.render) {
  const s = opts.renderScale;
  const rw = Math.round(W * s), rh = Math.round(H * s);
  const cov = rasterizeAA(flattenPaths(paths, s), rw, rh, 4);
  const px = new Uint8Array(rw * rh);
  for (let i = 0; i < px.length; i++) px[i] = 255 - ((cov[i] * 235) >> 8);
  fs.writeFileSync(opts.render, encodePNG(px, rw, rh, false));
}
// 差分PNG (1:1): 一致=グレー階調, 削られた部分=赤, 追加された部分=青
if (opts.diff) {
  const mask = rasterize(flattenPaths(paths, 1), W, H);
  const px = new Uint8Array(W * H * 3);
  let removed = 0, added = 0, ink = 0;
  for (let i = 0; i < W * H; i++) {
    const o = bin[i], n = mask[i];
    if (o) ink++;
    let r, g, b;
    if (o && n) { r = g = b = 30; }
    else if (!o && !n) { r = g = b = 255; }
    else if (o && !n) { r = 230; g = 40; b = 40; removed++; }
    else { r = 40; g = 110; b = 230; added++; }
    px[i * 3] = r; px[i * 3 + 1] = g; px[i * 3 + 2] = b;
  }
  fs.writeFileSync(opts.diff, encodePNG(px, W, H, true));
  diffStats = {
    removedPx: removed, addedPx: added,
    removedPct: +(removed / ink * 100).toFixed(2),
    addedPct: +(added / ink * 100).toFixed(2),
  };
}

// 固有角度(維持された線)の位置情報 — 意図した角度か確認できるように
const uniqueLines = [];
for (const sl of straight) {
  for (const L of sl.lines) {
    if (L.clusterSize === 1 && !L.snapped) {
      uniqueLines.push({
        angle: +(L.theta / Math.PI * 180).toFixed(1),
        length: +L.len.toFixed(1),
        mid: [+L.px.toFixed(1), +L.py.toFixed(1)],
      });
    }
  }
}

const report = {
  input: path.resolve(opts.input),
  size: [W, H],
  params: {
    thresh, speck: opts.speck, eps: opts.eps, par: opts.par, horiz: opts.horiz,
    minlen: opts.minlen, radius: opts.radius, widthMM: opts.widthMM, mirror: opts.mirror,
  },
  mmPerPx: +(opts.widthMM / W).toFixed(4),
  loops: straight.length,
  islands: straight.filter(l => l.isHole).length,
  lines: straight.reduce((s, l) => s + l.lines.length, 0),
  parallelGroups: clusters.filter(c => c.count > 1).map(c => ({
    angle: +c.angle.toFixed(1), count: c.count, horizontal: !!c.horizontal,
    totalLength: +c.w.toFixed(0),
  })),
  uniqueLines,
  diff: diffStats,
  svg: path.resolve(opts.out),
};
fs.writeFileSync(opts.report, JSON.stringify(report, null, 2));

console.log(`SVG:     ${opts.out}`);
console.log(`レポート: ${opts.report}`);
console.log(`ループ ${report.loops} / 直線 ${report.lines} / アイランド ${report.islands}`);
console.log(`平行グループ: ${report.parallelGroups.map(g =>
  `${g.angle}°×${g.count}${g.horizontal ? 'H' : ''}`).join(', ')}`);
console.log(`固有角度(維持): ${uniqueLines.length} 本`);
if (diffStats) console.log(
  `差分: 削れ ${diffStats.removedPct}% / はみ出し ${diffStats.addedPct}% (元インク比)`);
