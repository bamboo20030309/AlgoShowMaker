# VocoLoco（OmniVoice WebGPU 引擎）

來源：https://github.com/Magkino/vocoloco_tts ，commit `7fa8601b9864005e473e14b41756d6e963211d97`（2026-10-11）。
程式碼為 Apache-2.0（見 `LICENSE`、`workers/engine/LICENSE`）。

只複製個人聲音 TTS 需要的檔案，目錄結構維持原樣，讓 worker 的相對 import 不變。

## 與原版的差異

- `workers/tts-worker.js`：移除 WebGPU 引擎失敗時退回 ONNX Runtime（會從 CDN 下載約 2.4 GB）的路徑，改成回報 `no-engine` 錯誤，由頁面改用瀏覽器內建語音。
- `workers/tts-worker.js`：新增 `release-encoder` 訊息，設定視窗關閉時釋放聲音編碼器（顯示卡權重與下載的位元組），產生語音的主模型不受影響。

## 模型權重（不在此資料夾）

執行時從 Hugging Face `Gigsu/vocoloco-onnx`（固定 revision `2c301ff95a826f76ec9ff3d93233318f91362bf5`）下載到瀏覽器的 OPFS。

- OmniVoice 主模型（Xiaomi／k2-fsa）：CC BY-NC，僅限非商業使用。
- 音訊編碼器／解碼器（Higgs Audio v2 tokenizer，Boson AI）：Boson Higgs Audio 2 Community License，需遵守 Llama 3 Acceptable Use Policy；年活躍使用者超過 10 萬需另取得授權。
- Qwen2 tokenizer：Apache-2.0。
