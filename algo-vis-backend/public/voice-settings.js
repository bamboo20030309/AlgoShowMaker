// -----------------------------------------------------------------------------
// 我的聲音設定頁
// 錄音或讀取錄音檔 → 轉成 24 kHz 單聲道並整理 → 由瀏覽器內的編碼器轉成聲音 token →
// 依使用者選擇只存本機，或另外上傳到自己的帳號。實際的模型、佇列與儲存都在 voice-tts.js。
// -----------------------------------------------------------------------------
import { prepareReference } from './vendor/vocoloco/audio-postprocess.js?v=3';

const voiceTts = window.ASMVoiceTTS;
const SR = 24000;
const MAX_REF_S = 30;
const RECOMMENDED_MAX_S = 15;
const REF_PRESETS = {
  mix: '大家好，今天用 Python 跟 C plus plus 實作 binary search。先把陣列 sort 好，再比較中間的 value，時間複雜度是 O log n。',
  en: '這個 function 會回傳一個 pointer，指向 linked list 的 head node，再用 for loop 走訪每個 element。',
  zh: '四是四，十是十，日出時熱氣蒸騰。春風吹過窗前，女孩的綠色雨傘被吹走了。'
};

const $ = id => document.getElementById(id);
const state = { refPcm: null, refWav: null, busy: false, recorder: null };

function setText(id, text, tone = '') {
  const element = $(id);
  element.textContent = text;
  element.dataset.tone = tone;
}
const mb = bytes => `${(bytes / 1e6).toFixed(bytes > 1e8 ? 0 : 1)} MB`;
const signedIn = () => { try { return !!localStorage.getItem('algo_jwt_token'); } catch { return false; } };

// ─── 參考稿 ──────────────────────────────────────────────────────────────────
$('refPreset').addEventListener('change', () => {
  const preset = REF_PRESETS[$('refPreset').value];
  if (preset) $('refText').value = preset;
  syncButtons();
});
$('refText').addEventListener('input', () => {
  $('refPreset').value = Object.keys(REF_PRESETS).find(key => REF_PRESETS[key] === $('refText').value) || 'custom';
  syncButtons();
});
$('refText').value = REF_PRESETS.mix;

// ─── 錄音與讀檔 ──────────────────────────────────────────────────────────────
$('recordBtn').addEventListener('click', async () => {
  if (state.recorder?.state === 'recording') { state.recorder.stop(); return; }
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: false, noiseSuppression: true, autoGainControl: false } });
  } catch (error) {
    setText('recordStatus', `無法使用麥克風：${error.message}`, 'warn');
    return;
  }
  const chunks = [];
  const recorder = new MediaRecorder(stream);
  state.recorder = recorder;
  recorder.ondataavailable = event => { if (event.data.size) chunks.push(event.data); };
  recorder.onstop = async () => {
    stream.getTracks().forEach(track => track.stop());
    clearInterval(timer);
    $('recordBtn').textContent = '● 重新錄音';
    await useAudioBlob(new Blob(chunks, { type: recorder.mimeType }));
  };
  const startedAt = performance.now();
  const timer = setInterval(() => {
    const seconds = (performance.now() - startedAt) / 1000;
    setText('recordStatus', `錄音中 ${seconds.toFixed(1)} 秒…（建議 8–15 秒）`, seconds > RECOMMENDED_MAX_S ? 'warn' : '');
    if (seconds >= MAX_REF_S && recorder.state === 'recording') recorder.stop();
  }, 200);
  recorder.start();
  $('recordBtn').textContent = '■ 停止錄音';
});

$('fileInput').addEventListener('change', async event => {
  const file = event.target.files?.[0];
  event.target.value = '';
  if (file) await useAudioBlob(file);
});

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

