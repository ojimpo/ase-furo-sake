#!/usr/bin/env node
// 水平ストロークの太さを揃えるツール。
//
//   node tool/weight.js logo_clean_h.svg --out out.svg --render p.png
//   node tool/weight.js logo_clean_h.svg --list      # 測るだけ
//
// クリーンSVG (M/L/A/Z) から「直線＋頂点」の構造を復元し、水平な線を上下ペアに
// して太さを測る。主要ストロークの帯 (--band) に入るものを目標値に揃え、
// 帯の外 (意図的に細い/太いディテール) はそのまま残す。
//
// 太さを変えるときは水平線の y を動かすだけ。頂点は隣り合う直線の交点として
// 引き直すので、傾いた縦線はその角度のまま追従する。仕上げに pipeline.js の
// フィレットで角丸を付け直す。
//
// シルエット (一番上/一番下) に乗っている辺は動かさない。上端揃え・下端揃えを
// 壊さないため、その場合は反対側の辺を動かす。

'use strict';
const fs = require('fs');
const P = require('./pipeline.js');
const { arcPoints, rasterizeAA, encodePNG } = require('./raster.js');

// ---------- パス → 直線列 ----------
// クリーンSVGは L(直線) と A(角丸) の繰り返し。L の始点は直前のコマンドの終点なので、
// 各 L がそのまま1本の直線を与える。頂点は隣り合う直線の交点として復元する。
function parseLines(d) {
  const toks = d.match(/[A-Za-z]|-?(?:\d*\.\d+|\d+\.?)/g) || [];
  const loops = [];
  let lines = null, prev = null, cmd = null, i = 0;
  const num = () => parseFloat(toks[i++]);
  while (i < toks.length) {
    if (/[A-Za-z]/.test(toks[i])) cmd = toks[i++];
    if (cmd === 'M') { lines = []; loops.push(lines); prev = [num(), num()]; cmd = 'L'; }
    else if (cmd === 'L') { const p = [num(), num()]; lines.push([prev, p]); prev = p; }
    else if (cmd === 'A') { for (let k = 0; k < 5; k++) num(); prev = [num(), num()]; }
    else if (cmd === 'Z' || cmd === 'z') { /* 閉じる */ }
    else throw new Error(`未対応のパスコマンド: ${cmd}`);
  }
  // 長さ0の L は方向が取れないので落とす
  return loops.map(ls => ls.filter(([a, b]) => Math.hypot(b[0] - a[0], b[1] - a[1]) > 1e-6));
}

// 直線 i と i+1 の交点で頂点を引き直す
function rebuildVerts(lines) {
  const n = lines.length, verts = [];
  for (let i = 0; i < n; i++) {
    const [a1, a2] = lines[i], [b1, b2] = lines[(i + 1) % n];
    const d1 = [a2[0] - a1[0], a2[1] - a1[1]], d2 = [b2[0] - b1[0], b2[1] - b1[1]];
    const den = d1[0] * d2[1] - d1[1] * d2[0];
    // ほぼ平行 (フィレットが省かれた浅い角) は共有点をそのまま頂点に
    if (Math.abs(den) < 1e-9) { verts.push(a2.slice()); continue; }
    const t = ((b1[0] - a1[0]) * d2[1] - (b1[1] - a1[1]) * d2[0]) / den;
    const v = [a1[0] + t * d1[0], a1[1] + t * d1[1]];
    // 交点が元の角から離れすぎたら復元失敗とみなして共有点を使う
    verts.push(Math.hypot(v[0] - a2[0], v[1] - a2[1]) > 40 ? a2.slice() : v);
  }
  return verts; // verts[i] = line[i] と line[i+1] の交点 = line[i+1] の始点側の角
}

const isHoriz = ([a, b]) => Math.abs(b[1] - a[1]) < 0.05;

// x を通る縦のレイに、y より下(dir=+1)/上(dir=-1) に境界があるか。
// 無ければ、その辺はその方向から見て字の外周 (シルエット) にあたる。
// band で見る範囲を1行に絞る — 改行版で「隣の行」を下のインクと誤認しないため。
function hasInkBeyond(verts, x, y, dir, band) {
  for (const vs of verts) for (let i = 0; i < vs.length; i++) {
    const [x0, y0] = vs[i], [x1, y1] = vs[(i + 1) % vs.length];
    if ((x0 <= x) === (x1 <= x)) continue;
    const yc = y0 + (x - x0) / (x1 - x0) * (y1 - y0);
    if (yc < band.y0 - 1 || yc > band.y1 + 1) continue;
    if (dir > 0 ? yc > y + 0.5 : yc < y - 0.5) return true;
  }
  return false;
}

