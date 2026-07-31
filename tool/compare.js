#!/usr/bin/env node
// before / after のSVGを1枚のPNGに並べて比べるツール。
//
//   node tool/compare.js before.svg after.svg --out docs/x.png --zoom 240,58,460,262 --zoom 1800,58,530,262
//
// 上段に全体を2つ縦に並べ、--zoom を付けるとその窓の拡大を下段に並べる。
// 拡大窓は倍率を揃えてあるので、窓をまたいで線の太さを直接見比べられる。
// 左端のタブが赤=before / 青=after。

'use strict';
const fs = require('fs');
const { arcPoints, rasterizeAA, encodePNG } = require('./raster.js');

function parse(file) {
  const src = fs.readFileSync(file, 'utf8');
  const [, , vbw, vbh] = /viewBox\s*=\s*"([^"]+)"/.exec(src)[1].trim().split(/[\s,]+/).map(Number);
  const loops = [];
  for (const m of src.matchAll(/<path[^>]*\sd="([^"]+)"/g)) {
    const t = m[1].match(/[A-Za-z]|-?(?:\d*\.\d+|\d+\.?)/g) || [];
    let cur = null, cmd = null, i = 0;
    const num = () => parseFloat(t[i++]);
    while (i < t.length) {
      if (/[A-Za-z]/.test(t[i])) cmd = t[i++];
      if (cmd === 'M') { cur = [[num(), num()]]; loops.push(cur); cmd = 'L'; }
      else if (cmd === 'L') cur.push([num(), num()]);
      else if (cmd === 'A') {
        const r = num(); num(); num(); num(); const sw = num(); const p = [num(), num()];
        cur.push(...arcPoints(cur[cur.length - 1], p, r, sw));
      } else if (cmd === 'Z' || cmd === 'z') { /* 閉じる */ }
      else throw new Error(`未対応のパスコマンド: ${cmd}`);
    }
  }
  return { loops, w: vbw, h: vbh };
}

const opts = { out: 'compare.png', width: 2040, gap: 40, zooms: [], side: false };
const pos = [];
for (let i = 2; i < process.argv.length; i++) {
  const a = process.argv[i];
  if (a === '--out') opts.out = process.argv[++i];
  else if (a === '--width') opts.width = parseFloat(process.argv[++i]);
  else if (a === '--zoom') opts.zooms.push(process.argv[++i].split(',').map(Number));
  else if (a === '--side') opts.side = true;
  else if (a.startsWith('--')) throw new Error(`不明なオプション: ${a}`);
  else pos.push(a);
}
if (pos.length !== 2) {
  console.error('使い方: node tool/compare.js <before.svg> <after.svg> --out o.png [--zoom x,y,w,h ...]');
  process.exit(1);
}

const docs = pos.map(parse);
const M = 40, TAB = 26; // 余白と左タブ
const CW = Math.round(opts.width);
const inner = CW - M - TAB;
const cellW = n => (inner - (opts.gap + TAB) * (n - 1)) / n; // n枚横に並べたときの1枚の幅

// 段組みを先に決めて全体の高さを出す
// 縦長の絵は --side (before/after を左右に並べる) のほうが見やすい
const rows = [];
const full = [[0, 0, docs[0].w, docs[0].h], [0, 0, docs[1].w, docs[1].h]];
if (opts.side) {
  const fs = cellW(2) / Math.max(docs[0].w, docs[1].w);
  rows.push({ cells: [{ doc: 0, win: full[0] }, { doc: 1, win: full[1] }], scale: fs });
  // 拡大窓は全窓共通倍率にして、窓をまたいでも太さを比べられるようにする
  const zs = Math.min(...opts.zooms.map(z => cellW(2) / z[2]));
  for (const z of opts.zooms) rows.push({ cells: [{ doc: 0, win: z }, { doc: 1, win: z }], scale: zs });
} else {
  const fs = inner / Math.max(docs[0].w, docs[1].w);
  rows.push({ cells: [{ doc: 0, win: full[0] }], scale: fs });
  rows.push({ cells: [{ doc: 1, win: full[1] }], scale: fs });
  if (opts.zooms.length) {
    const totalW = opts.zooms.reduce((s, z) => s + z[2], 0);
    const zs = (inner - (opts.gap + TAB) * (opts.zooms.length - 1)) / totalW;
    for (const d of [0, 1]) rows.push({ cells: opts.zooms.map(z => ({ doc: d, win: z })), scale: zs });
  }
}
const rowH = rows.map(r => Math.round(Math.max(...r.cells.map(c => c.win[3])) * r.scale));
const CH = rowH.reduce((s, h) => s + h, 0) + opts.gap * (rows.length + 1);

const canvas = new Uint8Array(CW * CH * 3).fill(255);
function blit(doc, win, scale, dx, dy, tab) {
  const [vx, vy, vw, vh] = win;
  const w = Math.round(vw * scale), h = Math.round(vh * scale);
  const loops = doc.loops.map(l => l.map(p => [(p[0] - vx) * scale, (p[1] - vy) * scale]));
  const cov = rasterizeAA(loops, w, h, 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const cx = dx + x, cy = dy + y;
    if (cx < 0 || cy < 0 || cx >= CW || cy >= CH) continue;
    const o = (cy * CW + cx) * 3;
    canvas[o] = canvas[o + 1] = canvas[o + 2] = 255 - ((cov[y * w + x] * 235) >> 8);
  }
  const [r, g, b] = tab ? [40, 110, 230] : [220, 50, 50];
  for (let y = dy; y < dy + h; y++) for (let x = dx - TAB + 4; x < dx - 6; x++) {
    if (x < 0 || y < 0 || y >= CH || x >= CW) continue;
    const o = (y * CW + x) * 3;
    canvas[o] = r; canvas[o + 1] = g; canvas[o + 2] = b;
  }
}

let y = opts.gap;
rows.forEach((row, ri) => {
  let x = M + TAB;
  for (const cell of row.cells) {
    blit(docs[cell.doc], cell.win, row.scale, x, y, cell.doc === 1);
    x += Math.round(cell.win[2] * row.scale) + opts.gap + TAB;
  }
  y += rowH[ri] + opts.gap;
});

fs.writeFileSync(opts.out, encodePNG(canvas, CW, CH, true));
console.log(`比較画像: ${opts.out}  ${CW}x${CH}`);
console.log(`  赤タブ = ${pos[0]}`);
console.log(`  青タブ = ${pos[1]}`);