async function useAudioBlob(blob) {
  try {
    let pcm = prepareReference(await decodeTo24kMono(await blob.arrayBuffer()), SR);
    let note = '';
    if (pcm.length > MAX_REF_S * SR) {
      pcm = pcm.slice(0, Math.floor(MAX_REF_S * SR / 960) * 960);
      note = `，只保留前 ${MAX_REF_S} 秒（逐字稿也要改成只到這裡）`;
    }
    const seconds = pcm.length / SR;
    state.refPcm = pcm;
    state.refWav = voiceTts.wavBlob(pcm, SR);
    const player = $('refPlayer');
    if (player.src) URL.revokeObjectURL(player.src);
    player.src = URL.createObjectURL(state.refWav);
    player.hidden = false;
    const tone = seconds < 3 || seconds > RECOMMENDED_MAX_S ? 'warn' : 'ok';
    const advice = seconds < 3 ? '（太短，至少要 3 秒，建議 8 秒以上）'
      : seconds > RECOMMENDED_MAX_S ? '（超過 15 秒：可以用，但每句產生會比較慢）' : '';
    setText('recordStatus', `參考音 ${seconds.toFixed(1)} 秒${advice}${note}`, tone);
  } catch (error) {
    state.refPcm = null;
    setText('recordStatus', `無法讀取音訊：${error.message}`, 'warn');
  }
  syncButtons();
}

// ─── 建立聲音 ────────────────────────────────────────────────────────────────
$('consent').addEventListener('change', syncButtons);

$('createBtn').addEventListener('click', async () => {
  const refText = $('refText').value.trim();
  const storage = document.querySelector('input[name="storage"]:checked')?.value || 'local';
  if (storage === 'server' && !confirm('確定要把你的參考錄音與聲音資料上傳到 AlgoShowMaker 伺服器嗎？\n\n上傳後換電腦登入就能直接使用；但若伺服器或你的帳號外洩，別人可能取得你的聲音。之後可以隨時刪除。')) return;
  state.busy = true;
  syncButtons();
  setText('createStatus', '準備語音模型…（第一次需要下載，可能要幾分鐘）');
  const startedAt = performance.now();
  try {
    const encoded = await voiceTts.encodeReference(state.refPcm);
    setText('createStatus', storage === 'server' ? '上傳到你的帳號…' : '儲存在這個瀏覽器…');
    await voiceTts.saveVoice({
      refText, tokens: encoded.tokens, numCodebooks: encoded.numCodebooks, duration: encoded.duration,
      storage, refAudioWav: storage === 'server' ? state.refWav : null
    });
    setText('createStatus', `完成（${((performance.now() - startedAt) / 1000).toFixed(0)} 秒）。可以在上方「試聽」。`, 'ok');
  } catch (error) {
    setText('createStatus', `建立失敗：${error.message}`, 'warn');
  } finally {
    state.busy = false;
    await renderVoice();
    syncButtons();
    renderStorage();
  }
});

// ─── 目前的聲音 ──────────────────────────────────────────────────────────────
async function renderVoice() {
  const voice = voiceTts.getVoice();
  $('voiceEnabled').checked = !!voice && voice.enabled !== false;
  $('voiceEnabled').disabled = !voice;
  $('deleteVoiceBtn').disabled = !voice;
  $('setupTitle').textContent = voice ? '重新建立我的聲音' : '建立我的聲音';
  if (!voice) {
    setText('currentVoice', '尚未設定，目前使用瀏覽器內建語音。');
    return;
  }
  const where = voice.storage === 'server' ? '已上傳到你的帳號（這台電腦也有一份快取）' : '只存在這個瀏覽器';
  const date = new Date(voice.updatedAt).toLocaleString('zh-TW');
  const active = voiceTts.isActive() ? '使用中' : (voice.enabled === false ? '已停用，使用瀏覽器語音' : '這台電腦無法使用，暫用瀏覽器語音');
  setText('currentVoice', `${active}｜參考音 ${Number(voice.duration).toFixed(1)} 秒｜${where}｜建立於 ${date}\n參考稿：${voice.refText}`);
}

$('voiceEnabled').addEventListener('change', async () => {
  await voiceTts.setEnabled($('voiceEnabled').checked);
  renderVoice();
  syncButtons();
});

