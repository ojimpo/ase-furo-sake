/* logo-vectorizer pipeline
 * 画像(グレースケール) → 輪郭 → 直線化(角度スナップ) → 角丸 → SVGパス
 * ブラウザ(<script>)とNode(require)の両方から使える。
 */
(function (global) {
  'use strict';

  // ---------- 二値化 ----------

  function otsuThreshold(gray) {
    const hist = new Float64Array(256);
    for (let i = 0; i < gray.length; i++) hist[gray[i]]++;
    const total = gray.length;
    let sum = 0;
    for (let i = 0; i < 256; i++) sum += i * hist[i];
    let sumB = 0, wB = 0, maxVar = -1, thresh = 128;
    for (let t = 0; t < 256; t++) {
      wB += hist[t];
      if (wB === 0) continue;
      const wF = total - wB;
      if (wF === 0) break;
      sumB += t * hist[t];
      const mB = sumB / wB, mF = (sum - sumB) / wF;
      const v = wB * wF * (mB - mF) * (mB - mF);
      if (v > maxVar) { maxVar = v; thresh = t; }
    }
    return thresh;
  }

  // ink(黒) = 1
  function binarize(gray, w, h, thresh) {
    const bin = new Uint8Array(w * h);
    for (let i = 0; i < gray.length; i++) bin[i] = gray[i] < thresh ? 1 : 0;
    return bin;
  }

  // 小さな黒ゴミを消し、境界に接しない小さな白穴を埋める
  function despeckle(bin, w, h, minArea) {
    if (minArea <= 0) return bin;
    const n = w * h;
    const seen = new Uint8Array(n);
    const stack = new Int32Array(n);
    const comp = new Int32Array(n);

    function flood(start, value) {
      // value のピクセルの連結成分を集める。戻り値 [size, touchesBorder]
      let sp = 0, size = 0, touches = false;
      stack[sp++] = start; seen[start] = 1;
      while (sp > 0) {
        const p = stack[--sp];
        comp[size++] = p;
        const x = p % w, y = (p / w) | 0;
        if (x === 0 || y === 0 || x === w - 1 || y === h - 1) touches = true;
        if (x > 0 && !seen[p - 1] && bin[p - 1] === value) { seen[p - 1] = 1; stack[sp++] = p - 1; }
        if (x < w - 1 && !seen[p + 1] && bin[p + 1] === value) { seen[p + 1] = 1; stack[sp++] = p + 1; }
        if (y > 0 && !seen[p - w] && bin[p - w] === value) { seen[p - w] = 1; stack[sp++] = p - w; }
        if (y < h - 1 && !seen[p + w] && bin[p + w] === value) { seen[p + w] = 1; stack[sp++] = p + w; }
      }
      return [size, touches];
    }

    // 黒ゴミ除去
    for (let i = 0; i < n; i++) {
      if (bin[i] === 1 && !seen[i]) {
        const [size] = flood(i, 1);
        if (size < minArea) for (let k = 0; k < size; k++) bin[comp[k]] = 0;
      }
    }
    // 白穴埋め(外周に接しないもののみ)
    seen.fill(0);
    for (let i = 0; i < n; i++) {
      if (bin[i] === 0 && !seen[i]) {
        const [size, touches] = flood(i, 0);
        if (!touches && size < minArea) for (let k = 0; k < size; k++) bin[comp[k]] = 1;
      }
    }
    return bin;
  }

  // ---------- 輪郭抽出 ----------
  // ピクセル格子の辺をつないでループを作る。進行方向の右側が常にインク。
  // 外側輪郭は画面上で時計回り(符号付き面積が正)、穴は反時計回り(負)。

  function traceLoops(bin, w, h) {
    const W = w + 1; // 頂点格子の幅
    const out = new Map(); // startVertexId -> [endVertexId, ...]

    function addEdge(x0, y0, x1, y1) {
      const a = y0 * W + x0, b = y1 * W + x1;
      let arr = out.get(a);
      if (!arr) { arr = []; out.set(a, arr); }
      arr.push(b);
    }

    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const p = y * w + x;
        if (!bin[p]) continue;
        if (y === 0 || !bin[p - w]) addEdge(x, y, x + 1, y);         // 上辺 →右
        if (x === w - 1 || !bin[p + 1]) addEdge(x + 1, y, x + 1, y + 1); // 右辺 ↓
        if (y === h - 1 || !bin[p + w]) addEdge(x + 1, y + 1, x, y + 1); // 下辺 ←
        if (x === 0 || !bin[p - 1]) addEdge(x, y + 1, x, y);         // 左辺 ↑
      }
    }

    const loops = [];
    for (const [startId, arr0] of out) {
      while (arr0.length > 0) {
        const pts = [];
        let cur = startId;
        let end = arr0.pop();
        let dx = (end % W) - (cur % W);
        let dy = ((end / W) | 0) - ((cur / W) | 0);
        pts.push([cur % W, (cur / W) | 0]);
        cur = end;
        let lastDx = dx, lastDy = dy;
        let guard = 0;
        const maxSteps = w * h * 4;
        while (cur !== startId && guard++ < maxSteps) {
          const cands = out.get(cur);
          if (!cands || cands.length === 0) break; // 不整合(起きないはず)
          let bestIdx = 0;
          if (cands.length > 1) {
            // 右折を優先(インクに沿う)
            let bestCross = -Infinity;
            for (let i = 0; i < cands.length; i++) {
              const e = cands[i];
              const ndx = (e % W) - (cur % W);
              const ndy = ((e / W) | 0) - ((cur / W) | 0);
              const cross = lastDx * ndy - lastDy * ndx;
              if (cross > bestCross) { bestCross = cross; bestIdx = i; }
            }
          }
          const next = cands.splice(bestIdx, 1)[0];
          const ndx = (next % W) - (cur % W);
          const ndy = ((next / W) | 0) - ((cur / W) | 0);
          if (ndx === lastDx && ndy === lastDy) {
            // 直進: 前の点を上書き(共線圧縮)
          } else {
            pts.push([cur % W, (cur / W) | 0]);
            lastDx = ndx; lastDy = ndy;
          }
          cur = next;
        }
        if (pts.length >= 3) {
          const area = signedArea(pts);
          if (Math.abs(area) >= 4) loops.push({ pts, area, isHole: area < 0 });
        }
      }
    }
    return loops;
  }

  function signedArea(pts) {
    let a = 0;
    for (let i = 0, n = pts.length; i < n; i++) {
      const [x0, y0] = pts[i], [x1, y1] = pts[(i + 1) % n];
      a += x0 * y1 - x1 * y0;
    }
    return a / 2;
  }

  // ---------- 単純化 (Douglas-Peucker, 閉ループ) ----------

  function simplifyLoop(pts, eps) {
    const n = pts.length;
    if (n < 4 || eps <= 0) return pts.slice();
    // 重心から最遠の点を始点にする
    let cx = 0, cy = 0;
    for (const [x, y] of pts) { cx += x; cy += y; }
    cx /= n; cy /= n;
    let start = 0, best = -1;
    for (let i = 0; i < n; i++) {
      const d = (pts[i][0] - cx) ** 2 + (pts[i][1] - cy) ** 2;
      if (d > best) { best = d; start = i; }
    }
    const ring = [];
    for (let i = 0; i < n; i++) ring.push(pts[(start + i) % n]);
    ring.push(ring[0]);

    const keep = new Uint8Array(ring.length);
    keep[0] = keep[ring.length - 1] = 1;
    const stack = [[0, ring.length - 1]];
    while (stack.length) {
      const [a, b] = stack.pop();
      if (b - a < 2) continue;
      const [ax, ay] = ring[a], [bx, by] = ring[b];
      const dx = bx - ax, dy = by - ay;
      const len = Math.hypot(dx, dy);
      let maxD = -1, maxI = -1;
      for (let i = a + 1; i < b; i++) {
        let d;
        if (len < 1e-9) d = Math.hypot(ring[i][0] - ax, ring[i][1] - ay);
        else d = Math.abs(dy * ring[i][0] - dx * ring[i][1] + bx * ay - by * ax) / len;
        if (d > maxD) { maxD = d; maxI = i; }
      }
      if (maxD > eps) {
        keep[maxI] = 1;
        stack.push([a, maxI], [maxI, b]);
      }
    }
    const res = [];
    for (let i = 0; i < ring.length - 1; i++) if (keep[i]) res.push(ring[i]);
    return res;
  }

  // ---------- 角度ユーティリティ ----------

  const RAD = Math.PI / 180;

  function angDiffDeg(a, b) { // mod 180
    let d = Math.abs(a - b) % 180;
    return Math.min(d, 180 - d);
  }

  // 長さ重み付き円環平均 (mod 180)。角度は度。
  function circMeanDeg(angles, weights) {
    let sx = 0, sy = 0;
    for (let i = 0; i < angles.length; i++) {
      const a2 = angles[i] * 2 * RAD;
      sx += Math.cos(a2) * weights[i];
      sy += Math.sin(a2) * weights[i];
    }
    let m = Math.atan2(sy, sx) / (2 * RAD);
    if (m < 0) m += 180;
    return m;
  }

  // 支配的な角度(度, mod 180)を検出
  function dominantAngles(loops, opts) {
    const minShare = (opts && opts.minShare) || 0.04;
    const maxDirs = (opts && opts.maxDirs) || 8;
    const hist = new Float64Array(180);
    let total = 0;
    for (const loop of loops) {
      const pts = loop.pts;
      for (let i = 0, n = pts.length; i < n; i++) {
        const [x0, y0] = pts[i], [x1, y1] = pts[(i + 1) % n];
        const len = Math.hypot(x1 - x0, y1 - y0);
        if (len < 1e-9) continue;
        let a = Math.atan2(y1 - y0, x1 - x0) / RAD;
        a = ((a % 180) + 180) % 180;
        hist[Math.round(a) % 180] += len;
        total += len;
      }
    }
    // 円環ガウス平滑化
    const sm = new Float64Array(180);
    const kernel = [0.06, 0.24, 0.4, 0.24, 0.06];
    for (let i = 0; i < 180; i++) {
      let s = 0;
      for (let k = -2; k <= 2; k++) s += hist[(i + k + 180) % 180] * kernel[k + 2];
      sm[i] = s;
    }
    // ピーク抽出
    const peaks = [];
    for (let i = 0; i < 180; i++) {
      let isMax = true;
      for (let k = -4; k <= 4; k++) {
        if (k !== 0 && sm[(i + k + 180) % 180] > sm[i]) { isMax = false; break; }
      }
      if (isMax && sm[i] > total * minShare * 0.05) peaks.push([sm[i], i]);
    }
    peaks.sort((a, b) => b[0] - a[0]);
    const dirs = [];
    for (const [, ang] of peaks) {
      if (dirs.length >= maxDirs) break;
      if (dirs.every(d => angDiffDeg(d, ang) >= 8)) dirs.push(ang);
    }
    // 各ピークを ±4° の重み付き平均で精密化
    const refined = dirs.map(d => {
      const as = [], ws = [];
      for (const loop of loops) {
        const pts = loop.pts;
        for (let i = 0, n = pts.length; i < n; i++) {
          const [x0, y0] = pts[i], [x1, y1] = pts[(i + 1) % n];
          const len = Math.hypot(x1 - x0, y1 - y0);
          if (len < 1e-9) continue;
          let a = Math.atan2(y1 - y0, x1 - x0) / RAD;
          a = ((a % 180) + 180) % 180;
          if (angDiffDeg(a, d) <= 4) { as.push(a); ws.push(len); }
        }
      }
      return as.length ? circMeanDeg(as, ws) : d;
    });
    refined.sort((a, b) => a - b);
    return refined;
  }

  // ---------- 直線化 ----------
  // 各辺を「無限直線」として扱い、近い角度同士をクラスタリングして
  // 厳密に平行化 → 隣接直線の交点で頂点を再構築。
  // 孤立した角度(わざと変えている箇所)はクラスタが単独になりそのまま残る。

  function lineFromEdge(p, q) {
    const dx = q[0] - p[0], dy = q[1] - p[1];
    const len = Math.hypot(dx, dy);
    let theta = Math.atan2(dy, dx);
    if (theta < 0) theta += Math.PI;
    if (theta >= Math.PI) theta -= Math.PI;
    return {
      theta,
      px: (p[0] + q[0]) / 2, py: (p[1] + q[1]) / 2,
      len,
      snapped: false,
      clusterId: -1,
      clusterSize: 1,
      endVert: q.slice(), // この直線と次の直線の間の元の頂点
    };
  }

  // 全直線を角度(mod 180°)で貪欲クラスタリング。長い辺から処理し、
  // クラスタ平均は長さ重み付き円環平均。水平に近いクラスタは 0° に吸着。
  function clusterLines(allLines, tolDeg, horizTolDeg) {
    const clusterMean = c => {
      let m = Math.atan2(c.sy, c.sx) / (2 * RAD);
      if (m < 0) m += 180;
      return m;
    };
    const addTo = (c, aDeg, w) => {
      c.sx += Math.cos(aDeg * 2 * RAD) * w;
      c.sy += Math.sin(aDeg * 2 * RAD) * w;
      c.w += w; c.count++;
    };
    const sorted = allLines.slice().sort((a, b) => b.len - a.len);
    const clusters = [];
    for (const L of sorted) {
      const aDeg = L.theta / RAD;
      let best = -1, bestD = Infinity;
      for (let i = 0; i < clusters.length; i++) {
        const d = angDiffDeg(aDeg, clusterMean(clusters[i]));
        if (d < bestD) { bestD = d; best = i; }
      }
      if (best >= 0 && bestD <= tolDeg) {
        addTo(clusters[best], aDeg, L.len);
        L._c = clusters[best];
      } else {
        const c = { sx: 0, sy: 0, w: 0, count: 0, id: clusters.length };
        addTo(c, aDeg, L.len);
        clusters.push(c);
        L._c = c;
      }
    }
    for (const c of clusters) {
      let m = clusterMean(c);
      c.horizontal = angDiffDeg(m, 0) <= horizTolDeg;
      if (c.horizontal) m = 0;
      c.angle = m; // 度
    }
    for (const L of allLines) {
      const c = L._c;
      L.theta = c.angle * RAD;
      L.snapped = c.count > 1 || c.horizontal;
      L.clusterId = c.id;
      L.clusterSize = c.count;
      delete L._c;
    }
    clusters.sort((a, b) => b.w - a.w);
    return clusters;
  }

  function intersectLines(a, b) {
    const dax = Math.cos(a.theta), day = Math.sin(a.theta);
    const dbx = Math.cos(b.theta), dby = Math.sin(b.theta);
    const det = dax * dby - day * dbx;
    if (Math.abs(det) < 1e-6) return null;
    const t = ((b.px - a.px) * dby - (b.py - a.py) * dbx) / det;
    return [a.px + dax * t, a.py + day * t];
  }

  function mergeAdjacent(lines, mergeTolDeg) {
    // 角度が近くオフセットも小さい隣接直線を統合(巡回)
    let changed = true;
    while (changed && lines.length > 2) {
      changed = false;
      for (let i = 0; i < lines.length && lines.length > 2; i++) {
        const j = (i + 1) % lines.length;
        const a = lines[i], b = lines[j];
        const dDeg = angDiffDeg(a.theta / RAD, b.theta / RAD);
        if (dDeg > mergeTolDeg) continue;
        // 横ずれ: b の代表点から a の直線までの距離
        const nx = -Math.sin(a.theta), ny = Math.cos(a.theta);
        const off = Math.abs((b.px - a.px) * nx + (b.py - a.py) * ny);
        if (off > 2.0) continue;
        const wa = a.len, wb = b.len, wt = wa + wb;
        const main = wa >= wb ? a : b;
        const theta = circMeanDeg([a.theta / RAD, b.theta / RAD], [wa, wb]) * RAD;
        const merged = {
          theta,
          px: (a.px * wa + b.px * wb) / wt,
          py: (a.py * wa + b.py * wb) / wt,
          len: wt,
          snapped: a.snapped || b.snapped,
          clusterId: main.clusterId,
          clusterSize: main.clusterSize,
          endVert: b.endVert,
        };
        lines.splice(i, 2 - (j === 0 ? 1 : 0), merged);
        if (j === 0) { lines.pop(); lines[0] = merged; }
        changed = true;
        break;
      }
    }
    return lines;
  }

  function rebuildVerts(lines) {
    const n = lines.length;
    const verts = [];
    for (let i = 0; i < n; i++) {
      const a = lines[i], b = lines[(i + 1) % n];
      let v = intersectLines(a, b);
      const ref = a.endVert;
      if (!v || Math.hypot(v[0] - ref[0], v[1] - ref[1]) > 60) v = ref.slice();
      verts.push(v);
    }
    return verts; // verts[i] = line[i] と line[i+1] の交点
  }

  function finishLoop(loop, lines, opts) {
    const minLen = opts.minLen != null ? opts.minLen : 5;
    lines = mergeAdjacent(lines, 2.5);
    let verts = rebuildVerts(lines);

    // 短辺の除去: line[i] の辺は verts[i-1] → verts[i]
    let iter = 0;
    while (lines.length > 3 && iter++ < 100) {
      let shortest = Infinity, si = -1;
      for (let i = 0; i < lines.length; i++) {
        const a = verts[(i - 1 + lines.length) % lines.length], b = verts[i];
        const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
        if (len < shortest) { shortest = len; si = i; }
      }
      if (shortest >= minLen) break;
      const prev = lines[(si - 1 + lines.length) % lines.length];
      const next = lines[(si + 1) % lines.length];
      // 両隣がほぼ平行なら除去するとスパイクになるので残す
      if (angDiffDeg(prev.theta / RAD, next.theta / RAD) < 25) break;
      prev.endVert = lines[si].endVert;
      lines.splice(si, 1);
      lines = mergeAdjacent(lines, 2.5);
      verts = rebuildVerts(lines);
    }
    return { lines, verts, isHole: loop.isHole, area: loop.area };
  }

  function straighten(loops, opts) {
    opts = opts || {};
    const tol = opts.parallelTolDeg != null ? opts.parallelTolDeg : 3;
    const hTol = opts.horizTolDeg != null ? opts.horizTolDeg : 3;
    // ループごとに直線列を作り、全ループ横断で角度クラスタリング
    const perLoop = [];
    for (const loop of loops) {
      if (loop.pts.length < 3) continue;
      const pts = loop.pts, n = pts.length;
      const lines = [];
      for (let i = 0; i < n; i++) lines.push(lineFromEdge(pts[i], pts[(i + 1) % n]));
      perLoop.push({ loop, lines });
    }
    const clusters = clusterLines(perLoop.flatMap(x => x.lines), tol, hTol);
    const out = [];
    for (const { loop, lines } of perLoop) {
      const s = finishLoop(loop, lines, opts);
      if (s.lines.length >= 3) out.push(s);
    }
    return { loops: out, clusters, dirs: clusters.map(c => c.angle) };
  }

  // ---------- 角丸 ----------
  // verts を閉ループとして、各頂点を半径 r でフィレット。
  // 戻り値: SVGパス断片と描画用のセグメント列。

  function filletLoop(verts, r) {
    const n = verts.length;
    const segs = []; // {t1:[x,y], t2:[x,y], r, sweep, corner:[x,y]} per vertex
    for (let i = 0; i < n; i++) {
      const p0 = verts[(i - 1 + n) % n], p1 = verts[i], p2 = verts[(i + 1) % n];
      const inx = p1[0] - p0[0], iny = p1[1] - p0[1];
      const outx = p2[0] - p1[0], outy = p2[1] - p1[1];
      const lin = Math.hypot(inx, iny), lout = Math.hypot(outx, outy);
      if (lin < 1e-9 || lout < 1e-9) {
        segs.push({ t1: p1.slice(), t2: p1.slice(), r: 0, sweep: 0, corner: p1 });
        continue;
      }
      const uix = inx / lin, uiy = iny / lin;
      const uox = outx / lout, uoy = outy / lout;
      const cross = uix * uoy - uiy * uox;
      const dot = uix * uox + uiy * uoy;
      const phi = Math.atan2(Math.abs(cross), dot); // 曲がり角 0..π
      if (r <= 0.01 || phi < 3 * RAD || phi > 177 * RAD) {
        segs.push({ t1: p1.slice(), t2: p1.slice(), r: 0, sweep: 0, corner: p1 });
        continue;
      }
      let t = r * Math.tan(phi / 2);
      const tMax = 0.4 * Math.min(lin, lout);
      if (t > tMax) t = tMax;
      const rEff = t / Math.tan(phi / 2);
      segs.push({
        t1: [p1[0] - uix * t, p1[1] - uiy * t],
        t2: [p1[0] + uox * t, p1[1] + uoy * t],
        r: rEff,
        sweep: cross > 0 ? 1 : 0,
        corner: p1,
      });
    }
    return segs;
  }

  function fmt(x) { return Math.round(x * 100) / 100; }

  function loopPathD(segs) {
    let d = `M ${fmt(segs[0].t2[0])} ${fmt(segs[0].t2[1])}`;
    const n = segs.length;
    for (let k = 1; k <= n; k++) {
      const s = segs[k % n];
      d += ` L ${fmt(s.t1[0])} ${fmt(s.t1[1])}`;
      if (s.r > 0.01) {
        d += ` A ${fmt(s.r)} ${fmt(s.r)} 0 0 ${s.sweep} ${fmt(s.t2[0])} ${fmt(s.t2[1])}`;
      }
    }
    return d + ' Z';
  }

  function buildPaths(straightLoops, radius) {
    return straightLoops.map(sl => {
      const segs = filletLoop(sl.verts, radius);
      return { d: loopPathD(segs), segs, isHole: sl.isHole };
    });
  }

  // ---------- SVG出力 ----------

  function buildSVG(paths, w, h, opts) {
    const widthMM = (opts && opts.widthMM) || null;
    const mirror = !!(opts && opts.mirror);
    const d = paths.map(p => p.d).join(' ');
    const sizeAttr = widthMM
      ? `width="${fmt(widthMM)}mm" height="${fmt(widthMM * h / w)}mm"`
      : `width="${w}" height="${h}"`;
    const tf = mirror ? ` transform="translate(${w},0) scale(-1,1)"` : '';
    return `<?xml version="1.0" encoding="UTF-8"?>\n` +
      `<svg xmlns="http://www.w3.org/2000/svg" ${sizeAttr} viewBox="0 0 ${w} ${h}">\n` +
      `  <path d="${d}" fill="#000" fill-rule="evenodd"${tf}/>\n` +
      `</svg>\n`;
  }

  const Pipeline = {
    otsuThreshold, binarize, despeckle, traceLoops, signedArea,
    simplifyLoop, dominantAngles, straighten, filletLoop, buildPaths, buildSVG,
    angDiffDeg,
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = Pipeline;
  else global.Pipeline = Pipeline;
})(typeof window !== 'undefined' ? window : globalThis);
