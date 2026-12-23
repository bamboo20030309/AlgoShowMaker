// -----------------------------------------------------------------------------
// 瀏覽器語音服務包裝
// 選擇可用語音、切分朗讀工作並以可取消的 callback 回報進度，避免舊播放工作污染新一輪狀態。
// -----------------------------------------------------------------------------
// tts.js - 自動優先選「自然語音」(Microsoft Online Natural/Neural) 的免費方案
;(function () {
  const hasAPI =
    typeof window !== "undefined" &&
    "speechSynthesis" in window &&
    "SpeechSynthesisUtterance" in window;

  let cachedVoices = [];
  let pausedByVisibility = false;
  const ALGOSHOW_TTS_VOICE_REGEX = /(Microsoft).*(Natural|Neural).*(Chinese|Taiwan|zh[-_]?TW)/i;
  const DISABLED_TTS_VOICE_NAMES = new Set([
    'microsoft hanhan - chinese (traditional, taiwan)'
  ]);

  // -----------------------------------------------------------------------------
  // 朗讀標記解析
  // 把停頓與文字標記轉成順序工作，保留原文 offset 供畫面高亮對應。
  // -----------------------------------------------------------------------------
  function parseTTSMarkup(value) {
    const source = String(value ?? "");
    let display = "";
    let speech = "";
    let cursor = 0;
    while (cursor < source.length) {
      if (source[cursor] !== "{") {
        display += source[cursor];
        speech += source[cursor];
        cursor += 1;
        continue;
      }
      const end = source.indexOf("}", cursor + 1);
      if (end < 0) {
        display += source[cursor];
        speech += source[cursor];
        cursor += 1;
        continue;
      }
      const inner = source.slice(cursor + 1, end);
      const separator = inner.indexOf(":");
      if (separator >= 0) {
        display += inner.slice(0, separator);
        speech += inner.slice(separator + 1);
      } else {
        display += inner;
      }
      cursor = end + 1;
    }
    return { display, speech };
  }

  // -----------------------------------------------------------------------------
  // 數字轉國字
  // 語音引擎遇到阿拉伯數字常念成英文或逐位念，送出前一律轉成國字；畫面文字不變。
  // -----------------------------------------------------------------------------
  const CN_DIGITS = '零一二三四五六七八九';
  const CN_MEASURE = '個隻次條種位張本件把台輛顆層組遍倍格行列份頁步輪';
  function digitsOneByOne(text) {
    return Array.from(text, char => CN_DIGITS[Number(char)]).join('');
  }
  // 0–9999 的一節，例如 1010 → 一千零一十
  function sectionToChinese(n) {
    const units = ['', '十', '百', '千'];
    let out = '';
    let zero = false;
    for (let place = 3; place >= 0; place--) {
      const d = Math.floor(n / 10 ** place) % 10;
      if (d === 0) { if (out) zero = true; continue; }
      if (zero) { out += '零'; zero = false; }
      out += CN_DIGITS[d] + units[place];
    }
    return out;
  }
  function integerToChinese(text) {
    const digits = text.replace(/^0+(?=\d)/, '');
    if (digits.length > 16) return digitsOneByOne(text);
    const big = ['', '萬', '億', '兆'];
    const sections = [];
    for (let end = digits.length; end > 0; end -= 4) sections.unshift(Number(digits.slice(Math.max(0, end - 4), end)));
    let out = '';
    let zero = false;
    sections.forEach((value, i) => {
      const unit = big[sections.length - 1 - i];
      if (value === 0) { if (out) zero = true; return; }
      if (out && (zero || value < 1000)) out += '零';
      zero = false;
      out += sectionToChinese(value) + unit;
    });
    if (!out) return '零';
    // 十幾念「十一」不念「一十一」；開頭的 2 帶單位時念「兩」（兩百、兩千、兩萬）
    return out.replace(/^一十/, '十').replace(/^二(?=[百千萬億兆])/, '兩');
  }
  function numbersToChineseSpeech(value) {
    const source = String(value ?? '')
      .replace(/[０-９]/g, char => String.fromCharCode(char.charCodeAt(0) - 0xFEE0))
      .replace(/(\d),(?=\d{3}(?!\d))/g, '$1');
    return source.replace(/(-?)(\d+)(?:\.(\d+))?(%?)/g, (match, minus, whole, fraction, percent, offset) => {
      const before = source.slice(0, offset).trimEnd().slice(-1);
      const after = source.slice(offset + match.length).trimStart().charAt(0);
      // 前面（略過空白）是英文字母、數字、右括號時，減號是運算子（i-1、i - 1），不念「負」
      const negative = minus && !/[A-Za-z0-9_)\]]/.test(before);
      if (minus && !negative) return '-' + numbersToChineseSpeech(match.slice(1));
      let spoken;
      if (/^0\d/.test(whole) || whole.length > 16 || (whole.length === 4 && after === '年')) {
        spoken = digitsOneByOne(whole);          // 007、年份、很長的編號逐位念
      } else if (whole === '2' && !fraction && !percent && after && CN_MEASURE.includes(after)) {
        spoken = '兩';                            // 2個 → 兩個
      } else {
        spoken = integerToChinese(whole);
      }
      if (fraction) spoken += '點' + digitsOneByOne(fraction);
      if (percent) spoken = '百分之' + spoken;
      return (negative ? '負' : '') + spoken;
    });
  }

  // -----------------------------------------------------------------------------
  // 語音清單與偏好排序
  // 瀏覽器語音可能延後載入，因此先快取 voiceschanged，再依語系與 Natural/Neural 名稱排序。
  // -----------------------------------------------------------------------------
  function refreshVoices() {
    if (!hasAPI) return [];
    cachedVoices = window.speechSynthesis.getVoices() || [];
    return cachedVoices;
  }
  if (hasAPI) {
    refreshVoices();
    window.speechSynthesis.onvoiceschanged = refreshVoices;
    document.addEventListener?.('visibilitychange', () => {
      if (document.hidden) {
        pausedByVisibility = window.speechSynthesis.speaking
          || window.speechSynthesis.pending;
        if (pausedByVisibility) {
          try { window.speechSynthesis.pause(); } catch {}
        }
        return;
      }
      if (!pausedByVisibility) return;
      pausedByVisibility = false;
      try { window.speechSynthesis.resume(); } catch {}
    });
  }

  // 等待 voices 可用（Edge/Chrome 需要）
  function waitForVoices(timeoutMs = 2000, intervalMs = 100) {
    return new Promise((resolve) => {
      const start = Date.now();
      (function tick() {
        const v = refreshVoices();
        if (v.length || Date.now() - start > timeoutMs) return resolve(v);
        setTimeout(tick, intervalMs);
      })();
    });
  }

  // 根據語言與偏好自動挑選最自然的 voice
  function pickBestVoice({ lang = "zh-TW", preferredVoiceRegex } = {}) {
    const voices = cachedVoices.length ? cachedVoices : refreshVoices();
    if (!voices.length) return null;
    const selectableVoices = voices.filter(voice => (
      !DISABLED_TTS_VOICE_NAMES.has(String(voice.name || '').trim().toLowerCase())
    ));
    if (!selectableVoices.length) return null;

    // 預設偏好：Microsoft 線上自然語音（名稱常含 Natural / Neural），且為非本機(localService=false)
    const defaultRegex =
      preferredVoiceRegex ||
      ALGOSHOW_TTS_VOICE_REGEX;
    // 1) 自然語音 + 語言相符 + 線上 voice
    let best = selectableVoices.find(
      v =>
        v.lang &&
        v.lang.toLowerCase().startsWith(lang.toLowerCase()) &&
        defaultRegex.test(v.name || "") &&
        v.localService === false // 線上
    );
    if (best) return best;

    // 2) 自然語音 + 線上，不強制 lang
    best = selectableVoices.find(
      v => defaultRegex.test(v.name || "") && v.localService === false
    );
    if (best) return best;

    // 3) 同語系 zh-* 的任何線上 voice
    best = selectableVoices.find(
      v => v.lang && /^zh/i.test(v.lang) && v.localService === false
    );
    if (best) return best;

    // 4) 同語言 lang 的任何 voice（含本機）
    best = selectableVoices.find(
      v => v.lang && v.lang.toLowerCase().startsWith(lang.toLowerCase())
    );
    if (best) return best;

    // 5) 退而求其次：任一 voice
    return selectableVoices[0] || null;
  }

  /**
   * 朗讀文字
   * @param {string} text
   * @param {Object} options
   *   - lang='zh-TW'
   *   - rate=1, pitch=1, volume=1
   *   - voiceName: 指定 voice 名稱（可用 getVoices() 查看）
   *   - preferredVoiceRegex: 自訂挑選自然聲音的正則
   *   - interrupt=true: 播放前中斷現有語音
   *   - requireUserGesture=true: 若無使用者互動則不主動播（避免自動播放被擋&去警告）
   *   - onstart/onend/onerror
   */
  // -----------------------------------------------------------------------------
  // 朗讀工作與取消機制
  // 每次 speak 建立獨立 utterance；interrupt 會先取消前一輪，錯誤、結束與手動停止都只結算一次。
  // -----------------------------------------------------------------------------
  async function speakText(text, options = {}) {
    if (!hasAPI && !window.ASMVoiceTTS?.isActive?.()) {
      console.warn("[TTS] 此瀏覽器不支援 SpeechSynthesis。");
      return null;
    }

    const {
      rate = 1,
      volume = 1,
      interrupt = true,
      requireUserGesture = true,
      onstart,
      onend,
      onerror
    } = options;

    // 避免「沒有使用者互動就播放」的 deprecated 警告 / 封鎖
    if (requireUserGesture && !userActivated()) {
      console.warn("[TTS] 等待使用者互動後再播放（避免自動播放限制）。");
      return null;
    }

    const source = String(text ?? '');
    if (!source) return null;

    // 個人聲音（OmniVoice）：有設定且可用時優先使用；產生失敗時這一句改用瀏覽器語音。
    const personal = window.ASMVoiceTTS;
    if (options.personal !== false && personal?.isActive?.()) {
      if (interrupt) {
        try { window.speechSynthesis.cancel(); } catch {}
      }
      return personal.speak(source, {
        rate, volume, onstart, onend, onerror,
        onpending: options.onpending,
        fallback: ({ onend: fallbackEnd, onerror: fallbackError }) => speakWithBrowser(source, {
          ...options, interrupt: false, onend: fallbackEnd, onerror: fallbackError
        })
      });
    }
    window.ASMVoiceTTS?.cancelCurrent?.();
    return speakWithBrowser(source, options);
  }

  // 瀏覽器內建語音（SpeechSynthesis）
  async function speakWithBrowser(source, options = {}) {
    if (!hasAPI) return null;
    const {
      lang = "zh-TW",
      rate = 1,
      pitch = 1,
      volume = 1,
      voiceName,
      preferredVoiceRegex,
      interrupt = true,
      onstart,
      onend,
      onerror
    } = options;

    // 確保 voices 取得
    await waitForVoices();

    const availableVoices = cachedVoices.length ? cachedVoices : refreshVoices();
    const utterance = new SpeechSynthesisUtterance(numbersToChineseSpeech(source));
    const namedVoice = voiceName
      ? availableVoices.find(voice => voice.name === voiceName)
      : null;
    const voice = namedVoice || pickBestVoice({
      lang,
      preferredVoiceRegex: preferredVoiceRegex || ALGOSHOW_TTS_VOICE_REGEX
    });
    if (voice) utterance.voice = voice;
    utterance.lang = voice?.lang || lang;
    utterance.rate = rate;
    utterance.pitch = pitch;
    utterance.volume = volume;
    if (typeof onstart === 'function') utterance.onstart = onstart;
    if (typeof onend === 'function') utterance.onend = onend;
    if (typeof onerror === 'function') utterance.onerror = onerror;
    const voiceLabel = utterance.voice?.name || `browser-default (${utterance.lang})`;
    document.documentElement.dataset.asmTtsVoice = voiceLabel;
    document.documentElement.dataset.asmTtsVoices = voiceLabel;
    document.documentElement.dataset.asmTtsLanguages = utterance.lang;

    if (interrupt) {
      try { window.speechSynthesis.cancel(); } catch {}
    }
    window.speechSynthesis.speak(utterance);
    return utterance;
  }

  function stopSpeak() {
    window.ASMVoiceTTS?.cancelCurrent?.();
    if (!hasAPI) return;
    pausedByVisibility = false;
    try { window.speechSynthesis.cancel(); } catch {}
  }

  // 暫停／繼續／取消目前的朗讀，不論是個人聲音的音檔還是瀏覽器語音。
  function pauseSpeak() {
    window.ASMVoiceTTS?.pauseCurrent?.();
    if (hasAPI) { try { window.speechSynthesis.pause(); } catch {} }
  }
  function resumeSpeak() {
    window.ASMVoiceTTS?.resumeCurrent?.();
    if (hasAPI) { try { window.speechSynthesis.resume(); } catch {} }
  }

  function getTTSSupported() {
    return !!hasAPI || !!window.ASMVoiceTTS?.isActive?.();
  }

  function getVoices() {
    return hasAPI ? (cachedVoices.length ? cachedVoices : refreshVoices()) : [];
  }

  // -----------------------------------------------------------------------------
  // 產品預設與使用者啟用狀態
  // 將 deck 設定轉成 SpeechSynthesis 參數；activated 只記錄瀏覽器是否已收到必要的使用者手勢。
  // -----------------------------------------------------------------------------
  function getAlgoShowMakerTTSProfile(settings = {}) {
    const rate = Number(settings.rate);
    const volume = Number(settings.volume);
    const lang = String(settings.lang || 'zh-TW');
    const preferredVoiceRegex = settings.preferredVoiceRegex || ALGOSHOW_TTS_VOICE_REGEX;
    const voice = pickBestVoice({
      lang,
      preferredVoiceRegex
    });
    return {
      voice,
      voiceName: voice?.name,
      lang: voice?.lang || lang,
      rate: Math.min(2, Math.max(0.5, Number.isFinite(rate) ? rate : 1.2)),
      volume: Math.min(1, Math.max(0, Number.isFinite(volume) ? volume : 0.3)),
      pitch: 1,
      preferredVoiceRegex
    };
  }

  // 粗略判斷：是否已有使用者互動（點擊、鍵盤、觸控）
  let _activated = false;
  function markActivated() { _activated = true; }
  function userActivated() { return _activated; }
  if (typeof window !== "undefined") {
    window.addEventListener("pointerdown", markActivated, { once: true, capture: true });
    window.addEventListener("keydown",     markActivated, { once: true, capture: true });
    window.addEventListener("touchstart",  markActivated, { once: true, capture: true });
  }

  // 導出
  window.speakText = speakText;
  window.stopSpeak = stopSpeak;
  window.pauseSpeak = pauseSpeak;
  window.resumeSpeak = resumeSpeak;
  window.getTTSSupported = getTTSSupported;
  window.getVoices = getVoices;
  window.waitForTTSVoices = waitForVoices;
  window.pickBestTTSVoice = pickBestVoice;
  window.getAlgoShowMakerTTSProfile = getAlgoShowMakerTTSProfile;
  window.parseTTSMarkup = parseTTSMarkup;
  window.numbersToChineseSpeech = numbersToChineseSpeech;
})();
