#!/usr/bin/env node
// 複数行に組まれたロゴSVGを「横一列」に組み直すツール。
//
//   node tool/reflow.js logo_clean.svg --out logo_clean_h.svg
//
// convert.js が出したクリーンSVG (M/L/A/Z のみ) を読み、y方向のかたまりを行として
// 検出して、行ごとにそのまま平行移動して1行に並べ直す。行内の字間・字形には触らない。
//
// この書体は縦線が一定角度で傾いている (シアー) ため、字送りは x ではなく
//   u = x + slant * y
// で測る。u はシアーした「縦線に沿った軸」での位置で、これで詰めると
// 元デザインの字間のリズムがそのまま保たれる。slant は長い辺から自動推定。
//
// 縦位置は下端揃え + 字面の低い行を下端固定で縦に伸ばして上端も揃える (--no-stretch で無効)。
//
// --layout stack にすると横一列にはせず、行組みを保ったまま縦伸ばしだけかける。
// 改行版の字面高さを揃えるのに使う (キャンバスは元のまま)。

const fs = require('fs');
const { arcPoints, rasterizeAA, encodePNG } = require('./raster.js');

// ---------- パース ----------
// M/L/A/Z のみのパスを、コマンド列の配列 (サブパス単位) に分解する
function parseSubpaths(d) {
  const toks = d.match(/[A-Za-z]|-?(?:\d*\.\d+|\d+\.?)(?:e-?\d+)?/g) || [];
  const subs = [];
  let cur = null, cmd = null, i = 0;
  const num = () => parseFloat(toks[i++]);
  while (i < toks.length) {
    if (/[A-Za-z]/.test(toks[i])) cmd = toks[i++];
    if (cmd === 'M') {
      cur = []; subs.push(cur);
      cur.push({ c: 'M', p: [num(), num()] });
      cmd = 'L'; // 暗黙の繰り返しは L
    } else if (cmd === 'L') {
      cur.push({ c: 'L', p: [num(), num()] });
    } else if (cmd === 'A') {
      const a = [num(), num(), num(), num(), num()];
      cur.push({ c: 'A', a, p: [num(), num()] });
    } else if (cmd === 'Z' || cmd === 'z') {
      cur.push({ c: 'Z' });
    } else {
      throw new Error(`未対応のパスコマンド: ${cmd}`);
    }
  }
  return subs;
}

const fmt = n => (Math.round(n * 100) / 100).toString();

function serialize(subs) {
  const out = [];
  for (const sub of subs) {
    for (const s of sub) {
      if (s.c === 'Z') out.push('Z');
      else if (s.c === 'A') out.push(`A ${s.a.map(fmt).join(' ')} ${fmt(s.p[0])} ${fmt(s.p[1])}`);
      else out.push(`${s.c} ${fmt(s.p[0])} ${fmt(s.p[1])}`);
    }
  }
  return out.join(' ');
}

const points = sub => sub.filter(s => s.p).map(s => s.p);

function bbox(subs) {
  let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
  for (const sub of subs) for (const [x, y] of points(sub)) {
    if (x < x0) x0 = x; if (x > x1) x1 = x;
    if (y < y0) y0 = y; if (y > y1) y1 = y;
  }
  return { x0, x1, y0, y1 };
}

// u = x + slant*y の範囲
function urange(subs, slant) {
  let u0 = Infinity, u1 = -Infinity;
  for (const sub of subs) for (const [x, y] of points(sub)) {
    const u = x + slant * y;
    if (u < u0) u0 = u; if (u > u1) u1 = u;
  }
  return { u0, u1 };
}

// 長い辺の傾き -dx/dy の中央値をシアー量とみなす
function detectSlant(subs, minLen) {
  const ks = [];
  for (const sub of subs) {
    const p = points(sub);
    for (let i = 0; i < p.length; i++) {
      const a = p[i], b = p[(i + 1) % p.length];
      const dx = b[0] - a[0], dy = b[1] - a[1];
      if (Math.abs(dy) >= minLen) ks.push(-dx / dy);
    }
  }
  if (!ks.length) return 0;
  ks.sort((a, b) => a - b);
  return ks[ks.length >> 1];
}

