# 投影片下載 HTML／PDF（2026-12-19）

分支：`claude/slides-export-html-pdf`（基準：本機 `intergration` fe885f16）。驗證分級：V1（非動畫前端、匯出邏輯），動畫只讀取目前畫面，不改 trace／播放。

## 需求

- 左側控制欄新增下載按鈕（下載圖示），選單提供 HTML 與 PDF。
- HTML：完全靜態的離線投影片，箭頭、滾輪只切換頁序；不需網路與伺服器。
- PDF：每張投影片一頁。
- 動畫投影片暫不重現播放，擷取匯出當下顯示的那一幀。

## 實作

| 檔案 | 內容 |
|---|---|
| `public/slide-export.js` | 讀取目前 deck，內嵌 Fabric、KaTeX（woff2 字型）、reveal highlight、`draw/*` 與 `slide-structures.js`，組成單一 HTML；PDF 在隱藏 iframe 載入同一份 HTML 後逐頁轉圖 |
| `public/slide-export-viewer.js/.css` | 內嵌於匯出檔的檢視器：Fabric 物件與元件依 layerIndex 交錯（同 `slide-fabric-layers.js`）；方向鍵、PageUp/Down、Home/End、滾輪（一次手勢一頁）、觸控滑動；檔內另有「下載 HTML／PDF」 |
| `public/dom-raster.js` | DOM → SVG foreignObject → canvas；帶入祖先 class 與整頁 CSS（url 轉 data URL）；`viewport` 選項以整個視窗排版再裁切，讓 `vh`、`%` 與畫面一致 |
| `public/slide-pdf.js` | 無相依的 PDF 寫出器，每頁一張 JPEG（DCTDecode），960×540 pt |
| `slides.html／slides.css／slides.js` | 按鈕、選單（Esc／點外部關閉）、進度提示；公開檢視顯示條件同 `#exportDeckBtn` |

動畫擷取：`#canvasWrapper`（畫布＋程式碼框，不含播放列）。動畫 iframe 只在顯示中的投影片有版面、未開啟過的甚至未載入，因此匯出時逐一切到各張動畫投影片，等畫好後擷取目前那一幀，結束後回到原本投影片；原本那張動畫在匯出期間不被回收，保留播放位置。尚未編譯／建立中／編譯失敗的動畫沒有畫面，匯出為程式碼佔位頁。

## 驗證

- 語法：`node --check` 五個新／改 JS。
- 新增 `tests/deck-download-html-pdf.browser.test.js`：HTML 以 `file:` 開啟且攔下所有網路請求仍可顯示；程式碼行號、KaTeX、結構 SVG、鍵盤與滾輪換頁、動畫佔位；編輯器 PDF 與離線檔 PDF 各 3 頁。通過。
- 既有相關：`export-filename.browser.test.js`、`sample-view-actions.browser.test.js` 通過。
- 實機（隨機埠 3187 獨立服務）：八皇后範例逐步到第 6 幀後匯出，HTML 與 PDF 的動畫頁都與畫面相同；23 頁 PDF 約 35 秒、3.9 MB。
- 追加（同日）：停在第 1 張、另一張動畫停在第 6/54 幀時匯出，三張動畫頁全部為截圖，第 6 幀與畫面一致，匯出後回到原投影片。

## 未做／限制

- 未啟動演算法驗證集，未操作 3000／3100 服務；需主代理整合時再驗。
- 片段動畫（fragment）、TTS 不匯出；YouTube 元件為連結。
- 匯出 HTML 的字型依開啟端系統字型（Microsoft JhengHei 等）。
