const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');
const { startStaticUiServer } = require('./helpers/static-ui-server');

test('returning to the window resumes the text input that owned focus', { timeout: 60000 }, async t => {
  const root = path.resolve(__dirname, '..');
  const { base } = await startStaticUiServer(t);
  let browser;
  try {
    browser = await chromium.launch({ headless: true,
      ...(process.platform === 'win32' ? { channel: 'msedge' } : {}) });
    const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.route('**/slides.js?*', route => route.fulfill({ contentType: 'application/javascript',
      body: `const fixtureLoad = fabric.Canvas.prototype.loadFromJSON;
        fabric.Canvas.prototype.loadFromJSON = function(...args) {
          window.fixtureCanvas = this; return fixtureLoad.apply(this, args);
        };\n` + fs.readFileSync(path.join(root, 'public/slides.js'), 'utf8') }));
    const deck = { groups: [{ id: 'g', slides: [{ id: 's', widgets: [], canvas: { objects: [{
      type: 'textbox', text: '切換前', left: 180, top: 180, width: 300, fontSize: 40,
      fontFamily: 'Arial', asmInlineScripts: false, asmTextWidthMode: 'auto'
    }] } }] }] };
    await page.addInitScript(value => {
      localStorage.setItem('asm_reveal_fabric_deck_v5', JSON.stringify(value));
    }, deck);
    await page.goto(base + '/slides.html');
    await page.waitForFunction(() => window.fixtureCanvas?.getObjects().length && Reveal.isReady());
    await page.evaluate(() => {
      const object = fixtureCanvas.getObjects()[0];
      fixtureCanvas.setActiveObject(object);
      object.enterEditing();
      object.selectionStart = object.selectionEnd = object._text.length;
      object._updateTextarea();
      object.hiddenTextarea.focus();
      window.dispatchEvent(new Event('blur'));
      object.hiddenTextarea.blur();
      window.dispatchEvent(new Event('focus'));
    });
    await page.waitForFunction(() => {
      const object = fixtureCanvas.getObjects()[0];
      return object.isEditing && document.activeElement === object.hiddenTextarea;
    });
    await page.keyboard.type('繼續');
    assert.equal(await page.evaluate(() => fixtureCanvas.getObjects()[0].text), '切換前繼續');

    // Returning to the window must not steal focus when another editor field owned it.
    await page.evaluate(() => {
      const input = document.createElement('input');
      input.id = 'other-editor-input';
      document.body.appendChild(input);
      input.focus();
      window.dispatchEvent(new Event('blur'));
      window.dispatchEvent(new Event('focus'));
    });
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'other-editor-input');
    assert.deepEqual(errors, []);
  } finally {
    await browser?.close();
  }
});
