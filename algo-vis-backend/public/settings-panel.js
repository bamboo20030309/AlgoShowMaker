// -----------------------------------------------------------------------------
// 全站設定視窗
// 任何帶 data-asm-settings="分頁" 的按鈕（頂部列齒輪、投影片 TTS 面板）都會打開同一個浮動視窗：
// 左側是選項欄，右側是該選項的設定。目前有「我的聲音」與「第三方授權」，之後可再加分頁。
//
// 我的聲音的流程：讀稿錄音 → 參考音檔（上傳／刪除、是否同步伺服器）→ 建立聲音資料
// → 測試 TTS（每段可播放、重新產生、刪除）→ 最下方勾選同意才會使用。
// 模型只在按下「建立聲音資料」或產生測試語音時才載入；視窗關閉時釋放聲音編碼器，
// 已產生的語音照常保留在快取。實際的模型、佇列與儲存都在 voice-tts.js。
// -----------------------------------------------------------------------------
(() => {
  if (window.ASMSettings) return;

  const VOICE_TTS_SRC = '/voice-tts.js?v=2';
  const POSTPROCESS_SRC = '/vendor/vocoloco/audio-postprocess.js?v=3';
  const TEST_LINES_KEY = 'asm-voice-test-lines';
  const SR = 24000;
  const MIN_REF_S = 3;
  const MAX_REF_S = 30;
  const RECOMMENDED_MAX_S = 15;
  const REF_PRESETS = {
    mix: '大家好，今天用 Python 跟 C plus plus 實作 binary search。先把陣列 sort 好，再比較中間的 value，時間複雜度是 O log n。',
    en: '這個 function 會回傳一個 pointer，指向 linked list 的 head node，再用 for loop 走訪每個 element。',
    zh: '四是四，十是十，日出時熱氣蒸騰。春風吹過窗前，女孩的綠色雨傘被吹走了。'
  };
  const DEFAULT_TEST_TEXT = '接下來我們用 binary search 在排序好的 array 裡找 target。\n如果中間的值比 target 小，就往右半邊繼續找。';

  const svg = body => `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;
  const ICON = {
    close: svg('<path d="M6 6l12 12M18 6L6 18"/>'),
    play: '<svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true"><path d="M7 4.5v15l12-7.5z" fill="currentColor"/></svg>',
    stop: '<svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true"><rect x="6" y="6" width="12" height="12" rx="1.5" fill="currentColor"/></svg>',
    voice: svg('<rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21"/>'),
    license: svg('<path d="M6 3h9l4 4v14H6z"/><path d="M14 3v5h5M9 13h7M9 17h5"/>')
  };

  let dialog = null;
  let currentPage = 'voice';
  const el = {};
  const st = {
    initialized: false,
    draft: null,          // { pcm, wav, seconds }：錄好或上傳、還沒建立成聲音資料的參考音
    recorder: null,
    recordTimer: 0,
    busy: false,
    audioUrl: '',
    rows: [],             // 測試語音每段的文字
    rowState: new Map(),  // 文字 → '未產生' | '等待中' | '產生中…' | '' | '失敗'
    player: null,
    playingText: '',
    generating: false
  };

  const signedIn = () => { try { return !!localStorage.getItem('algo_jwt_token'); } catch { return false; } };
  const tts = () => window.ASMVoiceTTS;

  function setStatus(element, text, tone = '') {
    element.textContent = text;
    element.dataset.tone = tone;
  }

  // ─── 載入相依（首頁沒有預先載入語音引擎） ─────────────────────────────────
  let engineLoad = null;
  function ensureVoiceEngine() {
    if (window.ASMVoiceTTS) return Promise.resolve(window.ASMVoiceTTS);
    if (!engineLoad) {
      engineLoad = new Promise((resolve, reject) => {
        const script = document.createElement('script');
        script.src = VOICE_TTS_SRC;
        script.onload = () => window.ASMVoiceTTS ? resolve(window.ASMVoiceTTS) : reject(new Error('語音引擎載入失敗'));
        script.onerror = () => { engineLoad = null; reject(new Error('語音引擎載入失敗')); };
        document.head.append(script);
      });
    }
    return engineLoad;
  }

  let postprocess = null;
  const loadPostprocess = () => (postprocess ||= import(POSTPROCESS_SRC));

  // ─── 視窗 ────────────────────────────────────────────────────────────────
  function build() {
    dialog = document.createElement('dialog');
    dialog.className = 'asm-settings';
    dialog.setAttribute('aria-label', '設定');
    dialog.innerHTML = `
      <div class="asm-settings-shell">
        <nav class="asm-settings-nav" role="tablist" aria-label="設定項目">
          <h2>設定</h2>
          <button class="asm-settings-tab" type="button" role="tab" data-tab="voice">${ICON.voice}<span>我的聲音</span></button>
          <button class="asm-settings-tab" type="button" role="tab" data-tab="licenses">${ICON.license}<span>第三方授權</span></button>
        </nav>
        <div class="asm-settings-main">
          <button class="asm-icon-btn asm-settings-close" type="button" data-v="closeBtn" title="關閉" aria-label="關閉設定">${ICON.close}</button>

          <section class="asm-settings-page" data-page="voice" role="tabpanel">
            <h3>我的聲音</h3>
            <p class="asm-settings-lead">建立後，投影片旁白與動畫說明的 TTS 都會改用你的聲音（OmniVoice，在瀏覽器內以顯示卡產生）。沒有建立聲音，或沒有勾選最下方的同意時，照舊使用瀏覽器內建語音。</p>

            <div class="asm-alert" data-v="checking">檢查這台電腦…</div>
            <div class="asm-alert" data-v="signedOut" hidden>我的聲音是帳號功能，請先<a data-v="loginLink" href="/">登入</a>。</div>
            <div class="asm-alert error" data-v="unsupported" role="alert" hidden>
              <strong>此電腦不支援 WebGPU</strong>
              這個瀏覽器或顯示卡無法執行語音模型（需要支援 WebGPU 與 16 位元浮點運算，例如 Chrome 或 Edge 121 以上）。在這台電腦上 TTS 會使用瀏覽器內建語音。
            </div>

            <div data-v="flow" hidden>
              <div class="asm-step">
                <h4><span class="asm-step-no">1</span>讀稿錄音</h4>
                <div class="asm-row" style="margin-top:0">
                  <select data-v="preset" aria-label="參考稿">
                    <option value="mix">中英夾雜講課（約 12 秒，建議）</option>
                    <option value="en">英文術語（約 12 秒）</option>
                    <option value="zh">中文發音（約 10 秒）</option>
                    <option value="custom">自訂</option>
                  </select>
                </div>
                <div class="asm-row"><textarea data-v="refText" rows="3" aria-label="參考稿內容"></textarea></div>
                <div class="asm-row">
                  <button class="asm-btn" type="button" data-v="recordBtn">● 開始錄音</button>
                  <span class="asm-status" data-v="recordStatus" aria-live="polite"></span>
                </div>
                <p class="asm-hint">用平常講課的語氣把上面的稿子完整念一次，建議 8–15 秒、安靜的環境。稿子要跟錄到的內容一致；超過 15 秒每句產生會變慢，最長 30 秒。</p>
              </div>

              <div class="asm-step">
                <h4><span class="asm-step-no">2</span>參考音檔</h4>
                <div class="asm-audio-card" data-v="audioCard">
                  <audio controls preload="metadata" data-v="audio" hidden></audio>
                  <span class="asm-audio-empty" data-v="audioEmpty">還沒有音檔。用上方錄音，或上傳一個音檔。</span>
                  <span class="asm-badge" data-v="audioBadge" hidden></span>
                  <button class="asm-icon-btn danger" type="button" data-v="deleteAudioBtn" title="刪除音檔" aria-label="刪除音檔">${ICON.close}</button>
                </div>
                <div class="asm-row">
                  <button class="asm-btn" type="button" data-v="uploadBtn">上傳音檔</button>
                  <input type="file" accept="audio/*" data-v="fileInput" hidden />
                  <span class="asm-hint" style="margin:0">WAV、MP3、M4A 等常見格式；內容要跟上方稿子一致。</span>
                </div>
                <label class="asm-check">
                  <input type="checkbox" data-v="serverSync" />
                  <span>同步儲存到伺服器（只有你自己能使用）
                    <small>勾選後，在這裡建立、更新或刪除音檔都會同步到伺服器；取消勾選會刪除伺服器上的那份，只留在這個瀏覽器。</small>
                  </span>
                </label>
                <div class="asm-pros-cons">
                  <div class="pro"><strong>方便</strong>換電腦或換瀏覽器登入就能直接使用，不必重新錄音。</div>
                  <div class="con"><strong>風險</strong>你的錄音與聲音資料會存在伺服器；若伺服器或你的帳號外洩，別人可能拿來模仿你的聲音。</div>
                </div>
                <div class="asm-row">
                  <button class="asm-btn primary" type="button" data-v="createBtn">建立聲音資料</button>
                  <span class="asm-status" data-v="createStatus" aria-live="polite"></span>
                </div>
              </div>

              <div class="asm-step">
                <h4><span class="asm-step-no">3</span>測試 TTS</h4>
                <textarea data-v="testText" rows="3" aria-label="測試稿"></textarea>
                <p class="asm-hint">每行一段。產生後每段都可以播放、重新產生或刪除；投影片與動畫用到相同的句子時會直接使用。</p>
                <div class="asm-row">
                  <button class="asm-btn" type="button" data-v="testBtn">產生測試語音</button>
                  <span class="asm-status" data-v="testStatus" aria-live="polite"></span>
                </div>
                <ul class="asm-clip-list" data-v="clipList"></ul>
              </div>

              <div class="asm-step asm-consent">
                <label class="asm-check">
                  <input type="checkbox" data-v="consent" />
                  <span>這是我本人的聲音，或我已取得聲音主人的同意。
                    <small>勾選後才能建立並使用這個聲音；取消勾選，TTS 會改回瀏覽器內建語音。</small>
                  </span>
                </label>
              </div>
            </div>
          </section>

          <section class="asm-settings-page" data-page="licenses" role="tabpanel" hidden>
            <h3>第三方授權</h3>
            <p class="asm-settings-lead">AlgoShowMaker 以 MIT 授權發布，並使用下列開放原始碼套件與模型；各自的版權與授權條款分別適用。</p>
            <div class="asm-step">
              <h4>網站使用的套件</h4>
              <p style="margin:0">Ace Editor、Fabric.js、Reveal.js、KaTeX、iro.js、highlight.js 等套件的完整版權聲明、授權條款與 MPL 套件原始碼。</p>
              <div class="asm-row">
                <a class="asm-btn" href="/licenses/" target="_blank" rel="noopener">查看完整第三方授權</a>
                <a class="asm-btn" href="/licenses/project-license.txt" target="_blank" rel="noopener">AlgoShowMaker MIT 授權</a>
              </div>
            </div>
            <div class="asm-step">
              <h4>我的聲音（語音模型）</h4>
              <ul class="asm-license-list">
                <li>OmniVoice 模型權重（Xiaomi／k2-fsa）：CC BY-NC 4.0，<strong>僅限非商業使用</strong>。</li>
                <li>Higgs Audio v2 聲音 tokenizer（Boson AI）：Boson Higgs Audio 2 社群授權，並須遵守 Llama 3 可接受使用政策。</li>
                <li>VocoLoco 瀏覽器語音引擎：Apache-2.0；本站的修改記錄在 <a href="/vendor/vocoloco/README.md" target="_blank" rel="noopener">vendor/vocoloco/README.md</a>。</li>
                <li>模型檔從 Hugging Face 的 Gigsu/vocoloco-onnx（固定版本）下載到你的瀏覽器。</li>
              </ul>
            </div>
          </section>
        </div>
      </div>`;
    document.body.append(dialog);
    dialog.querySelectorAll('[data-v]').forEach(node => { el[node.dataset.v] = node; });

    dialog.querySelectorAll('.asm-settings-tab').forEach(tab => tab.addEventListener('click', () => selectPage(tab.dataset.tab)));
    el.closeBtn.addEventListener('click', () => dialog.close());
    dialog.addEventListener('click', event => { if (event.target === dialog) dialog.close(); });
    dialog.addEventListener('close', onClose);
    bindVoice();
  }

  function selectPage(page) {
    currentPage = page === 'licenses' ? 'licenses' : 'voice';
    dialog.querySelectorAll('.asm-settings-tab').forEach(tab => tab.setAttribute('aria-selected', String(tab.dataset.tab === currentPage)));
    dialog.querySelectorAll('.asm-settings-page').forEach(section => { section.hidden = section.dataset.page !== currentPage; });
    if (currentPage === 'voice') renderVoicePage();
  }

  function open(page = 'voice') {
    if (!dialog) build();
    if (!dialog.open) dialog.showModal();
    selectPage(page);
  }

  function onClose() {
    if (st.recorder?.state === 'recording') {
      st.recorder.discard = true;
      st.recorder.stop();
    }
    stopPlayer();
    // 聲音→資料的編碼器用完就卸載；文字→語音的模型照常閒置後釋放，已產生的語音保留在快取。
    tts()?.releaseEncoder?.();
    window.dispatchEvent(new CustomEvent('asm-settings-closed'));
  }

  // ─── 我的聲音 ──────────────────────────────────────────────────────────────
  function showOnly(name) {
    for (const key of ['checking', 'signedOut', 'unsupported', 'flow']) el[key].hidden = key !== name;
  }

  async function renderVoicePage() {
    if (!signedIn()) {
      el.loginLink.href = `/?next=${encodeURIComponent(location.pathname + location.search)}`;
      showOnly('signedOut');
      return;
    }
    showOnly('checking');
    let engine;
    try {
      engine = await ensureVoiceEngine();
      await engine.ready;
      if (!st.busy) await engine.reload();
    } catch (error) {
      showOnly('unsupported');
      return;
    }
    if (!engine.isSupported()) {
      showOnly('unsupported');
      return;
    }
    showOnly('flow');
    const voice = engine.getVoice();
    if (!st.initialized) {
      st.initialized = true;
      el.refText.value = voice?.refText || REF_PRESETS.mix;
      syncPreset();
      el.testText.value = loadTestLines().join('\n') || DEFAULT_TEST_TEXT;
      st.rows = loadTestLines();
      engine.onStatus(onEngineStatus);
    }
    el.consent.checked = voice ? voice.enabled !== false : el.consent.checked;
    el.serverSync.checked = voice ? voice.storage === 'server' : el.serverSync.checked;
    await renderAudio();
    await refreshRowStates();
    sync();
  }

  function syncPreset() {
    el.preset.value = Object.keys(REF_PRESETS).find(key => REF_PRESETS[key] === el.refText.value.trim()) || 'custom';
  }

  function loadTestLines() {
    try {
      const lines = JSON.parse(localStorage.getItem(TEST_LINES_KEY) || '[]');
      return Array.isArray(lines) ? lines.filter(line => typeof line === 'string' && line.trim()) : [];
    } catch { return []; }
  }

  function saveTestLines() {
    try { localStorage.setItem(TEST_LINES_KEY, JSON.stringify(st.rows)); } catch {}
  }

  function bindVoice() {
    el.preset.addEventListener('change', () => {
      const preset = REF_PRESETS[el.preset.value];
      if (preset) el.refText.value = preset;
      sync();
    });
    el.refText.addEventListener('input', () => { syncPreset(); sync(); });
    el.loginLink.addEventListener('click', event => {
      // 首頁有自己的登入框：關掉設定直接打開它；其他頁面照連結回首頁登入後再回來。
      const homeLogin = document.getElementById('headerLoginBtn');
      if (!homeLogin) return;
      event.preventDefault();
      dialog.close();
      homeLogin.click();
    });
    el.recordBtn.addEventListener('click', toggleRecording);
    el.uploadBtn.addEventListener('click', () => el.fileInput.click());
    el.fileInput.addEventListener('change', async () => {
      const file = el.fileInput.files?.[0];
      el.fileInput.value = '';
      if (file) await useAudioBlob(file, '上傳的音檔');
    });
    el.deleteAudioBtn.addEventListener('click', deleteAudio);
    el.serverSync.addEventListener('change', changeServerSync);
    el.createBtn.addEventListener('click', createVoice);
    el.testBtn.addEventListener('click', generateTests);
    el.consent.addEventListener('change', changeConsent);
  }

  // 錄音
  async function toggleRecording() {
    if (st.recorder?.state === 'recording') { st.recorder.stop(); return; }
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: false, noiseSuppression: true, autoGainControl: false } });
    } catch (error) {
      setStatus(el.recordStatus, `無法使用麥克風：${error.message}`, 'error');
      return;
    }
    const chunks = [];
    const recorder = new MediaRecorder(stream);
    st.recorder = recorder;
    recorder.ondataavailable = event => { if (event.data.size) chunks.push(event.data); };
    recorder.onstop = async () => {
      stream.getTracks().forEach(track => track.stop());
      clearInterval(st.recordTimer);
      el.recordBtn.textContent = '● 重新錄音';
      el.recordBtn.classList.remove('recording');
      st.recorder = null;
      if (recorder.discard) { setStatus(el.recordStatus, ''); sync(); return; }
      setStatus(el.recordStatus, '錄音完成，見下方參考音檔。', 'ok');
      await useAudioBlob(new Blob(chunks, { type: recorder.mimeType }), '錄音');
    };
    const startedAt = performance.now();
    st.recordTimer = setInterval(() => {
      const seconds = (performance.now() - startedAt) / 1000;
      setStatus(el.recordStatus, `錄音中 ${seconds.toFixed(1)} 秒…（建議 8–15 秒，再按一次停止）`, seconds > RECOMMENDED_MAX_S ? 'warn' : '');
      if (seconds >= MAX_REF_S && recorder.state === 'recording') recorder.stop();
    }, 200);
    recorder.start();
    el.recordBtn.textContent = '■ 停止錄音';
    el.recordBtn.classList.add('recording');
    sync();
  }

  async function decodeTo24kMono(arrayBuffer) {
    const context = new AudioContext();
    const decoded = await context.decodeAudioData(arrayBuffer);
    await context.close();
    const seconds = Math.min(decoded.duration, MAX_REF_S + 2);
    const offline = new OfflineAudioContext(1, Math.ceil(seconds * SR), SR);
    const source = offline.createBufferSource();
    source.buffer = decoded;
    source.connect(offline.destination);
    source.start();
    return (await offline.startRendering()).getChannelData(0).slice();
  }

  async function useAudioBlob(blob, label) {
    try {
      const { prepareReference } = await loadPostprocess();
      let pcm = prepareReference(await decodeTo24kMono(await blob.arrayBuffer()), SR);
      let note = '';
      if (pcm.length > MAX_REF_S * SR) {
        pcm = pcm.slice(0, Math.floor(MAX_REF_S * SR / 960) * 960);
        note = `只保留前 ${MAX_REF_S} 秒，稿子也要改成只到這裡。`;
      }
      const seconds = pcm.length / SR;
      st.draft = { pcm, wav: tts().wavBlob(pcm, SR), seconds };
      const advice = seconds < MIN_REF_S ? `太短，至少要 ${MIN_REF_S} 秒，建議 8 秒以上。`
        : seconds > RECOMMENDED_MAX_S ? '超過 15 秒：可以用，但每句產生會比較慢。' : '';
      setStatus(el.createStatus, [`${label} ${seconds.toFixed(1)} 秒，尚未建立。`, advice, note].filter(Boolean).join(''), seconds < MIN_REF_S || advice || note ? 'warn' : '');
    } catch (error) {
      setStatus(el.createStatus, `無法讀取音訊：${error.message}`, 'error');
    }
    await renderAudio();
    sync();
  }

  async function renderAudio() {
    const voice = tts()?.getVoice();
    let blob = null, badge = '', tone = '', emptyText = '還沒有音檔。用上方錄音，或上傳一個音檔。';
    if (st.draft) {
      blob = st.draft.wav;
      badge = `尚未建立・${st.draft.seconds.toFixed(1)} 秒`;
      tone = 'warn';
    } else if (voice) {
      blob = await tts().getRefAudio().catch(() => null);
      const where = voice.storage === 'server' ? '已同步伺服器' : '只存這個瀏覽器';
      badge = `已建立・${Number(voice.duration).toFixed(1)} 秒・${where}`;
      tone = 'ok';
      emptyText = '已建立聲音資料，但這台電腦沒有原始錄音。';
    }
    if (st.audioUrl) URL.revokeObjectURL(st.audioUrl);
    st.audioUrl = blob ? URL.createObjectURL(blob) : '';
    el.audio.hidden = !blob;
    if (blob) el.audio.src = st.audioUrl; else el.audio.removeAttribute('src');
    el.audioEmpty.hidden = !!blob;
    el.audioEmpty.textContent = emptyText;
    el.audioBadge.hidden = !badge;
    el.audioBadge.textContent = badge;
    el.audioBadge.dataset.tone = tone;
    el.audioCard.dataset.hasAudio = String(!!(blob || voice));
  }

  async function deleteAudio() {
    if (st.draft) {
      st.draft = null;
      setStatus(el.createStatus, '');
      await renderAudio();
      sync();
      return;
    }
    const voice = tts().getVoice();
    if (!voice) return;
    const onServer = voice.storage === 'server';
    if (!confirm(onServer
      ? '刪除後，這個瀏覽器與伺服器上的音檔和聲音資料都會刪除，TTS 改回瀏覽器內建語音。確定嗎？'
      : '刪除後，TTS 改回瀏覽器內建語音。確定嗎？')) return;
    st.busy = true;
    sync();
    try {
      stopPlayer();
      await tts().deleteVoice({ server: onServer });
      await tts().clearClips().catch(() => {});
      setStatus(el.createStatus, onServer ? '已刪除（含伺服器上的那份）。' : '已刪除。', 'ok');
    } catch (error) {
      setStatus(el.createStatus, `刪除失敗：${error.message}`, 'error');
    } finally {
      st.busy = false;
      await renderAudio();
      await refreshRowStates();
      sync();
    }
  }

  async function changeServerSync() {
    const enabled = el.serverSync.checked;
    const voice = tts().getVoice();
    if (enabled && !confirm('確定要把你的參考錄音與聲音資料存到 AlgoShowMaker 伺服器嗎？\n\n換電腦登入就能直接使用；但若伺服器或你的帳號外洩，別人可能拿來模仿你的聲音。之後取消勾選即可刪除伺服器上的那份。')) {
      el.serverSync.checked = false;
      return;
    }
    if (!voice || st.draft) {
      setStatus(el.createStatus, enabled ? '建立聲音資料時會一併上傳到伺服器。' : '建立聲音資料時只存在這個瀏覽器。');
      return;
    }
    st.busy = true;
    sync();
    setStatus(el.createStatus, enabled ? '上傳到伺服器…' : '刪除伺服器上的那份…');
    try {
      await tts().setServerSync(enabled);
      setStatus(el.createStatus, enabled ? '已同步到伺服器。' : '已刪除伺服器上的那份，只留在這個瀏覽器。', 'ok');
    } catch (error) {
      el.serverSync.checked = !enabled;
      setStatus(el.createStatus, `同步失敗：${error.message}`, 'error');
    } finally {
      st.busy = false;
      await renderAudio();
      sync();
    }
  }

  async function createVoice() {
    const refText = el.refText.value.trim();
    const storage = el.serverSync.checked ? 'server' : 'local';
    st.busy = true;
    sync();
    setStatus(el.createStatus, '準備模型…（第一次需要下載，可能要幾分鐘）');
    const startedAt = performance.now();
    try {
      stopPlayer();
      const encoded = await tts().encodeReference(st.draft.pcm);
      setStatus(el.createStatus, storage === 'server' ? '上傳到伺服器…' : '儲存在這個瀏覽器…');
      await tts().saveVoice({
        refText, tokens: encoded.tokens, numCodebooks: encoded.numCodebooks, duration: encoded.duration,
        storage, refAudioWav: st.draft.wav, enabled: el.consent.checked
      });
      st.draft = null;
      setStatus(el.createStatus, `完成（${((performance.now() - startedAt) / 1000).toFixed(0)} 秒）。可以在下方測試。`, 'ok');
    } catch (error) {
      setStatus(el.createStatus, `建立失敗：${error.message}`, 'error');
    } finally {
      st.busy = false;
      await renderAudio();
      await refreshRowStates();
      sync();
    }
  }

  async function changeConsent() {
    if (tts().getVoice()) await tts().setEnabled(el.consent.checked);
    if (!el.consent.checked) stopPlayer();
    await refreshRowStates();
    sync();
  }

  function onEngineStatus(status) {
    if (!dialog?.open || !st.busy) return;
    if (['downloading', 'loading', 'encoding'].includes(status.state)) setStatus(el.createStatus, status.detail);
  }

  // ─── 測試語音 ──────────────────────────────────────────────────────────────
  async function refreshRowStates() {
    const engine = tts();
    for (const text of st.rows) {
      if (st.rowState.get(text) === '產生中…' || st.rowState.get(text) === '等待中') continue;
      const has = engine?.isActive() ? await engine.hasClip(text).catch(() => false) : false;
      st.rowState.set(text, has ? '' : '未產生');
    }
    renderRows();
  }

  function renderRows() {
    const active = !!tts()?.isActive();
    el.clipList.replaceChildren(...st.rows.map(text => {
      const state = st.rowState.get(text) ?? '未產生';
      const working = state === '產生中…' || state === '等待中';
      const item = document.createElement('li');
      item.className = 'asm-clip';
      item.dataset.playing = String(st.playingText === text);
      const play = document.createElement('button');
      play.type = 'button';
      play.className = 'asm-icon-btn';
      const playing = st.playingText === text;
      play.innerHTML = playing ? ICON.stop : ICON.play;
      play.title = playing ? '停止' : '播放';
      play.setAttribute('aria-label', `${play.title}：${text}`);
      play.disabled = !active || working;
      play.addEventListener('click', () => (playing ? stopPlayer() : playRow(text)));
      const label = document.createElement('span');
      label.className = 'asm-clip-text';
      label.textContent = text;
      const status = document.createElement('span');
      status.className = 'asm-clip-state';
      status.textContent = state;
      const regen = document.createElement('button');
      regen.type = 'button';
      regen.className = 'asm-btn';
      regen.textContent = '重新生成';
      regen.disabled = !active || working || st.busy;
      regen.addEventListener('click', () => regenerateRow(text));
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'asm-icon-btn danger';
      remove.innerHTML = ICON.close;
      remove.title = '刪除';
      remove.setAttribute('aria-label', `刪除：${text}`);
      remove.disabled = working;
      remove.addEventListener('click', () => removeRow(text));
      item.append(play, label, status, regen, remove);
      return item;
    }));
  }

  async function generateRow(text, { force = false } = {}) {
    st.rowState.set(text, '產生中…');
    renderRows();
    try {
      const { blob } = await tts().getClip(text, { force });
      st.rowState.set(text, '');
      return blob;
    } catch (error) {
      st.rowState.set(text, '失敗');
      setStatus(el.testStatus, `產生失敗：${error.message}`, 'error');
      return null;
    } finally {
      renderRows();
    }
  }

  async function generateTests() {
    const lines = [...new Set(el.testText.value.split(/\n+/).map(line => line.trim()).filter(Boolean))].slice(0, 12);
    if (!lines.length) return;
    st.rows = lines;
    saveTestLines();
    st.generating = true;
    sync();
    for (const text of lines) if (!st.rowState.has(text) || st.rowState.get(text) !== '') st.rowState.set(text, '等待中');
    await refreshRowStates();
    for (const text of lines) if (st.rowState.get(text) === '未產生') st.rowState.set(text, '等待中');
    renderRows();
    const startedAt = performance.now();
    let made = 0;
    for (const text of lines) {
      if (!dialog.open || !st.rows.includes(text)) continue;
      if (st.rowState.get(text) !== '等待中') continue;
      setStatus(el.testStatus, `產生第 ${lines.indexOf(text) + 1}／${lines.length} 段…`);
      if (await generateRow(text)) made += 1;
    }
    st.generating = false;
    if (el.testStatus.dataset.tone !== 'error') {
      setStatus(el.testStatus, made ? `完成，產生 ${made} 段，花了 ${((performance.now() - startedAt) / 1000).toFixed(0)} 秒。` : '都已產生過，可以直接播放。', 'ok');
    }
    sync();
  }

  async function playRow(text) {
    stopPlayer();
    const blob = st.rowState.get(text) === '' ? (await tts().getClip(text).catch(() => null))?.blob : await generateRow(text);
    if (!blob) return;
    const audio = new Audio(URL.createObjectURL(blob));
    st.player = audio;
    st.playingText = text;
    audio.onended = () => stopPlayer();
    audio.play().catch(() => stopPlayer());
    renderRows();
  }

  function stopPlayer() {
    if (st.player) {
      st.player.pause();
      URL.revokeObjectURL(st.player.src);
    }
    st.player = null;
    st.playingText = '';
    if (dialog) renderRows();
  }

  async function regenerateRow(text) {
    if (st.playingText === text) stopPlayer();
    if (await generateRow(text, { force: true })) playRow(text);
  }

  async function removeRow(text) {
    if (st.playingText === text) stopPlayer();
    await tts()?.deleteClip(text).catch(() => {});
    st.rows = st.rows.filter(row => row !== text);
    st.rowState.delete(text);
    saveTestLines();
    renderRows();
  }

  // ─── 按鈕狀態 ──────────────────────────────────────────────────────────────
  function sync() {
    if (!dialog) return;
    const engine = tts();
    const voice = engine?.getVoice();
    const recording = st.recorder?.state === 'recording';
    const consent = el.consent.checked;
    el.recordBtn.disabled = st.busy;
    el.uploadBtn.disabled = st.busy || recording;
    el.deleteAudioBtn.disabled = st.busy || recording || (!st.draft && !voice);
    el.serverSync.disabled = st.busy;
    const ready = st.draft && st.draft.seconds >= MIN_REF_S && el.refText.value.trim();
    el.createBtn.disabled = st.busy || recording || !ready || !consent;
    el.createBtn.title = !consent ? '請先勾選最下方的同意' : (!st.draft ? '先錄音或上傳音檔' : '');
    const active = !!engine?.isActive();
    el.testBtn.disabled = st.busy || st.generating || !active;
    if (!st.generating && !active) {
      setStatus(el.testStatus, !voice ? '先建立聲音資料才能測試。' : (!consent ? '勾選最下方的同意後才能測試。' : ''));
    } else if (active && /先建立|勾選最下方/.test(el.testStatus.textContent)) {
      setStatus(el.testStatus, '');
    }
    renderRows();
  }

  // ─── 入口 ──────────────────────────────────────────────────────────────────
  document.addEventListener('click', event => {
    const trigger = event.target.closest?.('[data-asm-settings]');
    if (!trigger) return;
    event.preventDefault();
    open(trigger.dataset.asmSettings || 'voice');
  });

  window.ASMSettings = { open, close: () => dialog?.close() };
})();
