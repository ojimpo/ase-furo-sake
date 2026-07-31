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
const P = require('./pipeline.js');
const { decodePNG, encodePNG, flattenPaths, rasterizeAA, rasterize } = require('./raster.js');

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