// y方向に途切れる位置で行に分割
function splitRows(subs, gapY) {
  const items = subs.map(s => ({ sub: s, ...bbox([s]) })).sort((a, b) => a.y0 - b.y0);
  const rows = [];
  let cur = null, curY1 = -Infinity;
  for (const it of items) {
    if (!cur || it.y0 > curY1 + gapY) { cur = []; rows.push(cur); curY1 = -Infinity; }
    cur.push(it.sub);
    curY1 = Math.max(curY1, it.y1);
  }
  return rows;
}

function translate(subs, dx, dy) {
  for (const sub of subs) for (const s of sub) if (s.p) { s.p[0] += dx; s.p[1] += dy; }
}

// 行を縦に s 倍する (yBase を固定)。単純な縦拡大だと傾いた縦線の角度が寝てしまうので、
// x 方向のシアーで補正して slant を保つ:
//   y' = yBase + s(y - yBase)
//   x' = x + slant(1 - s)(y - yBase)
// フィレット円弧は半径を弦長比でスケールする (2.5px 程度なので円のままで十分)。
function stretchY(subs, yBase, s, slant) {
  const T = ([x, y]) => [x + slant * (1 - s) * (y - yBase), yBase + s * (y - yBase)];
  for (const sub of subs) {
    let prevOld = null, prevNew = null;
    for (const seg of sub) {
      if (!seg.p) continue;
      const oldP = seg.p, newP = T(oldP);
      if (seg.c === 'A' && prevOld) {
        const d0 = Math.hypot(oldP[0] - prevOld[0], oldP[1] - prevOld[1]);
        const d1 = Math.hypot(newP[0] - prevNew[0], newP[1] - prevNew[1]);
        if (d0 > 1e-9) { seg.a[0] *= d1 / d0; seg.a[1] *= d1 / d0; }
      }
      seg.p = newP;
      prevOld = oldP; prevNew = newP;
    }
  }
}

// 確認用ラスタライズ。円弧は折れ線に展開する。
function toLoops(subs, scale) {
  return subs.map(sub => {
    const pts = [];
    for (const s of sub) {
      if (s.c === 'A') pts.push(...arcPoints(pts[pts.length - 1], s.p, s.a[0], s.a[4]));
      else if (s.p) pts.push(s.p.slice());
    }
    return pts.map(p => [p[0] * scale, p[1] * scale]);
  });
}

// ---------- 引数 ----------
const opts = {
  out: 'logo_clean_h.svg', gap: 40, align: 'bottom', render: null, renderScale: 2,
  slant: null, margin: 85, rowgap: 20, minedge: 60, order: null, stretch: true,
  layout: 'row',
};
const pos = [];
for (let i = 2; i < process.argv.length; i++) {
  const a = process.argv[i];
  if (a === '--out') opts.out = process.argv[++i];
  else if (a === '--render') opts.render = process.argv[++i];
  else if (a === '--render-scale') opts.renderScale = parseFloat(process.argv[++i]);
  else if (a === '--gap') opts.gap = parseFloat(process.argv[++i]);
  else if (a === '--align') opts.align = process.argv[++i];
  else if (a === '--slant') opts.slant = parseFloat(process.argv[++i]);
  else if (a === '--margin') opts.margin = parseFloat(process.argv[++i]);
  else if (a === '--rowgap') opts.rowgap = parseFloat(process.argv[++i]);
  else if (a === '--order') opts.order = process.argv[++i].split(',').map(Number);
  else if (a === '--no-stretch') opts.stretch = false;
  else if (a === '--layout') opts.layout = process.argv[++i];
  else if (a.startsWith('--')) throw new Error(`不明なオプション: ${a}`);
  else pos.push(a);
}
if (!pos.length) {
  console.error('使い方: node tool/reflow.js <入力SVG> [--out o.svg] [--render p.png]\n'
    + '        [--layout row|stack] [--gap 40] [--align bottom|top|center]\n'
    + '        [--no-stretch] [--slant 0.8] [--margin 85]');
  process.exit(1);
}

