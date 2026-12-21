/**
 * 個人聲音（OmniVoice 聲音複製用）的伺服器端儲存。
 *
 * 只有使用者在「我的聲音」頁明確選擇「上傳到伺服器」時才會寫入；預設只存在瀏覽器本機。
 * 每位使用者最多一筆，所有端點都以 JWT 的 user id 篩選，只能讀寫自己的資料。
 * 存的是：參考稿、聲音 token（由瀏覽器內的編碼器產生）以及參考錄音（WAV，供日後換模型時重新編碼）。
 */

const MAX_REF_TEXT = 600;
const MAX_TOKEN_BYTES = 8 * 25 * 32 * 4;          // 8 組 codebook × 每秒 25 個 × 32 秒 × Int32
const MAX_AUDIO_BYTES = 44 + 24000 * 2 * 32;       // 24 kHz 16-bit mono WAV，最長約 32 秒
const ENGINE_PATTERN = /^[a-z0-9.@_-]{1,64}$/i;

function decodeBase64(value, maxBytes) {
  if (typeof value !== 'string' || !value || value.length > Math.ceil(maxBytes / 3) * 4 + 8) return null;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value)) return null;
  const buffer = Buffer.from(value, 'base64');
  return buffer.length && buffer.length <= maxBytes ? buffer : null;
}

function isWav(buffer) {
  return buffer.length > 44 && buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WAVE';
}

// -----------------------------------------------------------------------------
// 驗證上傳內容；任何欄位不合格都整筆拒絕，避免存入半套聲音。
// -----------------------------------------------------------------------------
function cleanVoiceUpload(body = {}) {
  const refText = typeof body.refText === 'string' ? body.refText.trim() : '';
  if (!refText || refText.length > MAX_REF_TEXT) throw new Error('參考稿必填，且不可超過 600 字');
  const numCodebooks = Number(body.numCodebooks);
  if (!Number.isInteger(numCodebooks) || numCodebooks < 1 || numCodebooks > 16) throw new Error('聲音資料格式不正確');
  const tokens = decodeBase64(body.tokens, MAX_TOKEN_BYTES);
  if (!tokens || tokens.length % (4 * numCodebooks) !== 0) throw new Error('聲音資料格式不正確');
  const duration = Number(body.duration);
  if (!Number.isFinite(duration) || duration <= 0 || duration > 32) throw new Error('參考錄音長度需在 32 秒以內');
  const engine = typeof body.engine === 'string' && ENGINE_PATTERN.test(body.engine) ? body.engine : '';
  if (!engine) throw new Error('缺少聲音引擎版本');
  let refAudio = null;
  if (body.refAudio != null) {
    refAudio = decodeBase64(body.refAudio, MAX_AUDIO_BYTES);
    if (!refAudio || !isWav(refAudio)) throw new Error('參考錄音需為 WAV 格式且不超過 32 秒');
  }
  return { refText, numCodebooks, tokens, duration, engine, refAudio };
}

function toClient(doc, includeAudio) {
  return {
    refText: doc.ref_text,
    numCodebooks: doc.num_codebooks,
    tokens: doc.tokens.toString('base64'),
    duration: doc.duration,
    engine: doc.engine,
    hasRefAudio: !!doc.ref_audio?.length,
    ...(includeAudio && doc.ref_audio?.length ? { refAudio: doc.ref_audio.toString('base64') } : {}),
    updatedAt: doc.updated_at
  };
}

module.exports = function mountVoiceProfile(app, { mongoose, authenticateToken }) {
  const VoiceProfileSchema = new mongoose.Schema({
    user_uid: { type: String, required: true, unique: true, index: true },
    ref_text: { type: String, required: true },
    num_codebooks: { type: Number, required: true },
    tokens: { type: Buffer, required: true },
    duration: { type: Number, required: true },
    engine: { type: String, required: true },
    ref_audio: { type: Buffer },
    updated_at: { type: Date, default: Date.now }
  });
  const VoiceProfile = mongoose.models.VoiceProfile || mongoose.model('VoiceProfile', VoiceProfileSchema);

  const noStore = (req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); };

  app.get('/api/user/voice', authenticateToken, noStore, async (req, res) => {
    try {
      const doc = await VoiceProfile.findOne({ user_uid: String(req.user.id) }).lean();
      // 沒有上傳過是正常情況，回 200 與 voice: null，避免每次載入頁面都在主控台留下 404。
      if (!doc) return res.json({ voice: null });
      res.json({ voice: toClient({ ...doc, tokens: Buffer.from(doc.tokens.buffer || doc.tokens), ref_audio: doc.ref_audio ? Buffer.from(doc.ref_audio.buffer || doc.ref_audio) : null }, req.query.audio === '1') });
    } catch (error) {
      console.error('Failed to load voice profile:', error);
      res.status(500).json({ error: '無法讀取聲音資料' });
    }
  });

  app.put('/api/user/voice', authenticateToken, noStore, async (req, res) => {
    let voice;
    try { voice = cleanVoiceUpload(req.body); }
    catch (error) { return res.status(400).json({ error: error.message }); }
    try {
      const update = {
        ref_text: voice.refText,
        num_codebooks: voice.numCodebooks,
        tokens: voice.tokens,
        duration: voice.duration,
        engine: voice.engine,
        updated_at: new Date()
      };
      const ops = voice.refAudio ? { $set: { ...update, ref_audio: voice.refAudio } } : { $set: update, $unset: { ref_audio: 1 } };
      const doc = await VoiceProfile.findOneAndUpdate({ user_uid: String(req.user.id) }, ops, { upsert: true, new: true }).lean();
      res.json({ success: true, updatedAt: doc.updated_at });
    } catch (error) {
      console.error('Failed to save voice profile:', error);
      res.status(500).json({ error: '無法儲存聲音資料' });
    }
  });

  app.delete('/api/user/voice', authenticateToken, noStore, async (req, res) => {
    try {
      await VoiceProfile.deleteOne({ user_uid: String(req.user.id) });
      res.json({ success: true });
    } catch (error) {
      console.error('Failed to delete voice profile:', error);
      res.status(500).json({ error: '無法刪除聲音資料' });
    }
  });

  return { VoiceProfile, cleanVoiceUpload };
};

module.exports.cleanVoiceUpload = cleanVoiceUpload;
