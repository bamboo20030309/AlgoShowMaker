/**
 * 測試模組：table-widget.browser.test
 *
 * 驗證重點：table widget.browser.test 相關功能的公開行為、回歸條件與錯誤邊界。
 * 執行環境：Node.js 單元／契約測試；聚焦可重複的行為邊界。
 * 檔案結構：先準備 fixture、替代物與共用 helper，再以具名案例驗證使用者可觀察結果。
 * 維護原則：功能規格改變時同步更新案例理由；不得只放寬斷言來掩蓋失敗。
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const net = require('node:net');
const path = require('node:path');
const { chromium } = require('playwright');

async function startServer() {
  const root = path.resolve(__dirname, '..');
  const port = await new Promise(resolve => {
    const probe = net.createServer();
    probe.listen(0, '127.0.0.1', () => {
      const selected = probe.address().port;
      probe.close(() => resolve(selected));
    });
  });
  const server = spawn(process.execPath, ['server.js'], {
    cwd: root,
    env: { ...process.env, PORT: String(port), ASM_REGRESSION: '1', JWT_SECRET: randomBytes(32).toString('hex') },
    windowsHide: true,
    stdio: 'ignore'
  });
  const base = `http://127.0.0.1:${port}`;
  for (let attempt = 0; attempt < 80; attempt += 1) {
    try { if ((await fetch(base)).ok) return { server, base }; } catch {}
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  throw new Error('test server did not start');
}

// -----------------------------------------------------------------------------
// 測試案例：下列具名案例各自描述一項可觀察契約。
// -----------------------------------------------------------------------------
test('table widget edits cells, dimensions, headers and persisted data', { timeout: 90000 }, async () => {
  const { server, base } = await startServer();
  let browser;
  try {
    browser = await chromium.launch({ headless: true, ...(process.platform === 'win32' ? { channel: 'msedge' } : {}) });
    const page = await browser.newPage({ viewport: { width: 1920, height: 1080 } });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(`${base}/slides.html`);
    await page.waitForFunction(() => document.body.dataset.fabricBuild?.startsWith('ready'));

    if (!(await page.locator('body').evaluate(body => body.classList.contains('asm-edit-mode')))) {
      await page.locator('#modeToggleBtn').click();
    }
    assert.equal(await page.locator('[data-tool="structure"][data-structure-mode="table"]').count(), 0);
    assert.equal(await page.locator('#structureModeSelect option[value="table"]').count(), 0);
    await page.locator('[data-tool="table"]').click();
    const table = page.locator('.table-widget').last();
    await assert.doesNotReject(() => table.waitFor());
    assert.equal(await table.getAttribute('data-widget-type'), 'table');
    assert.equal(await table.locator('[data-slide-structure]').getAttribute('data-slide-structure'), 'table');
    assert.equal(await table.locator('[data-structure-item-index]').count(), 9);
    assert.equal(await page.locator('#tableEditorPanel').isVisible(), true);
    assert.equal(await page.locator('#structureEditorPanel').isVisible(), false);
    assert.equal(await page.locator('#tableEditorPanel [data-structure-style-type]').count(), 0);
    assert.equal(await table.locator('[data-matrix-row="0"][data-matrix-column="1"]').getAttribute('data-table-header'), 'true');
    assert.equal(await table.locator('[data-matrix-row="1"][data-matrix-column="0"]').getAttribute('data-table-header'), 'false');

    const editable = table.locator('[data-matrix-row="1"][data-matrix-column="1"]');
    await editable.click();
    await page.waitForTimeout(300);
    assert.equal(await page.locator('#structureContextMenu [data-structure-style-type]').count(), 0);
    await editable.dblclick();
    const input = page.locator('.table-text-input');
    await input.waitFor({ state: 'attached' });
    assert.equal(await input.evaluate(element => element === document.activeElement), true);
    await page.keyboard.press('Control+a');
    await page.keyboard.insertText('含逗號, 仍是同一格');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => document.querySelector('[data-matrix-row="1"][data-matrix-column="1"]')?.textContent.includes('含逗號, 仍是同一格'));

    await page.locator('#tableRowsInput').fill('4');
    await page.locator('#tableRowsInput').press('Enter');
    await page.locator('#tableColumnsInput').fill('4');
    await page.locator('#tableColumnsInput').press('Enter');
    await page.waitForFunction(() => document.querySelectorAll('.table-widget [data-structure-item-index]').length === 16);
    await page.locator('#tableHeaderColumnInput').check();
    assert.equal(await table.locator('[data-matrix-row="2"][data-matrix-column="0"]').getAttribute('data-table-header'), 'true');

    await table.locator('[data-matrix-row="2"][data-matrix-column="2"]').click({ button: 'right' });
    await page.locator('[data-structure-action="matrix-row-after"]').click();
    await page.waitForFunction(() => document.querySelectorAll('.table-widget [data-structure-item-index]').length === 20);
    await page.keyboard.press('Control+z');
    await page.waitForFunction(() => document.querySelectorAll('.table-widget [data-structure-item-index]').length === 16);
    await page.keyboard.press('Control+y');
    await page.waitForFunction(() => document.querySelectorAll('.table-widget [data-structure-item-index]').length === 20);

    await page.waitForFunction(() => document.body.dataset.localDeckSave === 'saved');
    const savedType = await page.evaluate(async () => {
      const saved = await ASMSlideStorage.create(indexedDB, localStorage).loadDeck('asm_reveal_fabric_deck_v5');
      return saved.groups[0].slides[0].widgets.at(-1).type;
    });
    assert.equal(savedType, 'table');
    await page.reload();
    await page.waitForFunction(() => document.body.dataset.fabricBuild?.startsWith('ready'));
    const restored = page.locator('.table-widget').last();
    assert.equal(await restored.getAttribute('data-widget-type'), 'table');
    assert.equal(await restored.locator('[data-structure-item-index]').count(), 20);
    assert.match(await restored.locator('[data-matrix-row="1"][data-matrix-column="1"]').textContent(), /含逗號, 仍是同一格/);
    assert.deepEqual(errors, []);
  } finally {
    await browser?.close();
    server.kill();
  }
});

test('legacy structure tables load and save as standalone table widgets', { timeout: 90000 }, async () => {
  const { server, base } = await startServer();
  let browser;
  try {
    browser = await chromium.launch({ headless: true, ...(process.platform === 'win32' ? { channel: 'msedge' } : {}) });
    const page = await browser.newPage({ viewport: { width: 1600, height: 900 } });
    await page.addInitScript(deck => localStorage.setItem('asm_reveal_fabric_deck_v5', JSON.stringify(deck)), {
      groups: [{
        id: 'legacy-group',
        slides: [{
          id: 'legacy-slide',
          canvas: { objects: [] },
          widgets: [{
            id: 'legacy-table',
            type: 'structure',
            structureMode: 'table',
            tableData: [['標題 A', '標題 B'], ['值 A', '值 B']],
            content: '標題 A | 標題 B\n值 A | 值 B',
            highlightIndices: '1',
            highlightColor: '#ff00ff',
            cellStyles: { 1: { highlight: '#00ff00' } },
            x: 120,
            y: 100,
            w: 420,
            h: 180
          }]
        }]
      }]
    });
    await page.goto(`${base}/slides.html`);
    await page.waitForFunction(() => document.body.dataset.fabricBuild?.startsWith('ready'));

    const table = page.locator('[data-widget-id="legacy-table"]');
    assert.equal(await table.getAttribute('data-widget-type'), 'table');
    assert.equal(await table.locator('[data-slide-structure]').getAttribute('data-slide-structure'), 'table');
    const legacyStyledCell = table.locator('[data-structure-item-index="1"] > rect');
    assert.equal(await legacyStyledCell.getAttribute('stroke-width'), '1.5');
    assert.notEqual(await legacyStyledCell.getAttribute('stroke'), '#00ff00');
    assert.equal(await legacyStyledCell.getAttribute('class'), null);
    await table.click();
    assert.equal(await page.locator('#tableEditorPanel').isVisible(), true);
    assert.equal(await page.locator('#structureEditorPanel').isVisible(), false);
    await page.locator('#tableHeaderColumnInput').check();
    await page.waitForFunction(() => document.body.dataset.localDeckSave === 'saved');

    const saved = await page.evaluate(async () => {
      const deck = await ASMSlideStorage.create(indexedDB, localStorage).loadDeck('asm_reveal_fabric_deck_v5');
      return deck.groups[0].slides[0].widgets[0];
    });
    assert.equal(saved.type, 'table');
    assert.equal(saved.tableHeaderColumn, true);
    assert.equal(saved.highlightIndices, undefined);
    assert.equal(saved.highlightColor, undefined);
    assert.equal(saved.cellStyles, undefined);
  } finally {
    await browser?.close();
    server.kill();
  }
});