// ---------- 本体 ----------
const src = fs.readFileSync(pos[0], 'utf8');
const vb = /viewBox\s*=\s*"([^"]+)"/.exec(src);
if (!vb) throw new Error('viewBox が見つかりません');
const [vbx, vby, vbw, vbh] = vb[1].trim().split(/[\s,]+/).map(Number);
const wmm = parseFloat((/width\s*=\s*"([\d.]+)mm"/.exec(src) || [0, vbw])[1]);
const unitsPerMM = vbw / wmm;

let subs = [];
for (const m of src.matchAll(/<path[^>]*\sd="([^"]+)"/g)) subs.push(...parseSubpaths(m[1]));
if (!subs.length) throw new Error('path が見つかりません');

const slant = opts.slant != null ? opts.slant : detectSlant(subs, opts.minedge);
let rows = splitRows(subs, opts.rowgap);
if (opts.order) rows = opts.order.map(i => rows[i]);

// 上端も揃える: 字面の低い行を下端固定で縦に伸ばし、一番背の高い行に合わせる
const stretched = [];
if (opts.stretch) {
  const hs = rows.map(r => { const b = bbox(r); return b.y1 - b.y0; });
  const hMax = Math.max(...hs);
  rows.forEach((row, i) => {
    const s = hMax / hs[i];
    stretched.push(s);
    if (Math.abs(s - 1) > 1e-6) stretchY(row, bbox(row).y1, s, slant);
  });
}

let W, H;
if (opts.layout === 'stack') {
  // 行組みはそのまま。縦伸ばしだけかけて、キャンバスは元のまま使う
  W = vbw; H = vbh;
} else {
  // 各行のベースライン合わせ (基準は先頭行) → u 軸上で横に詰める
  const boxes = rows.map(r => bbox(r));
  const anchor = b => opts.align === 'top' ? b.y0
    : opts.align === 'center' ? (b.y0 + b.y1) / 2 : b.y1;
  const baseA = anchor(boxes[0]);

  let cursor = null; // 直前の行の u 上の右端
  rows.forEach((row, i) => {
    const dy = baseA - anchor(boxes[i]);
    const ur = urange(row, slant);
    // 平行移動すると u も dx + slant*dy 動く
    const dx = cursor === null ? 0 : cursor + opts.gap - ur.u0 - slant * dy;
    translate(row, dx, dy);
    cursor = urange(row, slant).u1;
  });

  const b = bbox(subs);
  const m = opts.margin;
  translate(subs, m - b.x0, m - b.y0);
  W = Math.round((b.x1 - b.x0) + m * 2);
  H = Math.round((b.y1 - b.y0) + m * 2);
}

const svg = `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${(W / unitsPerMM).toFixed(2)}mm" height="${(H / unitsPerMM).toFixed(2)}mm" viewBox="0 0 ${W} ${H}">
  <path d="${serialize(subs)}" fill="#000" fill-rule="evenodd"/>
</svg>
`;
fs.writeFileSync(opts.out, svg);

if (opts.render) {
  const s = opts.renderScale;
  const rw = Math.round(W * s), rh = Math.round(H * s);
  const cov = rasterizeAA(toLoops(subs, s), rw, rh, 4);
  const px = new Uint8Array(rw * rh);
  for (let i = 0; i < px.length; i++) px[i] = 255 - ((cov[i] * 235) >> 8);
  fs.writeFileSync(opts.render, encodePNG(px, rw, rh, false));
}

console.log(`入力: ${pos[0]}  viewBox ${vbw}x${vbh} (${wmm}mm幅)`);
console.log(`シアー slant=${slant.toFixed(3)}  行数=${rows.length}  各行のループ数=${rows.map(r => r.length).join(',')}`);
console.log(`字間 gap=${opts.gap} (u単位) / align=${opts.align}`
  + (opts.stretch ? ` / 縦伸ばし ${stretched.map(s => s.toFixed(3)).join(', ')}` : ''));
console.log(`出力: ${opts.out}  ${W}x${H} = ${(W / unitsPerMM).toFixed(1)}x${(H / unitsPerMM).toFixed(1)}mm`);