// y方向に途切れる位置で行に分ける
function splitBands(verts, gapY) {
  const items = verts.map(vs => ({
    y0: Math.min(...vs.map(v => v[1])), y1: Math.max(...vs.map(v => v[1])),
  })).sort((a, b) => a.y0 - b.y0);
  const bands = [];
  for (const it of items) {
    const cur = bands[bands.length - 1];
    if (!cur || it.y0 > cur.y1 + gapY) bands.push({ y0: it.y0, y1: it.y1 });
    else { cur.y1 = Math.max(cur.y1, it.y1); cur.y0 = Math.min(cur.y0, it.y0); }
  }
  return bands;
}

// ---------- 水平ストロークの検出 ----------
// 水平な辺どうしで「上下に向かい合っていて、間がインクで、間に別の水平辺がない」
// 組み合わせを1本のストロークとみなす。
function findStrokes(loops, verts, opts) {
  const edges = [];
  loops.forEach((lines, li) => {
    lines.forEach((ln, i) => {
      if (!isHoriz(ln)) return;
      const a = verts[li][(i - 1 + lines.length) % lines.length], b = verts[li][i];
      edges.push({ li, i, y: (ln[0][1] + ln[1][1]) / 2,
        x0: Math.min(a[0], b[0]), x1: Math.max(a[0], b[0]) });
    });
  });
  const inside = (x, y) => {
    let n = 0;
    for (const vs of verts) for (let i = 0; i < vs.length; i++) {
      const [x0, y0] = vs[i], [x1, y1] = vs[(i + 1) % vs.length];
      if ((y0 <= y) !== (y1 <= y) && x < x0 + (y - y0) / (y1 - y0) * (x1 - x0)) n++;
    }
    return n % 2 === 1;
  };
  const strokes = [];
  for (const a of edges) for (const b of edges) {
    const t = b.y - a.y;
    if (t < 1 || t > opts.bandMax * 1.6) continue;
    const ov0 = Math.max(a.x0, b.x0), ov1 = Math.min(a.x1, b.x1);
    if (ov1 - ov0 < opts.minOverlap) continue;
    if (!inside((ov0 + ov1) / 2, (a.y + b.y) / 2)) continue;
    const blocked = edges.some(c => c !== a && c !== b && c.y > a.y + 0.5 && c.y < b.y - 0.5
      && Math.min(c.x1, ov1) - Math.max(c.x0, ov0) > opts.minOverlap);
    if (blocked) continue;
    strokes.push({ top: a, bot: b, t, ov: ov1 - ov0, x0: ov0, x1: ov1 });
  }
  return strokes;
}

// ---------- 引数 ----------
const opts = {
  out: null, render: null, renderScale: 2, list: false,
  target: 'auto', bandMin: 33, bandMax: 50, minOverlap: 25, radius: 2.5, rowgap: 20,
};
const pos = [];
for (let i = 2; i < process.argv.length; i++) {
  const a = process.argv[i];
  if (a === '--out') opts.out = process.argv[++i];
  else if (a === '--render') opts.render = process.argv[++i];
  else if (a === '--render-scale') opts.renderScale = parseFloat(process.argv[++i]);
  else if (a === '--list') opts.list = true;
  else if (a === '--target') opts.target = process.argv[++i];
  else if (a === '--band') { const [lo, hi] = process.argv[++i].split(/[-:,]/).map(Number); opts.bandMin = lo; opts.bandMax = hi; }
  else if (a === '--radius') opts.radius = parseFloat(process.argv[++i]);
  else if (a.startsWith('--')) throw new Error(`不明なオプション: ${a}`);
  else pos.push(a);
}
if (!pos.length) {
  console.error('使い方: node tool/weight.js <入力SVG> [--out o.svg] [--render p.png]\n'
    + '        [--list] [--target auto|41] [--band 33-50]');
  process.exit(1);
}

// ---------- 本体 ----------
const src = fs.readFileSync(pos[0], 'utf8');
const head = /<svg[^>]*>/.exec(src)[0];
const [, , vbw, vbh] = /viewBox\s*=\s*"([^"]+)"/.exec(src)[1].trim().split(/[\s,]+/).map(Number);

const loops = [];
for (const m of src.matchAll(/<path[^>]*\sd="([^"]+)"/g)) loops.push(...parseLines(m[1]));
let verts = loops.map(rebuildVerts);

const bands = splitBands(verts, opts.rowgap);
const strokes = findStrokes(loops, verts, opts);
const main = strokes.filter(s => s.t >= opts.bandMin && s.t <= opts.bandMax);
// 目標値は長さで重みづけした中央値。長い辺ほど「その字の太さ」を強く決めるため。
function weightedMedian(list) {
  const a = [...list].sort((x, y) => x.t - y.t);
  const half = a.reduce((s, x) => s + x.ov, 0) / 2;
  let acc = 0;
  for (const x of a) { acc += x.ov; if (acc >= half) return x.t; }
  return a.length ? a[a.length - 1].t : NaN;
}
const target = opts.target === 'auto' ? weightedMedian(main) : parseFloat(opts.target);

