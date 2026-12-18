// -----------------------------------------------------------------------------
// 投影片 PDF 產生器
// 每頁一張 JPEG（DCTDecode 直接內嵌，不重新編碼），頁面為 16:9 的 960 × 540 pt。
// 只需要瀏覽器內建的 canvas 與 Blob，不依賴外部 PDF 函式庫。
// -----------------------------------------------------------------------------
(function (root) {
  const encoder = new TextEncoder();

  function jpegSize(bytes) {
    // 讀取 SOF 標記取得像素寬高。
    let offset = 2;
    while (offset + 9 < bytes.length) {
      if (bytes[offset] !== 0xff) { offset += 1; continue; }
      const marker = bytes[offset + 1];
      const length = (bytes[offset + 2] << 8) | bytes[offset + 3];
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
        return { height: (bytes[offset + 5] << 8) | bytes[offset + 6], width: (bytes[offset + 7] << 8) | bytes[offset + 8] };
      }
      offset += 2 + length;
    }
    throw new Error('JPEG 格式無法辨識');
  }

  function pdfString(text) {
    // UTF-16BE 十六進位字串，供中文標題使用。
    let hex = 'FEFF';
    for (const ch of String(text || '')) {
      const code = ch.codePointAt(0);
      if (code > 0xffff) {
        const v = code - 0x10000;
        hex += (0xd800 + (v >> 10)).toString(16).padStart(4, '0') + (0xdc00 + (v & 0x3ff)).toString(16).padStart(4, '0');
      } else hex += code.toString(16).padStart(4, '0');
    }
    return `<${hex.toUpperCase()}>`;
  }

  // pages: Array<Uint8Array>（JPEG 位元組）。回傳 application/pdf 的 Blob。
  function fromJpegs(pages, options = {}) {
    const pageWidth = options.pageWidth || 960;
    const pageHeight = options.pageHeight || 540;
    const chunks = [];
    const offsets = [];
    let length = 0;
    const push = part => {
      const bytes = typeof part === 'string' ? encoder.encode(part) : part;
      chunks.push(bytes);
      length += bytes.length;
    };
    const object = (id, body) => {
      offsets[id] = length;
      push(`${id} 0 obj\n`);
      body.forEach(push);
      push('\nendobj\n');
    };

    // 物件編號：1 Catalog、2 Pages、3 Info；每頁 3 個物件（Page、Content、Image）。
    const pageIds = pages.map((_, index) => 4 + index * 3);
    push('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n');
    object(1, ['<< /Type /Catalog /Pages 2 0 R >>']);
    object(2, [`<< /Type /Pages /Count ${pages.length} /Kids [${pageIds.map(id => `${id} 0 R`).join(' ')}] >>`]);
    object(3, [`<< /Title ${pdfString(options.title || '')} /Producer (AlgoShowMaker) >>`]);
    pages.forEach((jpeg, index) => {
      const pageId = pageIds[index];
      const contentId = pageId + 1;
      const imageId = pageId + 2;
      const size = jpegSize(jpeg);
      const content = `q ${pageWidth} 0 0 ${pageHeight} 0 0 cm /Im0 Do Q`;
      object(pageId, [`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pageWidth} ${pageHeight}] `
        + `/Resources << /XObject << /Im0 ${imageId} 0 R >> >> /Contents ${contentId} 0 R >>`]);
      object(contentId, [`<< /Length ${content.length} >>\nstream\n${content}\nendstream`]);
      object(imageId, [`<< /Type /XObject /Subtype /Image /Width ${size.width} /Height ${size.height} `
        + `/ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpeg.length} >>\nstream\n`,
      jpeg, '\nendstream']);
    });
    const count = 4 + pages.length * 3;
    const xref = length;
    let table = `xref\n0 ${count}\n0000000000 65535 f \n`;
    for (let id = 1; id < count; id += 1) table += `${String(offsets[id]).padStart(10, '0')} 00000 n \n`;
    push(table);
    push(`trailer\n<< /Size ${count} /Root 1 0 R /Info 3 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
    return new Blob(chunks, { type: 'application/pdf' });
  }

  async function canvasToJpeg(canvas, quality = 0.9) {
    const blob = await new Promise((resolve, reject) => canvas.toBlob(
      result => (result ? resolve(result) : reject(new Error('無法把投影片轉成 JPEG'))), 'image/jpeg', quality));
    return new Uint8Array(await blob.arrayBuffer());
  }

  root.ASMSlidePdf = { fromJpegs, canvasToJpeg };
})(typeof window !== 'undefined' ? window : globalThis);
