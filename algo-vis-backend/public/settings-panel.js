// -----------------------------------------------------------------------------
// 全站設定視窗
// 任何帶 data-asm-settings="分頁" 的按鈕（頂部列齒輪、投影片 TTS 面板）都會打開同一個浮動視窗：
// 左側是選項欄，右側是該選項的設定。目前有「我的聲音」與「第三方授權」，之後可再加分頁。
//
// 我的聲音的流程：讀稿錄音（錄音、播放、刪除、上傳整合成同一組按鈕）→ 建立聲音資料
// （可勾選同步伺服器）→ 測試 TTS（每段可播放、重新產生、刪除）。
// 模型只在按下「建立聲音資料」或產生測試語音時才載入；視窗關閉時釋放聲音編碼器，
// 已產生的語音照常保留在快取。實際的模型、佇列與儲存都在 voice-tts.js。
// -----------------------------------------------------------------------------
(() => {
  if (window.ASMSettings) return;

  const VOICE_TTS_SRC = '/voice-tts.js?v=3';
  const POSTPROCESS_SRC = '/vendor/vocoloco/audio-postprocess.js?v=3';
  const TEST_LINES_KEY = 'asm-voice-test-lines';
  const SR = 24000;
  const MIN_REF_S = 3;
  const MAX_REF_S = 30;
  // 預設參考稿（第一版 demo 的中英夾雜稿），使用者可以直接改
  const DEFAULT_REF_TEXT = '大家好，今天我們用 Python 跟 C++ 來實作 binary search。先把陣列 sort 好，再比較中間的 value；如果 target 比較大，就往右半邊找。時間複雜度是 O log n，比 linear search 快很多喔！';
  const DEFAULT_TEST_TEXT = '接下來我們用 binary search 在排序好的 array 裡找 target。\n如果中間的值比 target 小，就往右半邊繼續找。';

  const svg = body => `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;
  const ICON = {
    close: svg('<path d="M6 6l12 12M18 6L6 18"/>'),
    play: '<svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true"><path d="M7 4.5v15l12-7.5z" fill="currentColor"/></svg>',
    stop: '<svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true"><rect x="6" y="6" width="12" height="12" rx="1.5" fill="currentColor"/></svg>',
    pause: '<svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true"><rect x="6" y="5" width="4" height="14" rx="1" fill="currentColor"/><rect x="14" y="5" width="4" height="14" rx="1" fill="currentColor"/></svg>',
    upload: svg('<path d="M12 15V4M7.5 8.5 12 4l4.5 4.5M5 15v4h14v-4"/>'),
    refresh: svg('<path d="M20 11a8 8 0 1 0-2.3 5.7"/><path d="M20 4v7h-7"/>'),
    // 麥克風：沒在錄音時有斜線，錄音中是一般麥克風（變紅色）
    mic: `<svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <rect x="9" y="2.5" width="6" height="11" rx="3"/><path d="M5.5 10.5a6.5 6.5 0 0 0 13 0M12 17v4.5M8.5 21.5h7"/>
      <path class="asm-mic-slash" d="M4 3.5l16 17"/></svg>`,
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
    createMsg: null,      // 建立聲音資料旁的提示文字
    audioUrl: '',
    refAudio: null,       // 參考音檔播放器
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

  // 建立聲音資料旁的存檔點提示：沒建立紅色、建立完成綠色、處理中藍色、失敗紅色。
  function setCreate(text = '', tone = '') {
    st.createMsg = { text, tone };
    renderCreate();
  }

  function renderCreate() {
    if (!el.createStatus) return;
    const voice = tts()?.getVoice();
    const created = !!voice && !st.draft;
    const { text, tone } = st.createMsg || {};
    const state = tone === 'error' ? 'error' : st.busy ? 'working' : created ? 'saved' : 'pending';
    const base = created ? (voice.storage === 'server' ? '已建立・已同步伺服器' : '已建立') : '尚未建立';
    el.createStatus.dataset.state = state;
    el.createText.textContent = text || base;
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
            <p class="asm-settings-lead">建立我的聲音後，投影片與動畫旁白的 TTS 會套用你的聲音（OmniVoice，以本地端顯示卡產生）。</p>
            <div class="asm-engine" role="radiogroup" aria-label="TTS 聲音">
              <label class="asm-radio"><input type="radio" name="asm-tts-engine" value="browser" data-v="engineBrowser" /><span>瀏覽器 TTS</span></label>
              <label class="asm-radio"><input type="radio" name="asm-tts-engine" value="custom" data-v="engineCustom" /><span>自訂 TTS</span></label>
            </div>
            <hr class="asm-divider asm-engine-divider" />

            <div class="asm-alert" data-v="checking">檢查這台電腦…</div>
            <div class="asm-alert" data-v="signedOut" hidden>我的聲音是帳號功能，請先<a data-v="loginLink" href="/">登入</a>。</div>
            <div class="asm-alert error" data-v="unsupported" role="alert" hidden>
              <strong>此電腦不支援 WebGPU</strong>
              這個瀏覽器或顯示卡無法執行語音模型（需要支援 WebGPU 與 16 位元浮點運算，例如 Chrome 或 Edge 121 以上）。在這台電腦上 TTS 會使用瀏覽器內建語音。
            </div>

            <div data-v="flow" hidden>
              <div class="asm-row"><textarea data-v="refText" rows="4" aria-label="參考稿內容"></textarea></div>
              <p class="asm-hint">用平常講話的語氣把上面的稿子完整念一次，在安靜的環境唸，不多唸也不少唸，建議 8~15秒才可以維持生成語音的速度。</p>

              <div class="asm-recorder" data-v="recorder" data-state="empty">
                <button class="asm-mic" type="button" data-v="recordBtn" title="開始錄音" aria-label="開始錄音">${ICON.mic}</button>
                <div class="asm-rec-extra" data-v="recExtra">
                  <span class="asm-rec-time" data-v="recordTime" aria-live="off">0:00</span>
                  <span class="asm-rec-player" data-v="player">
                    <button class="asm-icon-btn" type="button" data-v="refPlayBtn" title="播放" aria-label="播放參考音檔">${ICON.play}</button>
                    <input class="asm-seek" type="range" min="0" max="1000" value="0" step="1" data-v="seek" aria-label="參考音檔進度" />
                    <span class="asm-rec-time" data-v="playTime">0:00 / 0:00</span>
                    <span class="asm-rec-note" data-v="noAudioNote" hidden>這台電腦沒有原始錄音</span>
                    <button class="asm-icon-btn danger" type="button" data-v="deleteAudioBtn" title="刪除音檔" aria-label="刪除音檔">${ICON.close}</button>
                  </span>
                </div>
                <span class="asm-rec-sep" aria-hidden="true"></span>
                <button class="asm-icon-btn" type="button" data-v="uploadBtn" title="上傳音檔（WAV、MP3、M4A 等）" aria-label="上傳音檔">${ICON.upload}</button>
                <input type="file" accept="audio/*" data-v="fileInput" hidden />
              </div>

              <div class="asm-create-row">
                <button class="asm-btn primary" type="button" data-v="createBtn">建立聲音資料</button>
                <span class="asm-save-status" data-v="createStatus" data-state="pending" role="status" aria-live="polite"><span class="asm-save-dot"></span><span data-v="createText">尚未建立</span></span>
                <label class="asm-check">
                  <input type="checkbox" data-v="serverSync" />
                  <span>是否將聲音資料同步到伺服器
                    <small>勾選後會將資料上傳伺服器，之後不需要再重新錄音。</small>
                  </span>
                </label>
              </div>

              <hr class="asm-divider" />

              <textarea data-v="testText" rows="3" aria-label="測試稿"></textarea>
              <p class="asm-hint">請測試生成的語音是否符合預期。</p>
              <div class="asm-row">
                <button class="asm-btn" type="button" data-v="testBtn">產生測試語音</button>
                <span class="asm-status" data-v="testStatus" aria-live="polite"></span>
              </div>
              <ul class="asm-clip-list" data-v="clipList"></ul>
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
                <li>OpenCC 繁簡字表（1.1.9）：Apache-2.0；送進語音模型前把繁體字轉成簡體，見 <a href="/vendor/opencc/LICENSE" target="_blank" rel="noopener">vendor/opencc/LICENSE</a>。</li>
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
    stopRefAudio();
    // 聲音→資料的編碼器用完就卸載；文字→語音的模型照常閒置後釋放，已產生的語音保留在快取。
    tts()?.releaseEncoder?.();
    window.dispatchEvent(new CustomEvent('asm-settings-closed'));
  }

  // ─── 我的聲音 ──────────────────────────────────────────────────────────────
  // 測試語音不看目前選瀏覽器還是自訂 TTS：有聲音資料、電腦支援就能測。
  const canTest = () => !!(tts()?.getVoice() && tts()?.isSupported());

  // 最上面的瀏覽器 TTS／自訂 TTS，跟投影片面板的同一個選項同步。
  function renderEngineChoice() {
    if (!el.engineBrowser) return;
    const engine = tts();
    let choice = 'browser';
    if (engine) choice = engine.getEngine();
    else { try { choice = localStorage.getItem('asm-tts-engine') || 'browser'; } catch {} }
    el.engineBrowser.checked = choice !== 'custom';
    el.engineCustom.checked = choice === 'custom';
    el.engineCustom.disabled = !signedIn() || (engine ? !engine.isSupported() : false);
  }

  async function changeEngine(event) {
    const engine = await ensureVoiceEngine().catch(() => null);
    if (!engine) return;
    engine.setEngine(event.target.value);
  }

  function showOnly(name) {
    for (const key of ['checking', 'signedOut', 'unsupported', 'flow']) el[key].hidden = key !== name;
  }

  async function renderVoicePage() {
    if (!signedIn()) {
      renderEngineChoice();
      el.loginLink.href = `/?next=${encodeURIComponent(location.pathname + location.search)}`;
      showOnly('signedOut');
      return;
    }
    showOnly('checking');
    renderEngineChoice();
    let engine;
    try {
      engine = await ensureVoiceEngine();
      await engine.ready;
      if (!st.busy) await engine.reload();
    } catch (error) {
      showOnly('unsupported');
      return;
    }
    renderEngineChoice();
    if (!engine.isSupported()) {
      showOnly('unsupported');
      return;
    }
    showOnly('flow');
    const voice = engine.getVoice();
    if (!st.initialized) {
      st.initialized = true;
      el.refText.value = voice?.refText || DEFAULT_REF_TEXT;
      el.testText.value = loadTestLines().join('\n') || DEFAULT_TEST_TEXT;
      st.rows = loadTestLines();
      engine.onStatus(onEngineStatus);
      engine.onEngineChange?.(() => { renderEngineChoice(); sync(); });
    }
    // 已拿掉同意勾選：舊版停用過的聲音直接恢復使用。
    if (voice && voice.enabled === false) await engine.setEnabled(true).catch(() => {});
    el.serverSync.checked = voice ? voice.storage === 'server' : el.serverSync.checked;
    await renderAudio();
    await refreshRowStates();
    sync();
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
    el.refText.addEventListener('input', sync);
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
    el.engineBrowser.addEventListener('change', changeEngine);
    el.engineCustom.addEventListener('change', changeEngine);
    el.refPlayBtn.addEventListener('click', toggleRefPlay);
    el.seek.addEventListener('input', () => {
      const audio = st.refAudio;
      if (audio && Number.isFinite(audio.duration)) audio.currentTime = audio.duration * el.seek.value / 1000;
    });
  }

  const clock = seconds => `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, '0')}`;

  // 按鈕組的展開／收合：量出新內容的寬度，從目前寬度用 CSS transition 拉過去。
  function setRecorderState(state) {
    const extra = el.recExtra;
    const from = extra.getBoundingClientRect().width;
    el.recorder.dataset.state = state;
    extra.style.width = 'auto';
    const to = state === 'empty' ? 0 : extra.scrollWidth;
    extra.style.width = `${from}px`;
    void extra.offsetWidth;
    extra.style.width = `${to}px`;
    const recording = state === 'recording';
    el.recordBtn.title = recording ? '停止錄音' : '開始錄音';
    el.recordBtn.setAttribute('aria-label', el.recordBtn.title);
    el.recordBtn.classList.toggle('recording', recording);
  }

  // 錄音
  async function toggleRecording() {
    if (st.recorder?.state === 'recording') { st.recorder.stop(); return; }
    stopRefAudio();
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: false, noiseSuppression: true, autoGainControl: false } });
    } catch (error) {
      setCreate(`無法使用麥克風：${error.message}`, 'error');
      return;
    }
    const chunks = [];
    const recorder = new MediaRecorder(stream);
    st.recorder = recorder;
    recorder.ondataavailable = event => { if (event.data.size) chunks.push(event.data); };
    recorder.onstop = async () => {
      stream.getTracks().forEach(track => track.stop());
      clearInterval(st.recordTimer);
      st.recorder = null;
      if (recorder.discard) { await renderAudio(); sync(); return; }
      await useAudioBlob(new Blob(chunks, { type: recorder.mimeType }), '錄音');
    };
    const startedAt = performance.now();
    el.recordTime.textContent = '0:00';
    st.recordTimer = setInterval(() => {
      const seconds = (performance.now() - startedAt) / 1000;
      el.recordTime.textContent = clock(seconds);
      if (seconds >= MAX_REF_S && recorder.state === 'recording') recorder.stop();
    }, 200);
    recorder.start();
    setCreate();
    setRecorderState('recording');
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
        note = `超過 ${MAX_REF_S} 秒，生成會比較慢，只保留前 ${MAX_REF_S} 秒，稿子也要改成只到這裡。`;
      }
      const seconds = pcm.length / SR;
      st.draft = { pcm, wav: tts().wavBlob(pcm, SR), seconds };
      const advice = seconds < MIN_REF_S ? `太短，至少要 ${MIN_REF_S} 秒，建議 8 秒以上。` : '';
      setCreate([advice, note].filter(Boolean).join(''), advice || note ? 'warn' : '');
    } catch (error) {
      setCreate(`無法讀取音訊：${error.message}`, 'error');
    }
    await renderAudio();
    sync();
  }

  async function renderAudio() {
    stopRefAudio();
    const voice = tts()?.getVoice();
    let blob = null;
    if (st.draft) blob = st.draft.wav;
    else if (voice) blob = await tts().getRefAudio().catch(() => null);
    if (st.audioUrl) URL.revokeObjectURL(st.audioUrl);
    st.audioUrl = blob ? URL.createObjectURL(blob) : '';
    st.refAudio = null;
    if (blob) {
      const audio = new Audio(st.audioUrl);
      audio.preload = 'metadata';
      const duration = () => (Number.isFinite(audio.duration) ? audio.duration : (st.draft?.seconds || Number(voice?.duration) || 0));
      const tick = () => {
        const total = duration();
        el.playTime.textContent = `${clock(audio.currentTime)} / ${clock(total)}`;
        el.seek.value = total ? Math.round(audio.currentTime / total * 1000) : 0;
      };
      audio.addEventListener('loadedmetadata', tick);
      audio.addEventListener('timeupdate', tick);
      audio.addEventListener('ended', () => { setRefPlaying(false); audio.currentTime = 0; tick(); });
      st.refAudio = audio;
      tick();
    }
    const hasSomething = !!(blob || voice);
    el.refPlayBtn.hidden = !blob;
    el.seek.hidden = !blob;
    el.playTime.hidden = !blob;
    el.noAudioNote.hidden = !!blob || !voice;
    setRefPlaying(false);
    if (st.recorder?.state !== 'recording') setRecorderState(hasSomething ? 'audio' : 'empty');
  }

  function setRefPlaying(playing) {
    el.refPlayBtn.innerHTML = playing ? ICON.pause : ICON.play;
    el.refPlayBtn.title = playing ? '暫停' : '播放';
  }

  function toggleRefPlay() {
    const audio = st.refAudio;
    if (!audio) return;
    if (audio.paused) {
      stopPlayer();
      audio.play().then(() => setRefPlaying(true)).catch(() => setRefPlaying(false));
    } else {
      audio.pause();
      setRefPlaying(false);
    }
  }

  function stopRefAudio() {
    if (st.refAudio && !st.refAudio.paused) st.refAudio.pause();
    if (el.refPlayBtn) setRefPlaying(false);
  }

  async function deleteAudio() {
    if (st.draft) {
      st.draft = null;
      setCreate();
      await renderAudio();
      sync();
      return;
    }
    const voice = tts().getVoice();
    if (!voice) return;
    const onServer = voice.storage === 'server';
    st.busy = true;
    sync();
    try {
      stopPlayer();
      await tts().deleteVoice({ server: onServer });
      await tts().clearClips().catch(() => {});
      setCreate(onServer ? '已刪除（含伺服器上的那份）' : '已刪除');
    } catch (error) {
      setCreate(`刪除失敗：${error.message}`, 'error');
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
    if (!voice || st.draft) return; // 還沒建立：建立時照勾選決定要不要上傳
    st.busy = true;
    sync();
    setCreate(enabled ? '上傳到伺服器…' : '刪除伺服器上的那份…');
    try {
      await tts().setServerSync(enabled);
      setCreate(enabled ? '' : '已刪除伺服器上的那份');
    } catch (error) {
      el.serverSync.checked = !enabled;
      setCreate(`同步失敗：${error.message}`, 'error');
    } finally {
      st.busy = false;
      await renderAudio();
      sync();
    }
  }

  function createBlocker() {
    if (!el.refText.value.trim()) return '先填上參考稿。';
    if (!st.draft) return tts().getVoice() ? '已建立。要更新的話，重新錄音或上傳音檔。' : '先錄音或上傳音檔。';
    if (st.draft.seconds < MIN_REF_S) return `錄音太短，至少要 ${MIN_REF_S} 秒。`;
    return '';
  }

  async function createVoice() {
    const blocker = createBlocker();
    if (blocker) { setCreate(blocker, 'warn'); return; }
    const refText = el.refText.value.trim();
    const storage = el.serverSync.checked ? 'server' : 'local';
    st.busy = true;
    sync();
    setCreate('準備模型…（第一次需要下載，可能要幾分鐘）');
    const startedAt = performance.now();
    try {
      stopPlayer();
      const encoded = await tts().encodeReference(st.draft.pcm);
      setCreate(storage === 'server' ? '上傳到伺服器…' : '儲存在這個瀏覽器…');
      await tts().saveVoice({
        refText, tokens: encoded.tokens, numCodebooks: encoded.numCodebooks, duration: encoded.duration,
        storage, refAudioWav: st.draft.wav, enabled: true
      });
      st.draft = null;
      tts().setEngine('custom'); // 建好就改用自訂 TTS
      setCreate(`已建立（${((performance.now() - startedAt) / 1000).toFixed(0)} 秒）`);
    } catch (error) {
      setCreate(`建立失敗：${error.message}`, 'error');
    } finally {
      st.busy = false;
      await renderAudio();
      await refreshRowStates();
      sync();
    }
  }

  function onEngineStatus(status) {
    if (!dialog?.open || !st.busy) return;
    if (['downloading', 'loading', 'encoding'].includes(status.state)) setCreate(status.detail);
  }

  // ─── 測試語音 ──────────────────────────────────────────────────────────────
  async function refreshRowStates() {
    const engine = tts();
    for (const text of st.rows) {
      if (st.rowState.get(text) === '產生中…' || st.rowState.get(text) === '等待中') continue;
      const has = canTest() ? await engine.hasClip(text).catch(() => false) : false;
      st.rowState.set(text, has ? '' : '未產生');
    }
    renderRows();
  }

  function renderRows() {
    const active = canTest();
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
      regen.className = 'asm-icon-btn';
      regen.innerHTML = ICON.refresh;
      regen.title = '重新生成';
      regen.setAttribute('aria-label', `重新生成：${text}`);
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
    stopRefAudio();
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
    el.recordBtn.disabled = st.busy;
    el.uploadBtn.disabled = st.busy || recording;
    el.deleteAudioBtn.disabled = st.busy || recording || (!st.draft && !voice);
    el.serverSync.disabled = st.busy;
    // 按鈕只在忙碌時停用；條件不夠時按下去會說明原因，免得看起來按不動。
    el.createBtn.disabled = st.busy || recording;
    renderCreate();
    const active = canTest();
    el.testBtn.disabled = st.busy || st.generating || !active;
    if (!st.generating && !active) {
      setStatus(el.testStatus, !voice ? '先建立聲音資料才能測試。' : '');
    } else if (active && /先建立/.test(el.testStatus.textContent)) {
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