if (opts.list) {
  console.log(`水平ストローク ${strokes.length} 本 / 帯 ${opts.bandMin}〜${opts.bandMax} に ${main.length} 本`);
  for (const s of strokes.sort((a, b) => a.t - b.t)) {
    console.log(`  太さ ${s.t.toFixed(2).padStart(6)}  y=${s.top.y.toFixed(1).padStart(6)}`
      + `  x=${s.x0.toFixed(0)}..${s.x1.toFixed(0)}  ${s.t >= opts.bandMin && s.t <= opts.bandMax ? '' : '(帯の外→対象外)'}`);
  }
  console.log(`目標値 (長さ重みつき中央値): ${target.toFixed(2)}`);
  process.exit(0);
}
if (!(target > 0)) { console.error('対象ストロークが見つかりません (--band を確認)'); process.exit(1); }

// 動かす辺を決める: シルエットに乗っている辺は固定し、反対側を動かす
const moves = new Map(); // "li:i" → 移動量の候補
for (const s of main) {
  const delta = target - s.t;
  if (Math.abs(delta) < 0.01) continue;
  // その辺より外側にインクが無ければ「字のシルエット」。そこは動かさず反対側を動かす。
  // 下側がシルエットなら下端揃えが崩れないよう上辺を動かす。それ以外は上辺を残す
  // (上端揃えと、横線の始まる位置のリズムを保つため)。
  const xs = [0.25, 0.5, 0.75].map(f => s.x0 + (s.x1 - s.x0) * f);
  const band = bands.find(b => s.top.y >= b.y0 - 1 && s.bot.y <= b.y1 + 1)
    || { y0: -Infinity, y1: Infinity };
  const botOuter = xs.every(x => !hasInkBeyond(verts, x, s.bot.y, +1, band));
  const topOuter = xs.every(x => !hasInkBeyond(verts, x, s.top.y, -1, band));
  const move = botOuter && !topOuter ? { e: s.top, dy: -delta } : { e: s.bot, dy: delta };
  const key = `${move.e.li}:${move.e.i}`;
  if (!moves.has(key)) moves.set(key, { e: move.e, dys: [] });
  moves.get(key).dys.push(move.dy);
}
let moved = 0;
for (const { e, dys } of moves.values()) {
  const dy = dys.reduce((a, b) => a + b, 0) / dys.length;
  const ln = loops[e.li][e.i];
  ln[0][1] += dy; ln[1][1] += dy;
  moved++;
}
verts = loops.map(rebuildVerts);

const paths = P.buildPaths(verts.map(vs => ({ verts: vs, isHole: false })), opts.radius);
const out = `<?xml version="1.0" encoding="UTF-8"?>\n${head}\n`
  + `  <path d="${paths.map(p => p.d).join(' ')}" fill="#000" fill-rule="evenodd"/>\n</svg>\n`;
if (opts.out) fs.writeFileSync(opts.out, out);

if (opts.render) {
  const s = opts.renderScale;
  const rw = Math.round(vbw * s), rh = Math.round(vbh * s);
  const lp = paths.map(p => {
    const q = [];
    for (const seg of p.segs) {
      q.push(seg.t1.slice());
      if (seg.r > 0.01) q.push(...arcPoints(seg.t1, seg.t2, seg.r, seg.sweep));
      else q.push(seg.t2.slice());
    }
    return q.map(v => [v[0] * s, v[1] * s]);
  });
  const cov = rasterizeAA(lp, rw, rh, 4);
  const px = new Uint8Array(rw * rh);
  for (let i = 0; i < px.length; i++) px[i] = 255 - ((cov[i] * 235) >> 8);
  fs.writeFileSync(opts.render, encodePNG(px, rw, rh, false));
}

const after = findStrokes(loops, verts, opts).filter(s => s.t >= opts.bandMin - 5 && s.t <= opts.bandMax + 5);
console.log(`入力: ${pos[0]}  ループ ${loops.length}`);
console.log(`水平ストローク ${strokes.length} 本中 ${main.length} 本を対象 (帯 ${opts.bandMin}〜${opts.bandMax})`);
console.log(`目標 ${target.toFixed(2)} / 動かした辺 ${moved} 本`);
console.log(`調整前の太さ: ${main.map(s => s.t.toFixed(1)).sort().join(' ')}`);
console.log(`調整後の太さ: ${after.map(s => s.t.toFixed(1)).sort().join(' ')}`);
if (opts.out) console.log(`出力: ${opts.out}`);
