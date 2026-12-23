// -----------------------------------------------------------------------------
// 個人聲音 TTS（OmniVoice，瀏覽器內 WebGPU）
// 管理「我的聲音」資料、產生語音的工作佇列、語音快取與播放。模型在需要產生時才載入，
// 佇列清空一段時間後結束 worker，釋放顯示卡記憶體；模型檔留在瀏覽器 OPFS，下次不必重新下載。
// 沒有登入、沒有設定聲音、聲音被停用或瀏覽器不支援 WebGPU＋shader-f16 時，isActive() 為 false，
// tts.js 會照舊使用瀏覽器內建語音。
// -----------------------------------------------------------------------------
;(function () {
  // 投影片裡的動畫 iframe 與投影片同源：直接共用父頁的引擎，只會有一個模型、一條佇列與一份快取，
  // 優先順序才能跨投影片與動畫一起排。
  try {
    if (window.parent !== window && window.parent.ASMVoiceTTS && window.parent.location.origin === window.location.origin) {
      window.ASMVoiceTTS = window.parent.ASMVoiceTTS;
      return;
    }
  } catch { /* 跨來源：用自己的引擎 */ }

  const ENGINE_ID = 'omnivoice-vocoloco-0.1.0';
  const MODEL_BASE_URL = 'https://huggingface.co/Gigsu/vocoloco-onnx/resolve/2c301ff95a826f76ec9ff3d93233318f91362bf5';
  const WORKER_URL = '/vendor/vocoloco/workers/tts-worker.js';
  const DB_NAME = 'algoshowmaker-voice-v1';
  const NUM_STEP = 32;
  const SAMPLE_RATE = 24000;
  const IDLE_RELEASE_MS = 20000;
  const CLIP_CACHE_LIMIT_BYTES = 500 * 1024 * 1024;
  const MEMORY_CLIPS = 48;
  const TOKEN_KEY = 'algo_jwt_token';
  const USERNAME_KEY = 'algo_username';
  const ENGINE_PREF_KEY = 'asm-tts-engine';   // 'browser' | 'custom'
  const TEXT_VERSION = 'zh-s3';               // 念字前的文字處理版本（數字逐位轉國字、繁轉簡）；改了要換，舊快取才不會混用
  const T2S_URL = '/vendor/opencc/t2s-chars.js';

  const listeners = new Set();
  let status = { state: 'idle', detail: '' };
  let voice = null;              // 目前使用者的聲音紀錄
  let supported = null;          // WebGPU＋shader-f16
  let engineBroken = false;      // 引擎在這台電腦載入失敗：本次頁面改用瀏覽器語音

  // ---------------------------------------------------------------------------
  // 小工具
  // ---------------------------------------------------------------------------
  function readStorage(key) {
    try { return localStorage.getItem(key) || ''; } catch { return ''; }
  }
  function authToken() { return readStorage(TOKEN_KEY); }
  function userKey() {
    const token = authToken();
    if (!token) return '';
    return `user:${readStorage(USERNAME_KEY) || 'account'}`;
  }
  function setStatus(state, detail = '', extra = {}) {
    status = { state, detail, ...extra };
    listeners.forEach(listener => { try { listener(status); } catch {} });
    window.dispatchEvent?.(new CustomEvent('asm-voice-tts-status', { detail: status }));
  }
  function toBase64(buffer) {
    const bytes = new Uint8Array(buffer);
    let binary = '';
    for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(binary);
  }
  function fromBase64(text) {
    const binary = atob(text);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes.buffer;
  }
  async function sha256(text) {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
    return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
  }
  function normalizeSpeech(text) {
    return String(text ?? '').replace(/\s+/g, ' ').trim();
  }

  // OmniVoice 對繁體字常念錯（例如「篩」「範」），送進模型前逐字轉成簡體；畫面文字不變。
  // 破音字或還是念錯的字由使用者在台詞用 {字:讀音} 標示。
  let t2sMap = null;
  let t2sLoad = null;
  function loadT2S() {
    if (!t2sLoad) {
      t2sLoad = import(T2S_URL).then(module => {
        const chars = Array.from(module.default || '');
        const map = new Map();
        for (let i = 0; i + 1 < chars.length; i += 2) map.set(chars[i], chars[i + 1]);
        t2sMap = map;
      }).catch(() => { t2sMap = new Map(); });
    }
    return t2sLoad;
  }
  async function modelText(text) {
    await loadT2S();
    const spoken = window.numbersToChineseSpeech ? window.numbersToChineseSpeech(normalizeSpeech(text)) : normalizeSpeech(text);
    return Array.from(spoken, char => t2sMap.get(char) || char).join('');
  }
  function wavBlob(pcm, sampleRate) {
    const buffer = new ArrayBuffer(44 + pcm.length * 2);
    const view = new DataView(buffer);
    const write = (offset, value) => { for (let i = 0; i < value.length; i++) view.setUint8(offset + i, value.charCodeAt(i)); };
    write(0, 'RIFF'); view.setUint32(4, 36 + pcm.length * 2, true); write(8, 'WAVE'); write(12, 'fmt ');
    view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
    view.setUint32(24, sampleRate, true); view.setUint32(28, sampleRate * 2, true);
    view.setUint16(32, 2, true); view.setUint16(34, 16, true);
    write(36, 'data'); view.setUint32(40, pcm.length * 2, true);
    for (let i = 0; i < pcm.length; i++) view.setInt16(44 + i * 2, Math.max(-1, Math.min(1, pcm[i])) * 0x7fff, true);
    return new Blob([buffer], { type: 'audio/wav' });
  }

  // ---------------------------------------------------------------------------
  // IndexedDB：voices（每位使用者一筆聲音）與 clips（產生過的語音）
  // ---------------------------------------------------------------------------
  let dbPromise = null;
  function db() {
    if (!dbPromise) {
      dbPromise = new Promise((resolve, reject) => {
        if (!window.indexedDB) return reject(new Error('IndexedDB unavailable'));
        const request = indexedDB.open(DB_NAME, 1);
        request.onupgradeneeded = () => {
          const database = request.result;
          if (!database.objectStoreNames.contains('voices')) database.createObjectStore('voices');
          if (!database.objectStoreNames.contains('clips')) database.createObjectStore('clips');
        };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      dbPromise.catch(() => { dbPromise = null; });
    }
    return dbPromise;
  }
  async function idb(store, mode, run) {
    const database = await db();
    return new Promise((resolve, reject) => {
      const tx = database.transaction(store, mode);
      let result;
      const request = run(tx.objectStore(store));
      if (request) request.onsuccess = () => { result = request.result; };
      tx.oncomplete = () => resolve(result);
      tx.onabort = tx.onerror = () => reject(tx.error);
    });
  }
  const getRecord = (store, key) => idb(store, 'readonly', objectStore => objectStore.get(key));
  const putRecord = (store, key, value) => idb(store, 'readwrite', objectStore => objectStore.put(value, key));
  const deleteRecord = (store, key) => idb(store, 'readwrite', objectStore => objectStore.delete(key));

  // ---------------------------------------------------------------------------
  // 支援偵測與聲音載入
  // ---------------------------------------------------------------------------
  async function detectSupport() {
    if (supported !== null) return supported;
    try {
      if (!navigator.gpu) return (supported = false);
      const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
      supported = !!adapter && adapter.features.has('shader-f16');
    } catch { supported = false; }
    return supported;
  }

  async function fetchServerVoice({ includeAudio = false } = {}) {
    const token = authToken();
    if (!token) return null;
    const response = await fetch(`/api/user/voice${includeAudio ? '?audio=1' : ''}`, { headers: { Authorization: `Bearer ${token}` } });
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(`無法讀取伺服器上的聲音（${response.status}）`);
    const data = await response.json();
    return data.voice || null;
  }

  function serverToRecord(remote) {
    return {
      id: `server-${new Date(remote.updatedAt).getTime()}`,
      refText: remote.refText,
      tokens: fromBase64(remote.tokens),
      numCodebooks: remote.numCodebooks,
      duration: remote.duration,
      engine: remote.engine,
      storage: 'server',
      enabled: true,
      updatedAt: remote.updatedAt
    };
  }

  async function loadVoice() {
    const key = userKey();
    voice = null;
    if (!key) return null;
    let record = await getRecord('voices', key).catch(() => null);
    if (!record) {
      // 本機沒有：如果使用者之前選擇上傳過，從自己的帳號取回並快取在本機。
      const remote = await fetchServerVoice().catch(() => null);
      if (remote) {
        record = serverToRecord(remote);
        await putRecord('voices', key, record).catch(() => {});
      }
    }
    voice = record || null;
    return voice;
  }

  const ready = (async () => {
    try {
      await Promise.all([detectSupport(), loadVoice()]);
    } catch { /* 沒有可用聲音 */ }
    return api.isActive();
  })();

  // ---------------------------------------------------------------------------
  // Worker：需要時才建立；佇列清空 IDLE_RELEASE_MS 後結束以釋放顯示卡記憶體
  // ---------------------------------------------------------------------------
  let worker = null;
  let workerReady = null;
  let idleTimer = 0;
  const workerJobs = new Map(); // jobId/requestId → { resolve, reject }
  let jobSeq = 0;

  function rejectAllWorkerJobs(error) {
    workerJobs.forEach(job => job.reject(error));
    workerJobs.clear();
  }

  function releaseWorker({ silent = false } = {}) {
    clearTimeout(idleTimer);
    idleTimer = 0;
    if (!worker) return;
    try { worker.terminate(); } catch {}
    worker = null;
    workerReady = null;
    rejectAllWorkerJobs(new Error('released'));
    if (!silent) setStatus('idle', '模型已釋放');
  }

  function scheduleRelease() {
    clearTimeout(idleTimer);
    if (queue.length || running) return;
    idleTimer = setTimeout(() => { if (!queue.length && !running && !encoding) releaseWorker(); }, IDLE_RELEASE_MS);
  }

  function ensureWorker() {
    clearTimeout(idleTimer);
    if (workerReady) return workerReady;
    setStatus('loading', '載入語音模型…');
    worker = new Worker(WORKER_URL, { type: 'module' });
    workerReady = new Promise((resolve, reject) => {
      worker.onmessage = event => {
        const message = event.data || {};
        switch (message.type) {
          case 'ready':
            setStatus('ready', '語音模型已載入');
            resolve();
            break;
          case 'progress':
            if (message.stage === 'downloading' || message.stage === 'encoder-download') {
              const pct = message.totalBytes ? Math.floor(message.loadedBytes / message.totalBytes * 100) : null;
              setStatus('downloading', `${message.stage === 'downloading' ? '下載語音模型' : '下載聲音編碼器'}${pct != null ? ` ${pct}%` : ''}`, { loadedBytes: message.loadedBytes, totalBytes: message.totalBytes });
            } else if (message.stage === 'generating') {
              setStatus('generating', `產生語音 ${message.step}/${message.numStep}`, { step: message.step, numStep: message.numStep });
            } else if (message.stage === 'loading') {
              const pct = /(\d+)%/.exec(message.detail || '')?.[1];
              const detail = `載入語音模型${pct ? ` ${pct}%` : '…'}`;
              if (status.state !== 'loading' || status.detail !== detail) setStatus('loading', detail);
            } else if (message.stage === 'encoding' && !/cached voice/i.test(message.detail || '')) {
              setStatus('encoding', '分析聲音中…');
            }
            break;
          case 'audio': {
            const job = workerJobs.get(message.jobId);
            if (job) { workerJobs.delete(message.jobId); job.resolve(message); }
            break;
          }
          case 'encoded': {
            const job = workerJobs.get(message.requestId);
            if (job) { workerJobs.delete(message.requestId); job.resolve(message); }
            break;
          }
          case 'encode-error': {
            const job = workerJobs.get(message.requestId);
            if (job) { workerJobs.delete(message.requestId); job.reject(new Error(message.message || '聲音編碼失敗')); }
            break;
          }
          case 'cancelled': {
            const job = workerJobs.get(message.jobId);
            if (job) { workerJobs.delete(message.jobId); job.reject(new Error('cancelled')); }
            break;
          }
          case 'error': {
            const job = message.jobId != null && workerJobs.get(message.jobId);
            if (job) {
              workerJobs.delete(message.jobId);
              job.reject(new Error(message.message || '語音產生失敗'));
            } else {
              // 載入失敗（不支援、下載中斷、顯示卡記憶體不足）：本頁之後改用瀏覽器語音，重新整理再試。
              engineBroken = true;
              setStatus('error', message.message || '語音模型載入失敗');
              reject(new Error(message.message || '語音模型載入失敗'));
            }
            break;
          }
          default:
            break;
        }
      };
      worker.onerror = event => {
        engineBroken = true;
        setStatus('error', event.message || '語音模型 worker 錯誤');
        reject(new Error(event.message || 'worker error'));
      };
    });
    workerReady.catch(() => releaseWorker({ silent: true }));
    worker.postMessage({ type: 'init', modelBaseUrl: MODEL_BASE_URL, confirmDownload: false });
    try { navigator.storage?.persist?.(); } catch {}
    return workerReady;
  }

  function workerCall(message, key, transfers = []) {
    return new Promise((resolve, reject) => {
      workerJobs.set(message[key], { resolve, reject });
      worker.postMessage(message, transfers);
    });
  }

  // ---------------------------------------------------------------------------
  // 產生語音的佇列：播放要用的句子插到最前面，預取的句子依序排在後面
  // ---------------------------------------------------------------------------
  const queue = [];               // { key, text, priority, promise, resolve, reject }
  const queuedByKey = new Map();
  let running = null;
  let encoding = false;
  const memoryClips = new Map();  // key → Blob
  const keyByText = new Map();    // 文字 → 快取鍵（同一個聲音版本內）
  const knownCached = new Set();  // 確定已在 IndexedDB 的快取鍵，預取時不必再查
  let keyScope = '';
  const clipListeners = new Set();
  const channelStamp = new Map(); // 預取頻道 → 最近一次排程的序號；越新的頻道越優先
  let stampSeq = 0;

  function rememberClip(key, blob) {
    memoryClips.delete(key);
    memoryClips.set(key, blob);
    while (memoryClips.size > MEMORY_CLIPS) memoryClips.delete(memoryClips.keys().next().value);
  }

  async function clipKey(text) {
    if (!voice) throw new Error('no voice');
    const value = normalizeSpeech(text);
    const scope = `${voice.id}|${voice.updatedAt}`;
    if (keyScope !== scope) { keyScope = scope; keyByText.clear(); knownCached.clear(); }
    if (keyByText.has(value)) return keyByText.get(value);
    const key = await sha256([ENGINE_ID, NUM_STEP, TEXT_VERSION, voice.id, voice.updatedAt, value].join('|'));
    keyByText.set(value, key);
    return key;
  }

  async function cachedClip(key) {
    if (memoryClips.has(key)) return memoryClips.get(key);
    const record = await getRecord('clips', key).catch(() => null);
    if (!record?.audio) { knownCached.delete(key); return null; }
    knownCached.add(key);
    rememberClip(key, record.audio);
    if (Date.now() - (record.lastUsedAt || 0) > 60 * 60 * 1000) {
      putRecord('clips', key, { ...record, lastUsedAt: Date.now() }).catch(() => {});
    }
    return record.audio;
  }

  // 佇列順序：有人在等的（正在播放的句子）最前面，照加入順序；其餘是預取，
  // 先比頻道（最近排程的頻道優先，例如目前這頁或正在播的動畫），同頻道再照排程給的順序。
  function sortQueue() {
    const rank = job => (job.priority ? [0, job.seq, 0] : [1, -(channelStamp.get(job.channel) || 0), job.order]);
    queue.sort((x, y) => {
      const a = rank(x), b = rank(y);
      return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
    });
  }

  let jobSeqNo = 0;
  function enqueue(key, text, priority, { channel = 'default', order = 0 } = {}) {
    const existing = queuedByKey.get(key);
    if (existing) {
      if (priority && !existing.priority) { existing.priority = true; existing.seq = ++jobSeqNo; }
      if (!existing.priority) { existing.channel = channel; existing.order = order; }
      sortQueue();
      return existing.promise;
    }
    const job = { key, text, priority, channel, order, seq: ++jobSeqNo };
    job.promise = new Promise((resolve, reject) => { job.resolve = resolve; job.reject = reject; });
    job.promise.catch(() => {});
    queuedByKey.set(key, job);
    queue.push(job);
    sortQueue();
    pump();
    return job.promise;
  }

  async function pump() {
    if (running || encoding || !queue.length) return;
    running = queue.shift();
    const job = running;
    try {
      await ensureWorker();
      const refTokens = new Int32Array(voice.tokens.slice(0));
      const jobId = `tts-${++jobSeq}`;
      const result = await workerCall({
        type: 'synthesize', jobId, text: await modelText(job.text), lang: null, numStep: NUM_STEP,
        guidanceScale: 2.0, tShift: 0.1, speed: 1.0, tempo: 1.0, seed: null, instruct: null,
        normalize: true, leadMs: 80, trailMs: 150,
        refTokens, refText: voice.refText, denoise: false
      }, 'jobId', [refTokens.buffer]);
      const blob = wavBlob(result.pcm, result.sampleRate || SAMPLE_RATE);
      rememberClip(job.key, blob);
      putRecord('clips', job.key, {
        audio: blob, bytes: blob.size, durationMs: Math.round(result.pcm.length / (result.sampleRate || SAMPLE_RATE) * 1000),
        voiceId: voice.id, engine: ENGINE_ID, createdAt: Date.now(), lastUsedAt: Date.now()
      }).then(() => { knownCached.add(job.key); return trimClipCache(); }).catch(() => {});
      job.resolve(blob);
      clipListeners.forEach(listener => { try { listener({ key: job.key, text: job.text }); } catch {} });
    } catch (error) {
      job.reject(error);
    } finally {
      queuedByKey.delete(job.key);
      running = null;
      if (!queue.length) setStatus('idle', '');
      if (engineBroken) {
        queue.splice(0).forEach(item => { queuedByKey.delete(item.key); item.reject(new Error('engine unavailable')); });
      }
      pump();
      scheduleRelease();
    }
  }

  let trimming = false;
  async function trimClipCache() {
    if (trimming) return;
    trimming = true;
    try {
      const entries = [];
      await idb('clips', 'readonly', store => {
        const request = store.openCursor();
        request.onsuccess = () => {
          const cursor = request.result;
          if (!cursor) return;
          entries.push({ key: cursor.key, bytes: cursor.value?.bytes || 0, lastUsedAt: cursor.value?.lastUsedAt || 0 });
          cursor.continue();
        };
        return null;
      });
      let total = entries.reduce((sum, entry) => sum + entry.bytes, 0);
      if (total <= CLIP_CACHE_LIMIT_BYTES) return;
      entries.sort((a, b) => a.lastUsedAt - b.lastUsedAt);
      for (const entry of entries) {
        if (total <= CLIP_CACHE_LIMIT_BYTES * 0.9) break;
        await deleteRecord('clips', entry.key).catch(() => {});
        memoryClips.delete(entry.key);
        knownCached.delete(entry.key);
        total -= entry.bytes;
      }
    } finally {
      trimming = false;
    }
  }

  async function getClip(text, { priority = true, force = false } = {}) {
    const key = await clipKey(text);
    if (force) await dropClip(key);
    const cached = await cachedClip(key);
    if (cached) return { blob: cached, cached: true };
    return { blob: await enqueue(key, text, priority), cached: false };
  }

  // 預取：texts 照優先順序排好（例如目前這句 → 這頁後面 → 下一頁… → 上一頁）。
  // 同一個 channel 再次呼叫時，取代該頻道還沒開始、也沒人在等的舊工作，並把這個頻道排到最前面。
  async function prefetch(texts, { channel = 'default' } = {}) {
    if (!api.isActive()) return;
    const stamp = ++stampSeq;
    channelStamp.set(channel, stamp);
    const wanted = new Map();
    for (const text of texts || []) {
      const value = normalizeSpeech(text);
      if (!value) continue;
      const key = await clipKey(value).catch(() => null);
      if (!key || wanted.has(key)) continue;
      wanted.set(key, value);
    }
    if (channelStamp.get(channel) !== stamp) return; // 已有更新的排程
    for (let i = queue.length - 1; i >= 0; i--) {
      const job = queue[i];
      if (job.priority || job.channel !== channel || wanted.has(job.key)) continue;
      queue.splice(i, 1);
      queuedByKey.delete(job.key);
      job.reject(new Error('superseded'));
    }
    let order = 0;
    for (const [key, value] of wanted) {
      order += 1;
      if (running?.key === key || knownCached.has(key) || memoryClips.has(key)) continue;
      if (!queuedByKey.has(key) && await cachedClip(key)) continue;
      if (channelStamp.get(channel) !== stamp) return;
      enqueue(key, value, false, { channel, order });
    }
  }

  // 這些句子裡有幾句已經產生好（預先生成的進度用）。
  async function countReady(texts) {
    if (!voice) return { ready: 0, total: 0 };
    const keys = new Set();
    for (const text of texts || []) {
      const value = normalizeSpeech(text);
      if (value) keys.add(await clipKey(value));
    }
    let ready = 0;
    for (const key of keys) {
      if (knownCached.has(key) || memoryClips.has(key) || await cachedClip(key)) ready += 1;
    }
    return { ready, total: keys.size };
  }

  // 瀏覽器內建語音或自訂（我的聲音）；沒選過時，有聲音就用自訂。
  const engineListeners = new Set();
  function getEngine() {
    const pref = readStorage(ENGINE_PREF_KEY);
    if (pref === 'browser' || pref === 'custom') return pref;
    return voice ? 'custom' : 'browser';
  }
  function setEngine(engine) {
    const value = engine === 'custom' ? 'custom' : 'browser';
    try { localStorage.setItem(ENGINE_PREF_KEY, value); } catch {}
    if (value === 'browser') cancelQueuedPrefetch();
    engineListeners.forEach(listener => { try { listener(value); } catch {} });
  }
  function cancelQueuedPrefetch() {
    for (let i = queue.length - 1; i >= 0; i--) {
      if (queue[i].priority) continue;
      const [job] = queue.splice(i, 1);
      queuedByKey.delete(job.key);
      job.reject(new Error('cancelled'));
    }
  }

  // ---------------------------------------------------------------------------
  // 播放：回傳可暫停／繼續／取消的 handle；產生失敗時交給 fallback（瀏覽器語音）
  // ---------------------------------------------------------------------------
  let currentHandle = null;

  function speak(text, options = {}) {
    const { rate = 1, volume = 1, onstart, onend, onerror, onpending, fallback } = options;
    const handle = {
      personal: true,
      paused: false,
      cancelled: false,
      settled: false,
      audio: null,
      url: '',
      fallbackHandle: null,
      pause() {
        this.paused = true;
        if (this.audio && !this.audio.paused) this.audio.pause();
        this.fallbackHandle?.pause?.();
      },
      resume() {
        this.paused = false;
        if (this.audio && this.audio.paused && !this.settled) this.audio.play().catch(() => {});
        this.fallbackHandle?.resume?.();
      },
      cancel() {
        this.cancelled = true;
        this.settled = true;
        if (this.audio) { try { this.audio.pause(); } catch {} }
        if (this.url) URL.revokeObjectURL(this.url);
        this.fallbackHandle?.cancel?.();
        if (currentHandle === this) currentHandle = null;
      }
    };
    currentHandle?.cancel();
    currentHandle = handle;
    const finish = callback => event => {
      if (handle.settled) return;
      handle.settled = true;
      if (handle.url) URL.revokeObjectURL(handle.url);
      if (currentHandle === handle) currentHandle = null;
      if (typeof callback === 'function') callback(event);
    };
    const end = finish(onend);
    const fail = finish(onerror);
    (async () => {
      let clip;
      try {
        const key = await clipKey(text);
        const cached = await cachedClip(key);
        if (cached) clip = cached;
        else {
          if (typeof onpending === 'function') onpending();
          clip = await enqueue(key, text, true);
        }
      } catch (error) {
        if (handle.cancelled) return;
        if (typeof fallback === 'function') {
          handle.fallbackHandle = await fallback({ onend: end, onerror: fail });
          if (handle.paused) handle.fallbackHandle?.pause?.();
          if (!handle.fallbackHandle) end({ type: 'end' });
          return;
        }
        fail({ error: 'synthesis-failed', message: error.message });
        return;
      }
      if (handle.cancelled) return;
      handle.url = URL.createObjectURL(clip);
      const audio = new Audio(handle.url);
      handle.audio = audio;
      audio.preservesPitch = true;
      audio.playbackRate = Math.min(2, Math.max(0.5, Number(rate) || 1));
      audio.volume = Math.min(1, Math.max(0, Number(volume)));
      let started = false;
      audio.onplaying = () => {
        if (started || handle.cancelled) return;
        started = true;
        if (typeof onstart === 'function') onstart({ type: 'start' });
      };
      audio.onended = () => end({ type: 'end' });
      audio.onerror = () => fail({ error: 'audio-error' });
      if (!handle.paused) audio.play().catch(error => fail({ error: error?.name === 'NotAllowedError' ? 'not-allowed' : 'audio-error' }));
    })();
    return handle;
  }

  function pauseCurrent() { currentHandle?.pause(); }
  function resumeCurrent() { currentHandle?.resume(); }
  function cancelCurrent() { currentHandle?.cancel(); }

  // ---------------------------------------------------------------------------
  // 聲音設定頁使用的 API
  // ---------------------------------------------------------------------------
  async function encodeReference(pcm24k) {
    encoding = true;
    try {
      await ensureWorker();
      const requestId = `encode-${++jobSeq}`;
      const copy = new Float32Array(pcm24k);
      const result = await workerCall({ type: 'encode-reference', requestId, refAudio: copy }, 'requestId', [copy.buffer]);
      return { tokens: new Int32Array(result.tokens).buffer, numCodebooks: result.numCodebooks, tokenCount: result.tokenCount, duration: result.duration };
    } finally {
      encoding = false;
      setStatus('idle', '');
      pump();
      scheduleRelease();
    }
  }

  async function saveVoice({ refText, tokens, numCodebooks, duration, storage, refAudioWav = null, enabled = true }) {
    const key = userKey();
    if (!key) throw new Error('請先登入');
    const updatedAt = new Date().toISOString();
    let record = {
      id: `local-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
      refText, tokens, numCodebooks, duration, engine: ENGINE_ID, storage: storage === 'server' ? 'server' : 'local',
      enabled: !!enabled, updatedAt, refAudio: refAudioWav || null
    };
    if (record.storage === 'server') {
      const data = await uploadVoice(record);
      record = { ...record, id: `server-${new Date(data.updatedAt).getTime()}`, updatedAt: data.updatedAt };
    } else {
      // 改成只存本機時，順便刪掉之前上傳過的那份，避免伺服器留著舊聲音。
      await deleteServerVoice().catch(() => {});
    }
    await putRecord('voices', key, record);
    voice = record;
    memoryClips.clear();
    setStatus('idle', '');
    return record;
  }

  async function deleteServerVoice() {
    const token = authToken();
    if (!token) return;
    const response = await fetch('/api/user/voice', { method: 'DELETE', headers: { Authorization: `Bearer ${token}` } });
    if (!response.ok) throw new Error(`無法刪除伺服器上的聲音（${response.status}）`);
  }

  async function deleteVoice({ server = true } = {}) {
    const key = userKey();
    if (server) await deleteServerVoice();
    if (key) await deleteRecord('voices', key).catch(() => {});
    voice = null;
    memoryClips.clear();
    releaseWorker();
  }

  async function setEnabled(enabled) {
    const key = userKey();
    if (!voice || !key) return;
    voice = { ...voice, enabled: !!enabled };
    await putRecord('voices', key, voice);
    setStatus('idle', '');
  }

  async function dropClip(key) {
    memoryClips.delete(key);
    knownCached.delete(key);
    await deleteRecord('clips', key).catch(() => {});
  }

  // 刪除某句已產生的語音（設定視窗的測試語音用；下次播放會重新產生）。
  async function deleteClip(text) {
    if (!voice) return;
    await dropClip(await clipKey(text));
  }

  async function hasClip(text) {
    if (!voice) return false;
    return !!(await cachedClip(await clipKey(text)));
  }

  // 設定視窗關閉時呼叫：只釋放「聲音→資料」的編碼器；產生語音的模型照常在閒置後釋放。
  function releaseEncoder() {
    if (worker && workerReady) worker.postMessage({ type: 'release-encoder' });
  }

  // 參考錄音：本機有就用本機，否則（之前上傳過）從自己的帳號取回。
  async function getRefAudio() {
    if (!voice) return null;
    if (voice.refAudio instanceof Blob) return voice.refAudio;
    if (voice.storage !== 'server') return null;
    const remote = await fetchServerVoice({ includeAudio: true }).catch(() => null);
    if (!remote?.refAudio) return null;
    const blob = new Blob([fromBase64(remote.refAudio)], { type: 'audio/wav' });
    voice = { ...voice, refAudio: blob };
    await putRecord('voices', userKey(), voice).catch(() => {});
    return blob;
  }

  async function uploadVoice(record) {
    const body = {
      refText: record.refText, tokens: toBase64(record.tokens), numCodebooks: record.numCodebooks, duration: record.duration, engine: ENGINE_ID,
      ...(record.refAudio ? { refAudio: toBase64(await record.refAudio.arrayBuffer()) } : {})
    };
    const response = await fetch('/api/user/voice', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${authToken()}` },
      body: JSON.stringify(body)
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || `上傳失敗（${response.status}）`);
    return data;
  }

  // 切換是否同步到伺服器：開啟時上傳目前的聲音與錄音，關閉時刪除伺服器上的那份。
  // 聲音 id 不變，已產生的語音照常可用。
  async function setServerSync(enabled) {
    const key = userKey();
    if (!voice || !key) return;
    if (enabled) {
      await getRefAudio();
      await uploadVoice(voice);
    } else {
      await deleteServerVoice();
    }
    voice = { ...voice, storage: enabled ? 'server' : 'local' };
    await putRecord('voices', key, voice);
    setStatus('idle', '');
  }

  async function clearClips() {
    memoryClips.clear();
    knownCached.clear();
    await idb('clips', 'readwrite', store => store.clear());
  }

  async function clipUsage() {
    let bytes = 0, count = 0;
    await idb('clips', 'readonly', store => {
      const request = store.openCursor();
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) return;
        bytes += cursor.value?.bytes || 0;
        count += 1;
        cursor.continue();
      };
      return null;
    }).catch(() => {});
    return { bytes, count };
  }

  async function modelUsage() {
    let bytes = 0;
    try {
      const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('vl-models');
      for await (const handle of dir.values()) {
        if (handle.kind === 'file') { try { bytes += (await handle.getFile()).size; } catch {} }
      }
    } catch { /* 沒有模型檔 */ }
    return bytes;
  }

  async function clearModels() {
    releaseWorker();
    try { await (await navigator.storage.getDirectory()).removeEntry('vl-models', { recursive: true }); } catch {}
    try { for (const name of await caches.keys()) if (/omnivoice|vocoloco/i.test(name)) await caches.delete(name); } catch {}
  }

  const api = {
    ENGINE_ID,
    NUM_STEP,
    SAMPLE_RATE,
    ready,
    isSupported: () => supported === true,
    isActive: () => !!(supported && !engineBroken && voice && voice.enabled !== false && authToken() && userKey() && getEngine() === 'custom'),
    getEngine,
    setEngine,
    onEngineChange(listener) { engineListeners.add(listener); return () => engineListeners.delete(listener); },
    onClip(listener) { clipListeners.add(listener); return () => clipListeners.delete(listener); },
    countReady,
    hasVoice: () => !!voice,
    getVoice: () => voice,
    getStatus: () => status,
    onStatus(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    detectSupport,
    reload: loadVoice,
    fetchServerVoice,
    getClip,
    prefetch,
    speak,
    pauseCurrent,
    resumeCurrent,
    cancelCurrent,
    encodeReference,
    saveVoice,
    deleteVoice,
    setEnabled,
    clearClips,
    clipUsage,
    modelUsage,
    clearModels,
    releaseModel: releaseWorker,
    releaseEncoder,
    deleteClip,
    hasClip,
    getRefAudio,
    setServerSync,
    wavBlob
  };
  window.ASMVoiceTTS = api;
})();
