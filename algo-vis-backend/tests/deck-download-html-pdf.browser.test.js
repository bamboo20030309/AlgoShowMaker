/**
 * 測試模組：deck-download-html-pdf.browser.test
 *
 * 驗證重點：左側控制欄「下載」選單匯出離線 HTML 與 PDF。
 * HTML 必須離線可開（不載入任何外部資源）、以方向鍵／滾輪切換頁序，並畫出程式碼、LaTeX 與結構元件；
 * PDF 每張投影片一頁。未載入的動畫投影片以程式碼佔位，不讓匯出失敗。
 * 執行環境：獨立伺服器（隨機埠）與 headless 瀏覽器，deck 以路由 fixture 提供，不讀寫使用者資料。
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const net = require('node:net');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { chromium } = require('playwright');

const deck = {
  groups: [
    { id: 'g1', slides: [{
      id: 's1',
      canvas: { version: '5.3.0', objects: [{ type: 'textbox', left: 80, top: 60, width: 600, text: '下載測試標題', fontSize: 48, fill: '#1f282d', styles: {} }] },
      widgets: [
        { id: 'w1', type: 'code', x: 80, y: 200, w: 520, h: 160, fontSize: 20, language: 'cpp', showLineNumbers: true, focusLines: '', content: 'int main() {\n  return 0;\n}', layerIndex: 2100 },
        { id: 'w2', type: 'latex', x: 700, y: 220, w: 300, h: 60, fontSize: 34, scale: 1, content: '\\sum_{i=1}^{n} i', layerIndex: 2100 }
      ]
    }] },
    { id: 'g2', slides: [{
      id: 's2',
      canvas: { version: '5.3.0', objects: [] },
      widgets: [{ id: 'w3', type: 'structure', structureMode: 'normal', x: 120, y: 200, w: 500, h: 100, cellSize: 58, content: '3,1,4,1,5', layerIndex: 2100 }]
    }] },
    { id: 'g3', slides: [{ id: 's3', kind: 'algorithm-animation', canvas: { objects: [] }, widgets: [], animation: { code: 'int main() { return 0; }' } }] }
  ]
};

test('download menu exports an offline HTML slideshow and a PDF', { timeout: 180000 }, async () => {
  const root = path.resolve(__dirname, '..');
  const port = await new Promise(resolve => { const probe = net.createServer(); probe.listen(0, '127.0.0.1', () => { const p = probe.address().port; probe.close(() => resolve(p)); }); });
  const server = spawn(process.execPath, ['server.js'], { cwd: root, env: { ...process.env, PORT: String(port), ASM_REGRESSION: '1', JWT_SECRET: randomBytes(32).toString('hex') }, windowsHide: true, stdio: 'ignore' });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asm-download-'));
  let browser;
  try {
    const base = `http://127.0.0.1:${port}`;
    for (let i = 0; i < 80; i++) { try { if ((await fetch(base)).ok) break; } catch {} await new Promise(resolve => setTimeout(resolve, 200)); }
    browser = await chromium.launch({ headless: true, ...(process.platform === 'win32' ? { channel: 'msedge' } : {}) });
    const page = await browser.newPage();
    await page.addInitScript(() => localStorage.setItem('algo_jwt_token', 'fixture'));
    await page.route('**/api/slides/download-test?traceMode=lazy', route => route.fulfill({ json: { slide: { title: '下載測試', deck } } }));
    await page.goto(`${base}/slides.html?deck=download-test`);
    await page.waitForFunction(() => document.body.dataset.fabricBuild?.startsWith('ready') && Reveal.isReady());

    // HTML
    await page.locator('#downloadDeckBtn').click();
    assert.equal(await page.locator('#deckDownloadMenu').isVisible(), true);
    let pending = page.waitForEvent('download');
    await page.locator('[data-download-format="html"]').click();
    const htmlDownload = await pending;
    assert.equal(htmlDownload.suggestedFilename(), '下載測試.html');
    const htmlPath = path.join(dir, 'deck.html');
    await htmlDownload.saveAs(htmlPath);

    // 離線開啟：攔下所有非 file: 請求，確認檔案不依賴網路。
    const offline = await browser.newPage();
    const external = [];
    await offline.route('**/*', route => {
      if (route.request().url().startsWith('file:')) return route.continue();
      external.push(route.request().url());
      return route.abort();
    });
    await offline.goto(`file:///${htmlPath.replace(/\\/g, '/')}`);
    await offline.waitForFunction(() => window.ASMExportViewer);
    await offline.evaluate(() => window.ASMExportViewer.ready);
    assert.deepEqual(external, []);
    assert.equal(await offline.locator('#counter').textContent(), '1 / 3');
    const first = offline.locator('.slide').nth(0);
    assert.equal(await first.locator('img.layer').count(), 1, 'Fabric 物件畫成圖層');
    assert.ok(await first.locator('.code-widget .hljs-ln').count(), '程式碼上色並有行號');
    assert.ok(await first.locator('.latex-widget .katex').count(), 'LaTeX 以 KaTeX 繪製');
    await offline.keyboard.press('ArrowRight');
    assert.equal(await offline.locator('#counter').textContent(), '2 / 3');
    assert.ok(await offline.locator('.slide').nth(1).locator('.structure-widget svg').count(), '結構元件繪成 SVG');
    await offline.mouse.move(400, 300);
    await offline.mouse.wheel(0, 120);
    await offline.waitForFunction(() => document.getElementById('counter').textContent === '3 / 3');
    assert.match(await offline.locator('.slide').nth(2).textContent(), /程式動畫[\s\S]*return 0/, '未載入的動畫以程式碼佔位');
    await offline.keyboard.press('Home');
    assert.equal(await offline.locator('#counter').textContent(), '1 / 3');
    // 離線檔自己的「下載 PDF」（file: 來源也不能讓畫布被汙染）。
    const offlinePdf = offline.waitForEvent('download', { timeout: 120000 });
    await offline.locator('#btn-pdf').click();
    const offlinePdfText = fs.readFileSync(await (await offlinePdf).path()).toString('latin1');
    assert.equal((offlinePdfText.match(/\/Type \/Page /g) || []).length, 3);

    // PDF
    await page.locator('#downloadDeckBtn').click();
    pending = page.waitForEvent('download', { timeout: 120000 });
    await page.locator('[data-download-format="pdf"]').click();
    const pdfDownload = await pending;
    assert.equal(pdfDownload.suggestedFilename(), '下載測試.pdf');
    const pdfPath = path.join(dir, 'deck.pdf');
    await pdfDownload.saveAs(pdfPath);
    const pdf = fs.readFileSync(pdfPath).toString('latin1');
    assert.ok(pdf.startsWith('%PDF-1.4'));
    assert.equal((pdf.match(/\/Type \/Page /g) || []).length, 3, '每張投影片一頁');
    assert.equal((pdf.match(/\/Filter \/DCTDecode/g) || []).length, 3);
    assert.ok(pdf.trimEnd().endsWith('%%EOF'));
  } finally {
    if (browser) await browser.close();
    server.kill();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
