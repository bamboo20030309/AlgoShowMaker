// -----------------------------------------------------------------------------
// 編譯結果載入橋接器
// 套用伺服器回傳的動畫腳本、清理上一輪全域狀態，並通知播放介面重新建立影格。
// -----------------------------------------------------------------------------
// compile.js
// -----------------------------------------------------------------------------
// 編譯腳本套用入口
// 重設箭頭與播放器後載入新 CodeScript，最後才同步幀數及目前程式碼行。
// -----------------------------------------------------------------------------
window.asmApplyAnimationScript = function (scriptContent) {
  if (!scriptContent) return;
  if (window.resetArrows) window.resetArrows();
  if (window.resetMessageCounter) window.resetMessageCounter();
  window.eval(scriptContent);
  if (window.CodeScript && window.CodeScript.reset) {
    window.CodeScript.reset();
  }
  if (typeof initFrameInfoFromCodeScript === 'function') {
    initFrameInfoFromCodeScript();
  }
  if (typeof syncCurrentFrameFromCodeScript === 'function') {
    syncCurrentFrameFromCodeScript();
  }
  if (typeof csGetCurrentLine === 'function' && typeof addEditorHighlight === 'function') {
    addEditorHighlight(csGetCurrentLine());
  }
};

// 前端：送 code ＋ input 給 /compile，並更新「輸出」與「debug log」

// Keep pipeline warnings in the debug record tab until the next RUN.
window.ASMCompileWarnings = (() => {
  const stages = new Map();
  // 編譯失敗時只留編譯器的訊息：解析器、追蹤分析的警告多半只是同一個錯誤的連帶結果。
  let onlyStage = null;
  function render() {
    const notice = document.getElementById('compileWarnings');
    if (!notice) return;
    notice.textContent = [...stages].map(([stage, message]) => `⚠ ${stage}：${message}`).join('\n');
    notice.hidden = stages.size === 0;
  }
  return {
    clear() { stages.clear(); onlyStage = null; render(); },
    clearStage(stage) { stages.delete(stage); render(); },
    report(stage, message) {
      if (onlyStage && stage !== onlyStage) return;
      stages.set(stage, String(message));
      render();
    },
    // 這一輪之後只顯示指定階段，直到下次 RUN 呼叫 clear()。
    keepOnly(stage) {
      onlyStage = stage;
      for (const key of [...stages.keys()]) if (key !== stage) stages.delete(key);
      render();
    }
  };
})();

// Explain an otherwise silent frame: all requested canvas events lack targets.
window.addEventListener('asm:trace-rendered', event => {
  const trace = event.detail?.document;
  const frame = event.detail?.frame;
  if (!trace || !frame || window.ASMTracePlayer?.getDocument?.() !== trace) return;
  const index = trace.frames.indexOf(frame);
  const canvasTypes = new Set(['declare', 'assign', 'write', 'compare', 'swap', 'sequence-operation']);
  const events = (frame.events || []).filter(item => item.enabled !== false && canvasTypes.has(item.type));
  if (index > 0 && events.length && events.every(item => item.autoAnimationDisabled === true)
    && events.some(item => item.autoAnimationUnavailableReason === 'missing-target')) {
    const names = [...new Set(events.flatMap(item => (item.targets || [])
      .filter(target => target.variableId).map(target => target.expression).filter(Boolean)))];
    window.ASMCompileWarnings.report('事件動畫', `第 ${index + 1} 幀的事件找不到完整的畫面目標，已略過事件動畫。請確認相關變數／指標有顯示，且程式操作的是畫面上的同一個物件。${names.length ? `\n相關目標：${names.slice(0, 6).join('、')}` : ''}`);
  } else {
    window.ASMCompileWarnings.clearStage('事件動畫');
  }
});

