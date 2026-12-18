// -----------------------------------------------------------------------------
// 投影片下載（HTML／PDF）
// HTML：把目前 deck、圖片與檢視器所需函式庫（Fabric、KaTeX＋字型、highlight.js、結構繪圖）
// 全部內嵌成單一檔案，離線即可開啟。PDF：把同一份 HTML 載入隱藏 iframe，逐頁轉成圖片後組成 PDF。
// 動畫投影片由呼叫端擷取目前幀的圖片；未載入的動畫以程式碼佔位。
// -----------------------------------------------------------------------------
(function (root) {
  const SLIDE_W = 1280;
  const SLIDE_H = 720;
  const STRUCTURE_SCRIPTS = [
    'draw/draw_array_utils.js', 'draw/draw_block.js', 'draw/draw_array_outerframe.js',
    'draw/draw_array_hintWidget.js', 'draw/draw_array_normal.js', 'draw/draw_array_heap.js',
    'draw/draw_array_segment_tree.js', 'draw/draw_array_BIT.js', 'draw/draw_array_disk.js',
    'draw/draw_array_stack.js', 'draw/draw_array_queue.js', 'slide-structures.js'
  ];
  // Fabric 5.3 會設定瀏覽器不接受的 textBaseline = 'alphabetical'（每畫一段字就一個警告）。
  // 略過這個無效設定與原本被忽略的結果相同，只是不再產生大量警告拖慢繪製。
  const TEXT_BASELINE_PATCH = `(function(){var d=Object.getOwnPropertyDescriptor(CanvasRenderingContext2D.prototype,'textBaseline');
if(!d||!d.set)return;Object.defineProperty(CanvasRenderingContext2D.prototype,'textBaseline',{configurable:true,enumerable:d.enumerable,
get:d.get,set:function(v){if(v!=='alphabetical')d.set.call(this,v);}});})();`;

  function assetUrl(path) {
    return new URL(path, root.location.origin + '/').href;
  }

  async function fetchText(path) {
    const response = await fetch(assetUrl(path));
    if (!response.ok) throw new Error(`無法讀取 ${path}（${response.status}）`);
    return response.text();
  }

  async function fetchBase64(path) {
    const response = await fetch(assetUrl(path));
    if (!response.ok) throw new Error(`無法讀取 ${path}（${response.status}）`);
    const bytes = new Uint8Array(await response.arrayBuffer());
    let binary = '';
    for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(binary);
  }

  // KaTeX 字型只內嵌 woff2。
  async function katexCss() {
    const css = await fetchText('/vendor/katex/katex.min.css');
    const blocks = css.match(/@font-face\{[^}]*\}/g) || [];
    const fonts = new Map();
    await Promise.all(blocks.map(async block => {
      const name = block.match(/url\(fonts\/([^)]+?\.woff2)\)/)?.[1];
      if (name && !fonts.has(name)) fonts.set(name, await fetchBase64(`/vendor/katex/fonts/${name}`));
    }));
    return css.replace(/@font-face\{[^}]*\}/g, block => {
      const name = block.match(/url\(fonts\/([^)]+?\.woff2)\)/)?.[1];
      return name ? block.replace(/src:[^;}]+/, `src:url(data:font/woff2;base64,${fonts.get(name)}) format("woff2")`) : block;
    });
  }

  let libraryPromise = null;
  function libraries() {
    if (!libraryPromise) {
      libraryPromise = (async () => {
        const [katexStyles, monokai, viewerCss, fabricJs, katexJs, highlightJs, structureJs, rasterJs, pdfJs, viewerJs] = await Promise.all([
          katexCss(),
          fetchText('/vendor/reveal/plugin/highlight/monokai.css'),
          fetchText('/slide-export-viewer.css'),
          fetchText('/vendor/fabric/fabric.min.js'),
          fetchText('/vendor/katex/katex.min.js'),
          fetchText('/vendor/reveal/plugin/highlight.js'),
          Promise.all(STRUCTURE_SCRIPTS.map(path => fetchText(`/${path}`))).then(parts => parts.join('\n;\n')),
          fetchText('/dom-raster.js'),
          fetchText('/slide-pdf.js'),
          fetchText('/slide-export-viewer.js')
        ]);
        return { katexStyles, monokai, viewerCss, scripts: [TEXT_BASELINE_PATCH, fabricJs, katexJs, highlightJs, structureJs, rasterJs, pdfJs, viewerJs] };
      })();
      libraryPromise.catch(() => { libraryPromise = null; });
    }
    return libraryPromise;
  }

  function level(value, fallback) {
    const number = Number(value);
    return Number.isFinite(number) && value !== null && value !== '' ? number : fallback;
  }

  // 與編輯器相同：Fabric 物件缺 layerIndex 時為 1000 + 順序，元件為 2000 + 順序。
  function canvasSlideData(slide) {
    const canvas = slide.canvas || {};
    const objects = (Array.isArray(canvas.objects) ? canvas.objects : [])
      .map((object, index) => ({ ...object, _level: level(object?.layerIndex, 1000 + index) }))
      .sort((a, b) => a._level - b._level);
    const widgets = (Array.isArray(slide.widgets) ? slide.widgets : [])
      .map((widget, index) => ({ ...widget, _level: level(widget?.layerIndex, 2000 + index) }));
    const background = typeof canvas.background === 'string' ? canvas.background
      : (typeof canvas.backgroundColor === 'string' ? canvas.backgroundColor : '');
    return { type: 'canvas', background, objects, widgets };
  }

  async function slidesData(deck, captureAnimation, onProgress) {
    const entries = (deck.groups || []).flatMap(group => group.slides || []);
    const result = [];
    for (let i = 0; i < entries.length; i += 1) {
      const slide = entries[i];
      onProgress?.('slides', i, entries.length);
      if (slide.kind === 'algorithm-animation') {
        let src = null;
        try { src = captureAnimation ? await captureAnimation(slide) : null; } catch (error) { console.warn('動畫擷取失敗', error); }
        result.push(src ? { type: 'image', src, background: '#fbfcfa' }
          : { type: 'animation', code: String(slide.animation?.code || '').slice(0, 6000) });
      } else {
        result.push(canvasSlideData(slide));
      }
    }
    return result;
  }

  function scriptText(js) {
    return String(js).replace(/<\/(script)/gi, '<\\/$1');
  }

  function jsonText(value) {
    return JSON.stringify(value).replace(/</g, '\\u003c').replace(/[\u2028\u2029]/g, ch => `\\u${ch.charCodeAt(0).toString(16)}`);
  }

  function escapeHtml(text) {
    return String(text).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);
  }

  // options: deck、title、captureAnimation(slide) → data URL 或 null、onProgress(stage, done, total)
  async function buildHtml(options) {
    const lib = await libraries();
    const title = String(options.title || '投影片').trim() || '投影片';
    const slides = await slidesData(options.deck, options.captureAnimation, options.onProgress);
    const data = { version: 1, title, width: SLIDE_W, height: SLIDE_H, slides };
    return [
      '<!doctype html>\n<html lang="zh-Hant">\n<head>\n<meta charset="utf-8">\n',
      '<meta name="viewport" content="width=device-width, initial-scale=1">\n',
      `<meta name="generator" content="AlgoShowMaker">\n<title>${escapeHtml(title)}</title>\n`,
      `<style>${lib.katexStyles}</style>\n<style>${lib.monokai}</style>\n<style>${lib.viewerCss}</style>\n</head>\n<body>\n`,
      '<div id="viewport"><div id="deck"></div></div>\n',
      '<div id="toolbar">',
      '<button id="btn-full" type="button" title="全螢幕 (F)">全螢幕</button>',
      '<button id="btn-html" type="button" title="把這份投影片存成單一 HTML 檔，離線也能開">下載 HTML</button>',
      '<button id="btn-pdf" type="button" title="下載 PDF（每頁一張）">下載 PDF</button>',
      '</div>\n<div id="controls">',
      '<button id="btn-first" type="button" title="第一張 (Home)">&#8676;</button>',
      '<button id="btn-prev" type="button" title="上一張 (← / ↑ / PageUp)">&#8592;</button>',
      '<span id="counter"></span>',
      '<button id="btn-next" type="button" title="下一張 (→ / ↓ / 空白鍵 / PageDown)">&#8594;</button>',
      '<button id="btn-last" type="button" title="最後一張 (End)">&#8677;</button>',
      '</div>\n<div id="progress"></div>\n',
      `<script id="asm-export-data" type="application/json">${jsonText(data)}</script>\n`,
      ...lib.scripts.map(js => `<script>${scriptText(js)}</script>\n`),
      '</body>\n</html>\n'
    ].join('');
  }

  async function exportHtml(options) {
    return new Blob([await buildHtml(options)], { type: 'text/html;charset=utf-8' });
  }

  // 在隱藏 iframe 載入匯出的 HTML，使用檢視器本身的繪製與 PDF 轉換，確保 PDF 與 HTML 內容一致。
  async function exportPdf(options) {
    const html = await buildHtml(options);
    const url = URL.createObjectURL(new Blob([html], { type: 'text/html;charset=utf-8' }));
    const frame = document.createElement('iframe');
    frame.setAttribute('aria-hidden', 'true');
    frame.tabIndex = -1;
    Object.assign(frame.style, {
      position: 'fixed', left: '-20000px', top: '0', width: `${SLIDE_W}px`, height: `${SLIDE_H}px`,
      border: '0', opacity: '0', pointerEvents: 'none'
    });
    try {
      await new Promise((resolve, reject) => {
        frame.onload = resolve;
        frame.onerror = () => reject(new Error('無法載入匯出內容'));
        frame.src = url;
        document.body.appendChild(frame);
      });
      const viewer = frame.contentWindow.ASMExportViewer;
      if (!viewer) throw new Error('匯出內容沒有正確載入');
      await viewer.ready;
      return await viewer.toPdf((done, total) => options.onProgress?.('pdf', done, total));
    } finally {
      frame.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    }
  }

  function safeFilename(title, ext) {
    const name = String(title || '').trim().replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').replace(/[. ]+$/g, '') || '未命名投影片';
    return `${/^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(name) ? '_' : ''}${name}.${ext}`;
  }

  function download(blob, filename) {
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = filename;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
  }

  root.ASMSlideExport = { buildHtml, exportHtml, exportPdf, safeFilename, download, canvasSlideData };
})(typeof window !== 'undefined' ? window : globalThis);
