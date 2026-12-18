// -----------------------------------------------------------------------------
// 離線投影片檢視器（內嵌在匯出的 HTML 中執行）
// 讀取 #asm-export-data 的投影片資料：Fabric 物件以 Fabric.js 畫成圖層，程式碼／LaTeX／結構元件
// 以編輯器相同的函式庫畫成 DOM，並依 layerIndex 交錯堆疊（同 slide-fabric-layers.js）。
// 動畫頁在匯出時已擷取成目前幀的圖片。箭頭、滾輪與觸控只切換頁序。
// -----------------------------------------------------------------------------
(function () {
  const dataEl = document.getElementById('asm-export-data');
  if (!dataEl) return;
  // 「下載 HTML」存的是尚未繪製的原始檔，重新開啟時與匯出檔完全相同。
  const SOURCE_HTML = `<!doctype html>\n${document.documentElement.outerHTML}`;
  const exported = JSON.parse(dataEl.textContent);
  const slides = exported.slides || [];
  const W = 1280;
  const H = 720;
  const deck = document.getElementById('deck');
  const highlighter = window.RevealHighlight ? window.RevealHighlight() : null;
  const RASTER = Math.min(3, Math.max(2, Math.ceil((window.devicePixelRatio || 1)
    * Math.max(1, (window.screen?.width || W) / W) * 2) / 2));
  const $ = id => document.getElementById(id);
  let current = 0;

  // ---------------------------------------------------------------- 版面與換頁
  function fit() {
    const scale = Math.min(window.innerWidth / W, window.innerHeight / H) || 1;
    deck.style.transform = `translate(-50%, -50%) scale(${scale})`;
  }

  const els = slides.map(() => {
    const el = document.createElement('section');
    el.className = 'slide';
    el.innerHTML = '<div class="loading">載入中…</div>';
    deck.appendChild(el);
    return el;
  });

  function show(index) {
    if (!slides.length) return;
    index = Math.max(0, Math.min(slides.length - 1, index));
    els[current].classList.remove('current');
    current = index;
    els[current].classList.add('current');
    $('counter').textContent = `${current + 1} / ${slides.length}`;
    $('progress').style.width = `${((current + 1) / slides.length) * 100}%`;
    $('btn-prev').disabled = $('btn-first').disabled = current === 0;
    $('btn-next').disabled = $('btn-last').disabled = current === slides.length - 1;
    if (location.hash !== `#${current + 1}`) history.replaceState(null, '', `#${current + 1}`);
    ensureRendered(current).then(() => { ensureRendered(current + 1); ensureRendered(current - 1); });
  }

  function toggleFullscreen() {
    if (document.fullscreenElement) document.exitFullscreen();
    else document.documentElement.requestFullscreen?.();
  }

  function bindControls() {
    window.addEventListener('resize', fit);
    window.addEventListener('hashchange', () => {
      const n = parseInt(location.hash.slice(1), 10);
      if (Number.isFinite(n) && n - 1 !== current) show(n - 1);
    });
    $('btn-first').onclick = () => show(0);
    $('btn-prev').onclick = () => show(current - 1);
    $('btn-next').onclick = () => show(current + 1);
    $('btn-last').onclick = () => show(slides.length - 1);
    $('btn-full').onclick = toggleFullscreen;
    $('btn-html').onclick = saveHtml;
    $('btn-pdf').onclick = savePdf;

    document.addEventListener('keydown', event => {
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      const key = event.key;
      if (['ArrowRight', 'ArrowDown', 'PageDown', ' ', 'Enter', 'n', 'N'].includes(key)) show(current + 1);
      else if (['ArrowLeft', 'ArrowUp', 'PageUp', 'Backspace', 'p', 'P'].includes(key)) show(current - 1);
      else if (key === 'Home') show(0);
      else if (key === 'End') show(slides.length - 1);
      else if (key === 'f' || key === 'F') toggleFullscreen();
      else return;
      event.preventDefault();
    });

    // 一次滾動手勢換一頁：觸控板會連續送出許多小事件，停頓後才接受下一次。
    let wheelLock = 0;
    let wheelSum = 0;
    window.addEventListener('wheel', event => {
      if (event.ctrlKey) return;
      event.preventDefault();
      const now = Date.now();
      if (now < wheelLock) { wheelLock = now + 180; return; }
      wheelSum += Math.abs(event.deltaY) > Math.abs(event.deltaX) ? event.deltaY : event.deltaX;
      if (Math.abs(wheelSum) < 30) return;
      show(current + (wheelSum > 0 ? 1 : -1));
      wheelSum = 0;
      wheelLock = now + 450;
    }, { passive: false });

    let touchX = null;
    let touchY = null;
    window.addEventListener('touchstart', event => {
      touchX = event.touches[0].clientX;
      touchY = event.touches[0].clientY;
    }, { passive: true });
    window.addEventListener('touchend', event => {
      if (touchX === null) return;
      const dx = event.changedTouches[0].clientX - touchX;
      const dy = event.changedTouches[0].clientY - touchY;
      if (Math.max(Math.abs(dx), Math.abs(dy)) > 40) show(current + ((Math.abs(dx) > Math.abs(dy) ? dx : dy) < 0 ? 1 : -1));
      touchX = null;
    });

    let idle = 0;
    window.addEventListener('mousemove', () => {
      document.body.classList.remove('hide-ui');
      clearTimeout(idle);
      idle = setTimeout(() => document.body.classList.add('hide-ui'), 2500);
    });
  }

  // ---------------------------------------------------------------- 下載
  function safeName(ext) {
    const name = String(exported.title || '投影片').replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').replace(/[. ]+$/g, '').trim();
    return `${name || '投影片'}.${ext}`;
  }

  function download(blob, filename) {
    const anchor = document.createElement('a');
    anchor.href = URL.createObjectURL(blob);
    anchor.download = filename;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(anchor.href), 30000);
  }

  function saveHtml() {
    download(new Blob([SOURCE_HTML], { type: 'text/html;charset=utf-8' }), safeName('html'));
  }

  async function renderAll() {
    for (let i = 0; i < slides.length; i += 1) await ensureRendered(i);
  }

  // 逐頁轉成 JPEG 後組成 PDF；onProgress(done, total) 供外部顯示進度。
  async function toPdf(onProgress = () => {}) {
    if (!window.ASMDomRaster || !window.ASMSlidePdf) throw new Error('缺少 PDF 轉換程式');
    await renderAll();
    const session = window.ASMDomRaster.createSession();
    const pages = [];
    for (let i = 0; i < els.length; i += 1) {
      onProgress(i, els.length);
      const canvas = await window.ASMDomRaster.rasterize(els[i], { width: W, height: H, scale: 2, background: '#ffffff', session });
      pages.push(await window.ASMSlidePdf.canvasToJpeg(canvas, 0.9));
    }
    onProgress(els.length, els.length);
    return window.ASMSlidePdf.fromJpegs(pages, { title: exported.title });
  }

  async function savePdf() {
    const button = $('btn-pdf');
    const label = button.textContent;
    button.disabled = true;
    try {
      const blob = await toPdf((done, total) => { button.textContent = `PDF ${done}/${total}`; });
      download(blob, safeName('pdf'));
    } catch (error) {
      console.error(error);
      alert(`無法產生 PDF：${error.message}\n可改用瀏覽器的列印功能另存 PDF。`);
    } finally {
      button.disabled = false;
      button.textContent = label;
    }
  }

  // ---------------------------------------------------------------- 繪製
  const rendering = new Map();
  function ensureRendered(i) {
    if (i < 0 || i >= slides.length) return Promise.resolve();
    if (!rendering.has(i)) {
      rendering.set(i, renderSlide(els[i], slides[i]).catch(error => {
        console.error('slide', i + 1, error);
        els[i].innerHTML = '';
      }));
    }
    return rendering.get(i);
  }

  async function renderSlide(el, slide) {
    if (slide.background) el.style.background = slide.background;
    if (slide.type === 'image') {
      const img = new Image();
      img.className = 'captured';
      img.alt = '';
      img.src = slide.src;
      try { await img.decode(); } catch {}
      el.innerHTML = '';
      el.appendChild(img);
      return;
    }
    if (slide.type === 'animation') {
      el.innerHTML = '';
      const box = document.createElement('div');
      box.className = 'anim-slide';
      box.innerHTML = '<h2>程式動畫</h2><p>匯出時這張動畫尚未載入，以下為程式碼。</p><pre></pre>';
      box.querySelector('pre').textContent = String(slide.code || '').split('\n')
        .filter(line => !/^\s*\/\/\s*@/.test(line)).join('\n');
      el.appendChild(box);
      return;
    }

    // Fabric 物件與元件依圖層交錯：連續的 Fabric 物件合成一張圖。
    const items = [
      ...(slide.objects || []).map(object => ({ kind: 'fabric', level: object._level, object })),
      ...(slide.widgets || []).map(widget => ({ kind: 'widget', level: widget._level, widget }))
    ].sort((a, b) => a.level - b.level);
    const parts = [];
    for (const item of items) {
      const last = parts[parts.length - 1];
      if (item.kind === 'fabric' && last?.kind === 'fabric') last.objects.push(item.object);
      else if (item.kind === 'fabric') parts.push({ kind: 'fabric', objects: [item.object] });
      else parts.push(item);
    }
    const nodes = [];
    for (const part of parts) nodes.push(part.kind === 'fabric' ? await renderFabric(part.objects) : renderWidget(part.widget));
    el.innerHTML = '';
    nodes.forEach((node, z) => { node.style.zIndex = String(z + 1); el.appendChild(node); });
    // 程式碼上色、結構 SVG 需要掛上頁面後才能量測文字。
    el.querySelectorAll('[data-pending]').forEach(node => { node.finish?.(); delete node.dataset.pending; });
  }

  function renderFabric(objects) {
    return new Promise(resolve => {
      const canvas = new fabric.StaticCanvas(document.createElement('canvas'),
        { width: W, height: H, enableRetinaScaling: false, renderOnAddRemove: false });
      canvas.setDimensions({ width: W * RASTER, height: H * RASTER }, { backstoreOnly: true });
      canvas.setZoom(RASTER);
      const clean = objects.map(object => { const copy = { ...object }; delete copy._level; return copy; });
      canvas.loadFromJSON({ version: '5.3.0', objects: clean }, () => {
        canvas.renderAll();
        const img = new Image();
        img.className = 'layer';
        img.alt = '';
        img.src = canvas.lowerCanvasEl.toDataURL('image/png');
        canvas.dispose();
        img.decode().catch(() => {}).then(() => resolve(img));
      });
    });
  }

  function box(widget, cls) {
    const el = document.createElement('div');
    el.className = `slide-widget ${cls}`;
    el.style.left = `${widget.x || 0}px`;
    el.style.top = `${widget.y || 0}px`;
    el.style.width = `${widget.w || 320}px`;
    el.style.height = `${widget.h || 180}px`;
    if (widget.fontSize) el.style.fontSize = `${widget.fontSize}px`;
    if (widget.angle || widget.skewX) {
      el.style.transformOrigin = 'center center';
      el.style.transform = `rotate(${widget.angle || 0}deg) skewX(${widget.skewX || 0}deg)`;
    }
    return el;
  }

  function stripLatex(source) {
    const text = String(source || '').replace(/(^|[^\\])\/([a-zA-Z]+)/g, '$1\\$2').trim();
    const match = text.match(/^\\\[([\s\S]*)\\\]$/) || text.match(/^\$\$([\s\S]*)\$\$$/)
      || text.match(/^\\\(([\s\S]*)\\\)$/) || text.match(/^\$([\s\S]*)\$$/);
    return match ? match[1] : text;
  }

  function renderWidget(widget) {
    const type = widget.type === 'structure' && widget.structureMode === 'table' ? 'table' : widget.type;
    if (type === 'code') {
      const el = box(widget, 'code-widget');
      el.innerHTML = '<div class="code-frame"><pre class="widget-content"><code></code></pre></div>';
      const pre = el.querySelector('pre');
      pre.style.width = `${widget.w}px`;
      pre.style.height = `${widget.h}px`;
      const code = el.querySelector('code');
      code.className = `language-${widget.language || 'cpp'}`;
      code.textContent = widget.content || '';
      const focus = typeof widget.focusLines === 'string' ? widget.focusLines.trim() : '';
      code.classList.toggle('asm-hide-line-numbers', !widget.showLineNumbers);
      if (focus || widget.showLineNumbers) code.setAttribute('data-line-numbers', focus);
      el.dataset.pending = '1';
      el.finish = () => {
        try { highlighter?.highlightBlock(code); } catch (error) { console.warn(error); }
        scrollToFocus(pre, code, focus);
      };
      return el;
    }
    if (type === 'latex') {
      const el = box(widget, 'latex-widget');
      const content = document.createElement('div');
      content.className = 'widget-content latex-content';
      content.style.left = `${-(widget.cropX || 0)}px`;
      content.style.top = `${-(widget.cropY || 0)}px`;
      content.style.transformOrigin = '0 0';
      content.style.transform = `scale(${widget.scale || 1})`;
      try { katex.render(stripLatex(widget.content), content, { throwOnError: false }); }
      catch { content.textContent = stripLatex(widget.content); }
      el.appendChild(content);
      return el;
    }
    if ((type === 'structure' || type === 'table') && window.AlgoStructureRenderer) {
      const el = box(widget, 'structure-widget');
      const content = document.createElement('div');
      content.className = 'widget-content structure-content';
      content.style.width = `${widget.w}px`;
      content.style.height = `${widget.h}px`;
      el.appendChild(content);
      const normalized = { ...widget, type: type === 'table' ? 'table' : 'structure' };
      if (type === 'table') normalized.structureMode = 'table';
      el.dataset.pending = '1';
      el.finish = () => {
        try { window.AlgoStructureRenderer.render(content, normalized); }
        catch (error) { console.warn(error); content.textContent = widget.content || ''; }
      };
      return el;
    }
    if (type === 'video') {
      const el = box(widget, 'video-widget');
      const link = document.createElement('a');
      link.className = 'widget-content video-widget';
      Object.assign(link.style, { inset: '0', width: '100%', height: '100%' });
      const id = String(widget.videoId || '');
      if (/^[A-Za-z0-9_-]{11}$/.test(id)) {
        link.href = `https://www.youtube.com/watch?v=${id}${widget.startSeconds ? `&t=${Math.floor(widget.startSeconds)}s` : ''}`;
        link.target = '_blank';
        link.rel = 'noopener';
      }
      link.innerHTML = '<span class="play">&#9654;</span><span class="vtitle"></span>';
      link.querySelector('.vtitle').textContent = widget.title || 'YouTube 影片（需網路）';
      el.appendChild(link);
      return el;
    }
    const el = box(widget, 'placeholder-widget');
    el.textContent = `此元件（${String(widget.type || '').slice(0, 40)}）在離線版不顯示`;
    return el;
  }

  // 與編輯器相同：把重點行置中於程式碼框。
  function scrollToFocus(pre, code, focus) {
    if (!focus) return;
    const total = (code.textContent || '').split('\n').length;
    const lines = [];
    focus.split(',').forEach(part => {
      const match = part.trim().match(/^(\d+)(?:-(\d+))?$/);
      if (!match) return;
      const a = Math.max(1, Math.min(total, Number(match[1])));
      const b = Math.max(1, Math.min(total, Number(match[2] || match[1])));
      for (let line = Math.min(a, b); line <= Math.max(a, b); line += 1) lines.push(line);
    });
    if (!lines.length) return;
    lines.sort((x, y) => x - y);
    const rows = code.querySelectorAll('.hljs-ln tr');
    const first = rows[lines[0] - 1];
    const last = rows[lines[lines.length - 1] - 1];
    if (!first || !last) return;
    const target = (first.offsetTop + last.offsetTop + last.offsetHeight) / 2 - pre.clientHeight / 2;
    pre.scrollTop = Math.max(0, Math.min(pre.scrollHeight - pre.clientHeight, target));
  }

  // ---------------------------------------------------------------- 啟動
  const ready = (document.fonts ? document.fonts.ready : Promise.resolve()).catch(() => {}).then(() => {
    const start = parseInt((location.hash || '').slice(1), 10);
    show(Number.isFinite(start) ? start - 1 : 0);
    return renderAll();
  });

  window.ASMExportViewer = { ready, renderAll, toPdf, slideElements: () => els.slice(), count: slides.length };
  fit();
  bindControls();
})();
