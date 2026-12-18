// -----------------------------------------------------------------------------
// DOM 轉圖片
// 把頁面上的一個元素（連同祖先的 class 與整頁 CSS）序列化成 SVG foreignObject，再畫進 canvas。
// 用於匯出：擷取動畫 iframe 目前的畫面，以及把離線投影片逐頁轉成 PDF 圖片。
// 同一份函式可處理其他同源文件（例如動畫 iframe）的元素，CSS 與字型會轉成 data URL 一起帶入。
// -----------------------------------------------------------------------------
(function (root) {
  const XHTML = 'http://www.w3.org/1999/xhtml';
  const URL_PATTERN = /url\(\s*(['"]?)([^'")]+)\1\s*\)/g;

  function blobToDataUrl(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(blob);
    });
  }

  function createSession() {
    return { urls: new Map(), css: new Map() };
  }

  function toDataUrl(session, url) {
    if (!url || /^(data:|#)/.test(url)) return Promise.resolve(url);
    if (!session.urls.has(url)) {
      session.urls.set(url, fetch(url)
        .then(response => (response.ok ? response.blob() : null))
        .then(blob => (blob ? blobToDataUrl(blob) : url))
        .catch(() => url));
    }
    return session.urls.get(url);
  }

  // @font-face 只保留第一個來源（通常是 woff2），避免同一字型以三種格式重複內嵌。
  function firstFontSource(css) {
    return css.replace(/@font-face\s*\{[^}]*\}/g, block => block.replace(/src\s*:\s*([^;}]+)/, (match, list) => {
      const first = list.match(/url\([^)]*\)(\s*format\([^)]*\))?/);
      return first ? `src: ${first[0]}` : match;
    }));
  }

  async function inlineCssUrls(session, css, base) {
    css = firstFontSource(css);
    const urls = new Set();
    css.replace(URL_PATTERN, (match, quote, url) => {
      if (!/^(data:|#)/.test(url)) urls.add(url);
      return match;
    });
    const resolved = new Map();
    await Promise.all(Array.from(urls, async url => {
      let absolute = url;
      try { absolute = new URL(url, base).href; } catch {}
      resolved.set(url, await toDataUrl(session, absolute));
    }));
    return css.replace(URL_PATTERN, (match, quote, url) => (resolved.has(url) ? `url("${resolved.get(url)}")` : match));
  }

  function documentCss(session, doc) {
    if (!session.css.has(doc)) {
      session.css.set(doc, (async () => {
        const parts = [];
        for (const sheet of Array.from(doc.styleSheets)) {
          let rules = null;
          try { rules = sheet.cssRules; } catch { rules = null; }
          if (!rules) continue;
          const text = Array.from(rules, rule => rule.cssText).join('\n');
          parts.push(await inlineCssUrls(session, text, sheet.href || doc.baseURI));
        }
        return parts.join('\n');
      })());
    }
    return session.css.get(doc);
  }

  function important(declarations) {
    return Object.entries(declarations).map(([key, value]) => `${key}:${value} !important`).join(';');
  }

  function appendStyle(element, text) {
    const current = element.getAttribute('style');
    element.setAttribute('style', current ? `${current};${text}` : text);
  }

  // -----------------------------------------------------------------------------
  // 複製節點
  // 隱藏元素略過；canvas 轉成圖片；捲動位置改以子元素的相對位移保存，序列化後畫面仍停在原處。
  // -----------------------------------------------------------------------------
  function cloneTree(node, images) {
    if (node.nodeType === 3) return node.cloneNode(false);
    if (node.nodeType !== 1) return null;
    const tag = node.localName;
    if (['script', 'noscript', 'template', 'style', 'link'].includes(tag)) return null;
    const view = node.ownerDocument.defaultView;
    const computed = view ? view.getComputedStyle(node) : null;
    if (computed && computed.display === 'none') return null;

    if (tag === 'canvas') {
      const img = node.ownerDocument.createElementNS(XHTML, 'img');
      for (const name of ['class', 'id', 'style']) if (node.hasAttribute(name)) img.setAttribute(name, node.getAttribute(name));
      try { img.setAttribute('src', node.toDataURL('image/png')); } catch {}
      if (node.clientWidth && node.clientHeight) {
        appendStyle(img, `width:${node.clientWidth}px;height:${node.clientHeight}px`);
      }
      return img;
    }
    if (tag === 'iframe' || tag === 'video' || tag === 'object' || tag === 'embed') {
      const box = node.ownerDocument.createElementNS(XHTML, 'div');
      for (const name of ['class', 'id', 'style']) if (node.hasAttribute(name)) box.setAttribute(name, node.getAttribute(name));
      return box;
    }

    const clone = node.cloneNode(false);
    if (tag === 'img' && node.currentSrc) {
      clone.setAttribute('src', node.currentSrc);
      images.push(clone);
    } else if (tag === 'image') {
      images.push(clone);
    }
    if ((tag === 'input' || tag === 'textarea') && 'value' in node) {
      if (tag === 'textarea') clone.textContent = node.value;
      else clone.setAttribute('value', node.value);
    }

    const scrollTop = node.scrollTop || 0;
    const scrollLeft = node.scrollLeft || 0;
    for (const child of Array.from(node.childNodes)) {
      const copy = cloneTree(child, images);
      if (!copy) continue;
      if ((scrollTop || scrollLeft) && copy.nodeType === 1 && view) {
        const style = view.getComputedStyle(child);
        const top = parseFloat(style.top) || 0;
        const left = parseFloat(style.left) || 0;
        const position = style.position === 'static' ? 'relative' : style.position;
        appendStyle(copy, important({
          position, top: `${top - scrollTop}px`, left: `${left - scrollLeft}px`, bottom: 'auto', right: 'auto'
        }));
      }
      clone.appendChild(copy);
    }
    return clone;
  }

  async function inlineImages(session, images) {
    await Promise.all(images.map(async el => {
      if (el.localName === 'img') {
        const src = el.getAttribute('src');
        if (src && !src.startsWith('data:')) el.setAttribute('src', await toDataUrl(session, src));
        el.removeAttribute('srcset');
        return;
      }
      for (const name of ['href', 'xlink:href']) {
        const value = el.getAttribute(name);
        if (value && !/^(data:|#)/.test(value)) el.setAttribute(name, await toDataUrl(session, new URL(value, el.ownerDocument.baseURI).href));
      }
    }));
  }

  function sizeOf(element) {
    const width = element.offsetWidth || element.clientWidth || element.getBoundingClientRect().width;
    const height = element.offsetHeight || element.clientHeight || element.getBoundingClientRect().height;
    return { width: Math.round(width), height: Math.round(height) };
  }

  function loadImage(url) {
    return new Promise((resolve, reject) => {
      const image = new Image();
      image.onload = () => resolve(image);
      image.onerror = () => reject(new Error('無法把畫面轉成圖片'));
      image.src = url;
    });
  }

  // -----------------------------------------------------------------------------
  // 公開入口
  // 目標元素放在原本的祖先鏈中（保留 class／id，讓 CSS 選擇器照樣命中），祖先只留版面中性的外框。
  // options: width / height（版面尺寸，預設取目前大小）、viewport、scale、background、extraCss、session。
  // -----------------------------------------------------------------------------
  async function rasterize(element, options = {}) {
    const doc = element.ownerDocument;
    const session = options.session || createSession();
    const live = sizeOf(element);
    const width = Math.max(1, Math.round(options.width || live.width || 1280));
    const height = Math.max(1, Math.round(options.height || live.height || 720));
    const scale = options.scale || 2;
    const images = [];
    // viewport：在整個文件視窗大小下排版（vh、% 等單位與畫面一致），再裁出目標所在範圍。
    const docRoot = doc.documentElement;
    const useViewport = options.viewport && docRoot.clientWidth > 0 && docRoot.clientHeight > 0;
    const rect = useViewport ? element.getBoundingClientRect() : null;
    const pageWidth = useViewport ? docRoot.clientWidth : width;
    const pageHeight = useViewport ? docRoot.clientHeight : height;
    const offsetX = useViewport ? rect.left : 0;
    const offsetY = useViewport ? rect.top : 0;
    const liveDisplay = doc.defaultView?.getComputedStyle(element).display;

    const target = cloneTree(element, images) || doc.createElementNS(XHTML, 'div');
    if (target.nodeType === 1) {
      appendStyle(target, important({
        position: 'absolute', left: `${offsetX}px`, top: `${offsetY}px`, right: 'auto', bottom: 'auto', margin: '0',
        width: `${width}px`, height: `${height}px`, transform: 'none', visibility: 'visible', opacity: '1',
        display: options.display || (liveDisplay && liveDisplay !== 'none' ? liveDisplay : 'block')
      }));
    }
    let outer = target;
    for (let ancestor = element.parentElement; ancestor; ancestor = ancestor.parentElement) {
      const shell = ancestor.cloneNode(false);
      appendStyle(shell, important({
        display: 'block', position: 'relative', margin: '0', padding: '0', border: '0', transform: 'none',
        left: '0', top: '0', width: `${pageWidth}px`, height: `${pageHeight}px`, 'min-width': '0', 'min-height': '0',
        'max-width': 'none', 'max-height': 'none', overflow: 'hidden', 'clip-path': 'none', filter: 'none',
        opacity: '1', visibility: 'visible', background: 'transparent', 'box-shadow': 'none'
      }));
      shell.appendChild(outer);
      outer = shell;
    }

    const style = doc.createElementNS(XHTML, 'style');
    style.textContent = `${await documentCss(session, doc)}\n${options.extraCss || ''}`;
    outer.insertBefore(style, outer.firstChild);
    await inlineImages(session, images);

    const markup = new XMLSerializer().serializeToString(outer);
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${pageWidth}" height="${pageHeight}" viewBox="0 0 ${pageWidth} ${pageHeight}">`
      + `<foreignObject x="0" y="0" width="${pageWidth}" height="${pageHeight}">${markup}</foreignObject></svg>`;
    const image = await loadImage(`data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`);
    try { await image.decode(); } catch {}

    const canvas = document.createElement('canvas');
    canvas.width = Math.round(width * scale);
    canvas.height = Math.round(height * scale);
    const context = canvas.getContext('2d');
    context.scale(scale, scale);
    if (options.background) {
      context.fillStyle = options.background;
      context.fillRect(0, 0, width, height);
    }
    // 以目的解析度繪製整張 SVG 再位移裁切，避免先以 1 倍點陣化後放大而模糊。
    context.beginPath();
    context.rect(0, 0, width, height);
    context.clip();
    context.drawImage(image, -offsetX, -offsetY, pageWidth, pageHeight);
    return canvas;
  }

  root.ASMDomRaster = { rasterize, createSession };
})(typeof window !== 'undefined' ? window : globalThis);
