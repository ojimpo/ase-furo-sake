# 汗、風呂、酒。ロゴ ベクター化

AI生成ロゴ画像を、3Dプリントのシルクスクリーン型用に
「直線＋角丸だけ」のクリーンなSVGへ変換するプロジェクト。

## 現状 (2026-07-31 時点)

**変換はユーザー承認済みで一旦完成。GitHubリポジトリ化済み。**
正式ソースは `logo_trace_v1.svg`（手トレースのベクター、520.78×650.75）。
初期に使った旧AI生成ラスタ `MAAP_like_logo_v1.ai` は削除済み（デザイン自体も別物だった）。
次の工程は3Dプリントする版（ステンシル）の設計。

convert.js は **SVG入力対応済み**: パスを直接パースし（M/L/H/V/C/S/Q/T/Z + polygon、
曲線は折れ線展開）、ラスタトレースを飛ばして直線化以降に流す。内部座標は幅1122に正規化
（パラメータの感覚を旧ラスタ時代と揃えるため）。

変換コマンド:
`node tool/convert.js logo_trace_v1.svg --out logo_clean.svg --report tool/out/report.json --render tool/out/preview.png --diff tool/out/diff.png`

現在の変換結果: ループ21 / 直線156 / アイランド8 / 差分 削れ0.65%・はみ出し0.67%。
プレビューをユーザーに見せて指摘待ちの段階。

仕上げ版が2つある（いずれもユーザー承認済み）。`logo_clean.svg` は素の変換結果のままにし、
そこから組み版して別ファイルにする:

```
# 横一列版 2392x394 (383.7x63.2mm)
node tool/reflow.js logo_clean.svg --out tool/out/h.svg
node tool/weight.js tool/out/h.svg --out logo_clean_h.svg --render tool/out/preview_h.png
# 改行版 1122x1402 (180x224.9mm) — キャンバスは元のまま
node tool/reflow.js logo_clean.svg --layout stack --out tool/out/v.svg
node tool/weight.js tool/out/v.svg --out logo_clean_v.svg --render tool/out/preview_v.png
```

- 字面高さを揃える: 「汗」を下端固定で縦9%伸ばす（reflow）→ 3行とも 224.3〜224.4
- 水平ストロークの太さを 41.07 に統一する（weight）

注意: ブラウザツール(index.html)はラスタ入力のみなので、新SVGを1122幅でレンダリングした
PNGを `tool/logo.png` / `logo-data.js` に入れてある。ブラウザ版はトレース経由のため
CLI(ベクター直読み)と結果が微妙に違う。確定結果は常にCLIのものを使う。

## 運用フロー（自律調整ループ）

ユーザーは結果を見て「ここを直して」と指摘するだけ。Claude は以下を自律で回す:

1. `node tool/convert.js tool/logo.png --out logo_clean.svg --report tool/out/report.json --render tool/out/preview.png --diff tool/out/diff.png`
2. `tool/out/preview.png`（結果）と `tool/out/diff.png`（元画像との差分: 赤=削れ、青=はみ出し）を Read で目視確認
3. 問題があればパラメータか `tool/pipeline.js` を修正して再実行
4. 収束したら preview.png をユーザーに提示して指摘を待つ

差分の数値は report.json の `diff`（removedPct/addedPct、元インク比%）。エッジの半ピクセル
フリンジで計 2% 程度は正常。大きな塊の差分だけが問題。

## ファイル構成

- `tool/pipeline.js` — 変換アルゴリズム本体（ブラウザ/Node共用）
  二値化→ゴミ除去→輪郭抽出→Douglas-Peucker→角度クラスタリング→交点再構築→角丸フィレット
- `tool/convert.js` — CLI（依存なし、Node単体で動く）
- `tool/raster.js` — PNGデコーダ/エンコーダ + ラスタライザ。convert.js と reflow.js で共用
- `tool/reflow.js` — 行組みの組み直し。y方向の途切れで行を検出し、行ごと平行移動して横一列へ。
  字送りはシアーを打ち消した軸 `u = x + slant*y` 上で測る（slantは長い辺から自動推定＝0.8）。
  下端揃え＋上端合わせの縦伸ばし（デフォルトON、`--no-stretch`で無効）。
  縦伸ばしは傾きを保つため x シアーで補正する: `x' = x + slant(1-s)(y-yBase)`
  `--layout stack` で横一列にせず縦伸ばしだけかける（改行版用）
  `node tool/reflow.js logo_clean.svg --out logo_clean_h.svg --render tool/out/preview_h.png`
  注意: convert.js のSVGパーサは円弧(A)未対応なので、logo_clean.svg を convert.js に
  再入力することはできない。reflow.js は M/L/A/Z を独自にパースしている
- `tool/weight.js` — 水平ストロークの太さ揃え。クリーンSVGから直線＋頂点の構造を復元し、
  水平線の y を動かして太さを目標値に揃え、頂点を交点で引き直してフィレットし直す。
  帯 `--band 33-50` の外（意図的に細い/太いディテール）は触らない。
  目標は長さ重みつき中央値（この logo では 41.07）。外側にインクが無い辺（＝字のシルエット）は
  動かさず反対側を動かす。このインク判定は1行の範囲に限る（改行版で次の行を誤検出しないため）。
  **ユーザー承認済み・適用済み**（2026-07-31）
- `tool/compare.js` — before/after を1枚のPNGに並べる。`--zoom x,y,w,h` で拡大窓を追加
  （赤タブ=before / 青タブ=after）。指摘→修正のループで結果を見せるのに使う
- `tool/index.html` — ブラウザ版プレビューツール（`open tool/index.html` で開く。サーバー不要）
  線分を延長直線で表示（同色=平行グループ、橙=固有角度として維持）
- `tool/logo.png` — .ai から抽出した元画像（1122x1402）
- `logo_clean.svg` — 現在の変換結果

## 主要パラメータ（convert.js / ブラウザ版スライダー共通）

- `--par` 平行化許容(°) デフォルト3 — この範囲内の角度を同一クラスタに統合し厳密に平行化
- `--horiz` 水平スナップ許容(°) デフォルト4 — 水平に近いクラスタを0°へ吸着
- `--eps` 輪郭単純化、`--minlen` 短辺除去、`--radius` 角丸半径(px)、`--speck` ゴミ除去面積
- `--width-mm` 出力SVGの実寸幅（デフォルト180）、`--mirror` 左右反転

## ユーザーの確定済み方針

- わざと角度を変えている箇所は維持する（クラスタ単独の固有角度は動かさない）
- 平行っぽい対辺は厳密に平行へ、ほぼ水平の線は水平0°へ
- アイランド（閉じた白抜き8箇所）は印刷技法で対応済みのためブリッジ不要
- 曲線（風の尾など）は直線化してよい