async function runProgram() {
  const runBtn = document.getElementById('runBtn');
  let showDebugAfterRun = false;
  let syntaxRequest = null;

  // [新增] 防呆：如果已經在 loading (按鈕變暗轉圈中)，就直接忽略這次點擊
  if (runBtn.disabled || runBtn.classList.contains('loading')) return;
  window.ASMCompileWarnings.clear();

  window.ASMDefaultAlgorithm?.cancel?.('run');

  // [新增] 1. 開始 loading 狀態
  runBtn.disabled = true;
  runBtn.classList.add('loading');

  const out     = document.getElementById('outputArea');
  const dbg     = document.getElementById('debugArea');
  const inputEl = document.getElementById('inputArea');
  window.ASMAlgorithmDraft?.save?.();

  if (out) out.textContent = '編譯執行中⋯⋯';
  if (dbg) dbg.textContent = '等待 debug 訊息⋯⋯';

  // TLE 門檻（顯示用；實際判定以後端 error 為主）
  const TLE_MS = 5000;

  // 小工具：安全轉字串
  const toStr = (v) => (v === undefined || v === null) ? '' : String(v);

  // 小工具：判定種類（只用後端回來的 data.error / output）
  // -----------------------------------------------------------------------------
  // 執行結果與限制判定
  // 統一整理 stdout、stderr、逾時與回傳碼，讓 output/debug 面板呈現同一輪編譯結果。
  // -----------------------------------------------------------------------------
  function judgeResult(data) {
    const err = toStr(data && data.error).trim();
    const outText = toStr(data && data.output);
    const runTime = (data && typeof data.runTime === 'number') ? data.runTime : null;

    const errLower = err.toLowerCase();
    const outLower = outText.toLowerCase();

    // 1) 先用後端 error 字串判定（最準）
    if (errLower.includes('time limit exceeded')) {
      return { kind: 'TLE', message: err || `Time Limit Exceeded (> ${TLE_MS}ms)` };
    }
    if (errLower.includes('output limit exceeded') || outLower.includes('output limit exceeded')) {
      return { kind: 'OLE', message: err || `Output Limit Exceeded` };
    }
    if (errLower.includes('memory limit exceeded') || errLower.includes('bad_alloc')) {
      return { kind: 'MLE', message: err || 'std::bad_alloc' };
    }

    // 2) 如果 error 有內容但不是上面三種 → Runtime Error / Compile Error / 其他
    if (err !== '') {
      return { kind: 'RE', message: err };
    }

    // 3) 後端沒給 error，但跑超過門檻：當成備援 TLE
    if (typeof runTime === 'number' && runTime > TLE_MS) {
      return {
        kind: 'TLE',
        message: `Time Limit Exceeded（執行時間 ${runTime} ms，限制 ${TLE_MS} ms）`
      };
    }

    // 4) 沒錯誤
    return { kind: 'OK', message: '' };
  }

  try {
    const t0 = performance.now();
    // 左側「程式碼框」「事件動畫」的設定先寫回 @asm-view，再送出編譯。
    window.ASMTraceStudio?.flushSourceSettings?.();
    const sourceCode = aceEditor.getValue();
    const sourceInput = inputEl ? inputEl.value : '';
    syntaxRequest = window.ASMSyntaxTree?.refresh?.(sourceCode);
    let traceConfig = { enabled: true, sliceMode: 'auto', watches: [], skins: {}, rules: [] };
    let traceAnalyzeWarning = '';
    try {
      traceConfig = window.ASMTraceEditor
        ? await window.ASMTraceEditor.getCompileConfig(sourceCode)
        : traceConfig;
    } catch (error) {
      // Keep normal execution available when source analysis cannot understand
      // a valid C++ construct. The compiler remains the source of truth.
      traceConfig = { enabled: false };
      traceAnalyzeWarning = `追蹤分析未完成，先使用一般執行：${error.message}`;
      window.ASMCompileWarnings.report('追蹤分析', `${error.message}\n已改用一般執行，本次不會建立動畫。`);
      showDebugAfterRun = true;
    }

    const res = await fetch('/compile', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(window.ASMCompileSession?.headers?.('manual') || {}) },
      body: JSON.stringify({
        code: sourceCode,                         // 保留原本欄位名 code
        input: sourceInput,                      // stdin captured with this RUN
        trace: traceConfig
      })
    });

    const t1 = performance.now();
    const totalMs = (t1 - t0).toFixed(1);

    let data = {};
    try {
      data = await res.json();
    } catch (e) {
      if (out) out.textContent = '伺服器回傳格式錯誤（非 JSON）';
      if (dbg) dbg.textContent = '無法解析伺服器回傳的 JSON。';
      throw e;
    }

    const compileTime = data.compileTime;
    const runTime     = data.runTime;
    const memoryKB    = data.memoryKB;
    const debug_log   = data.debug_log;
    const traceWarning = [traceAnalyzeWarning, data.traceWarning].filter(Boolean).join('\n');
    if (traceWarning) {
      showDebugAfterRun = true;
      if (data.traceWarning) window.ASMCompileWarnings.report('動畫解析', data.traceWarning);
    }

    // 統一判定（TLE / OLE / MLE / RE / OK）
    const judge = judgeResult(data);
    if (!res.ok || judge.kind !== 'OK') {
      window.ASMCompileWarnings.report('編譯／執行', judge.message || `伺服器回傳 HTTP ${res.status}`);
      if (data.verdict === 'CE') window.ASMCompileWarnings.keepOnly('編譯／執行');
      showDebugAfterRun = true;
    }

    // === 顯示輸出（重點：TLE 也要顯示已產生的 output） ===
    const rawOutput = (data.output || '').toString();
    const hasOutput = rawOutput.trim() !== '';

    if (out) {
      let display = '';

      // 1. 若有錯誤（TLE/OLE/MLE/RE），把錯誤訊息附加在後面（不要覆蓋掉 output）
      if (judge.kind !== 'OK') {
        const msg = (judge.message || '').trim();
        display += (msg !== '' ? msg : judge.kind);
        display += `\n`;
      }

      // 2. 放已輸出內容（就算錯誤也保留）
      if (hasOutput) {
        display += rawOutput;
      } else {
        display += '(程式沒有任何輸出)';
      }

      out.textContent = display;
    }

    // === 顯示 debug log ===
    if (dbg) {
      let header = '=== 編譯 / 執行統計資訊 ===\n';
      if (compileTime !== undefined && compileTime !== null) {
        header += `編譯時間：${compileTime} ms\n`;
      }
      if (runTime !== undefined && runTime !== null) {
        header += `執行時間：${runTime} ms\n`;
      }
      if (memoryKB !== undefined && memoryKB !== null) {
        header += `記憶體使用：${memoryKB} KB\n`;
      }
      header += `前端整體耗時（含請求）：約 ${totalMs} ms\n`;

      // 在 debug 區塊顯示判定結果
      if (judge.kind !== 'OK') {
        if (judge.message) header += `\n${judge.message}\n`;
      }

      header += '\n';
      if (traceWarning) header += `${traceWarning}\n`;
      dbg.textContent = header;

      if (Array.isArray(debug_log) && debug_log.length > 0) {
        dbg.textContent += '=== Debug Log ===\n';
        debug_log.forEach(entry => {
          const time = entry.time || '';
          const msg  = entry.msg  || '';
          dbg.textContent += `[${time}] ${msg}\n`;
        });
      } else {
        dbg.textContent += '（沒有收到任何 debug 訊息）';
      }
    }

    // 3. Trace mode returns data; legacy mode returns an animation script.
    // -----------------------------------------------------------------------------
    // Trace 與傳統腳本分流
    // 有 traceDocument 時交給 Studio 模型；傳統 scriptContent 則走 CodeScript，兩者不共用播放狀態。
    // -----------------------------------------------------------------------------
    if (data.traceDocument) {
      try {
        if (!Array.isArray(data.traceDocument.frames) || !data.traceDocument.frames.length) {
          throw new Error('回傳的動畫資料沒有可播放的影格。');
        }
        // Do not label another source's animation as the current RUN, even
        // if a stale response or cache entry is returned by the server.
        const returnedSource = data.traceDocument.sourceCode;
        if (typeof returnedSource === 'string' && returnedSource
          && returnedSource.replace(/\r\n/g, '\n') !== sourceCode.replace(/\r\n/g, '\n')) {
          window.ASMTraceEditor?.clearAnimation?.();
          throw new Error('回傳動畫與本次程式碼不一致，已停止套用舊動畫。');
        }
        const incomingTraceDocument = {
          ...data.traceDocument,
          ...(data.cache?.executableId ? { executableRef: { id: data.cache.executableId } } : {}),
          sourceCode: typeof data.traceDocument.sourceCode === 'string'
            && data.traceDocument.sourceCode
            ? data.traceDocument.sourceCode
            : sourceCode
        };
        const migrateCurrentSettings = window.__asmMigrateTraceSettingsOnNextRun === true;
        window.__asmMigrateTraceSettingsOnNextRun = false;
        const traceDocument = window.ASMTraceEditor
          ? window.ASMTraceEditor.applyTraceDocument(incomingTraceDocument, { migrateCurrentSettings, openStudio: false })
          : window.asmApplyTraceDocument(incomingTraceDocument);
        const traceSettings = window.ASMTraceEditor?.snapshot?.() || {};
        const savedTraceDocument = traceSettings.traceDocument || traceDocument;
        window.dispatchEvent(new CustomEvent('asm:compiled-animation', {
          detail: {
            mode: 'trace',
            code: sourceCode,
            input: sourceInput,
            sliceMode: traceSettings.sliceMode || traceDocument?.sliceMode || 'auto',
            watches: traceSettings.watches || [],
            skins: savedTraceDocument?.skins || traceSettings.skins || {},
            rules: savedTraceDocument?.rules || traceSettings.rules || [],
            traceDocument: savedTraceDocument
          }
        }));
      } catch (e) {
        console.error('Failed to render trace:', e);
        window.ASMTraceEditor?.clearAnimation?.();
        window.ASMCompileWarnings.report('動畫載入／繪製', e.message);
        if (dbg) dbg.textContent += '\n[Trace] Failed to render trace: ' + e.message;
        showDebugAfterRun = true;
      }
    } else if (data.scriptContent) {
      try {
        window.asmApplyAnimationScript(data.scriptContent);
        window.dispatchEvent(new CustomEvent('asm:compiled-animation', {
          detail: {
            mode: 'legacy',
            code: sourceCode,
            input: sourceInput,
            scriptContent: data.scriptContent
          }
        }));
      } catch (e) {
        console.error("動畫腳本執行失敗:", e);
        window.ASMTraceEditor?.clearAnimation?.();
        window.ASMCompileWarnings.report('動畫腳本', e.message);
        showDebugAfterRun = true;
        if (dbg) dbg.textContent += '\n[前端錯誤] 動畫腳本執行失敗: ' + e.message;
      }
    } else {
      if (traceConfig.enabled && judge.kind === 'OK' && !traceWarning) {
        window.ASMCompileWarnings.report('動畫資料', '程式已執行，但伺服器沒有回傳動畫資料。請查看除錯紀錄。');
        showDebugAfterRun = true;
      }
      // Plain execution (or a failed compilation) must not leave the previous
      // Trace in the player or the snapshot exported to an embedded slide.
      window.ASMTraceEditor?.clearAnimation?.();
      window.dispatchEvent(new CustomEvent('asm:compiled-animation', {
        detail: {
          mode: 'manual', code: sourceCode, input: sourceInput,
          traceDocument: null, scriptContent: ''
        }
      }));
    }

  } catch (err) {
    console.log(err);
    window.ASMTraceEditor?.clearAnimation?.();
    window.ASMCompileWarnings.report('編譯請求', err.message || String(err));
    if (out) out.textContent = '編譯請求失敗：\n' + err;
    if (dbg) dbg.textContent = '編譯請求失敗：' + (err.message || String(err));
    showDebugAfterRun = true;
  } finally {
    if (syntaxRequest) {
      try {
        const syntaxResult = await syntaxRequest;
        if (syntaxResult?.ok === false) showDebugAfterRun = true;
      } catch (error) {
        window.ASMCompileWarnings.report('語法樹', error.message);
        showDebugAfterRun = true;
      }
    }
    // [新增] 2. 結束 loading 狀態（無論成功或失敗都會執行）
    // 讓按鈕恢復可點擊、顏色恢復、轉圈圈消失
    runBtn.classList.remove('loading');
    runBtn.disabled = false;
    window.__asmMigrateTraceSettingsOnNextRun = false;
    window.dispatchEvent(new CustomEvent('asm:compile-finished'));
  }

  // 追蹤失敗時優先讓使用者看到原因；正常執行則顯示畫布。
  const btn = document.querySelector(
    `.tab-btn[data-tab="${showDebugAfterRun ? 'tab-debug' : 'tab-canvas'}"]:not([style*="display: none"])`
  );
  if (btn) activateTab(btn);
}

document.getElementById('runBtn').addEventListener('click', () => runProgram());