$('deleteVoiceBtn').addEventListener('click', async () => {
  const voice = voiceTts.getVoice();
  const message = voice?.storage === 'server'
    ? '刪除後，這個瀏覽器與伺服器上的聲音都會刪除，TTS 改回瀏覽器語音。確定嗎？'
    : '刪除後 TTS 改回瀏覽器語音。確定嗎？';
  if (!confirm(message)) return;
  try {
    await voiceTts.deleteVoice({ server: voice?.storage === 'server' });
    await voiceTts.clearClips().catch(() => {});
    setText('createStatus', '已刪除。', 'ok');
  } catch (error) {
    setText('createStatus', `刪除失敗：${error.message}`, 'warn');
  }
  renderVoice();
  syncButtons();
  renderStorage();
});

let testAudio = null;
$('testBtn').addEventListener('click', async () => {
  const text = $('testText').value.trim();
  if (!text) return;
  state.busy = true;
  syncButtons();
  const startedAt = performance.now();
  try {
    const { blob, cached } = await voiceTts.getClip(text);
    testAudio?.pause();
    testAudio = new Audio(URL.createObjectURL(blob));
    testAudio.play().catch(() => {});
    setText('engineStatus', cached ? '已播放（使用之前產生的語音）' : `產生完成，花了 ${((performance.now() - startedAt) / 1000).toFixed(1)} 秒`, 'ok');
  } catch (error) {
    setText('engineStatus', `試聽失敗：${error.message}`, 'warn');
  } finally {
    state.busy = false;
    syncButtons();
    renderStorage();
  }
});

// ─── 儲存空間 ────────────────────────────────────────────────────────────────
async function renderStorage() {
  const [clips, models] = await Promise.all([voiceTts.clipUsage(), voiceTts.modelUsage()]);
  let quota = '';
  try {
    const estimate = await navigator.storage.estimate();
    quota = `；這個網站可用空間約 ${mb(Math.max(0, estimate.quota - estimate.usage))}`;
  } catch { /* 不支援 */ }
  setText('storageStatus', `模型檔 ${mb(models)}；已產生的語音 ${clips.count} 句、${mb(clips.bytes)}${quota}`);
}

$('clearClipsBtn').addEventListener('click', async () => {
  await voiceTts.clearClips();
  renderStorage();
});

$('clearModelsBtn').addEventListener('click', async () => {
  if (!confirm('刪除模型檔後，下次產生語音要重新下載約 1.8 GB。確定嗎？')) return;
  await voiceTts.clearModels();
  renderStorage();
});

// ─── 狀態 ────────────────────────────────────────────────────────────────────
function syncButtons() {
  const supported = voiceTts.isSupported();
  const hasText = $('refText').value.trim().length > 0;
  const longEnough = state.refPcm && state.refPcm.length >= 3 * SR;
  $('createBtn').disabled = state.busy || !supported || !longEnough || !hasText || !$('consent').checked;
  $('testBtn').disabled = state.busy || !voiceTts.isActive();
  $('recordBtn').disabled = state.busy;
}

voiceTts.onStatus(status => {
  if (status.state === 'idle' && !status.detail) return;
  setText('engineStatus', status.detail, status.state === 'error' ? 'warn' : '');
  if (state.busy && (status.state === 'downloading' || status.state === 'encoding' || status.state === 'loading')) {
    setText('createStatus', status.detail);
  }
});

(async () => {
  if (!signedIn()) {
    $('signedOutNotice').hidden = false;
    return;
  }
  $('voiceApp').hidden = false;
  await voiceTts.ready;
  const supported = voiceTts.isSupported();
  setText('supportStatus', supported
    ? '✓ 支援 WebGPU 與 16 位元浮點運算，可以在這台電腦產生你的聲音。'
    : '✗ 這個瀏覽器無法執行語音模型（需要 Chrome 或 Edge 121 以上、支援 WebGPU 的顯示卡）。在這台電腦上 TTS 會使用瀏覽器內建語音。', supported ? 'ok' : 'warn');
  await renderVoice();
  syncButtons();
  renderStorage();
})();
