// -----------------------------------------------------------------------------
// 共用頂部列的首次繪製
// 在 <head> 同步載入（<head> 腳本未完成前瀏覽器不會繪製），提供 ASMSiteHeader.apply()；
// 頁面在 .site-header 結束標籤後以一行內嵌 <script>ASMSiteHeader.apply()</script> 呼叫，
// 不需網路請求，因此第一次繪製時就已依本機登入狀態顯示「登入」或「名稱＋登出」。
// 之前此檔放在頂部列之後：每次換頁都要向伺服器確認（max-age=0），等待期間瀏覽器
// 先畫出沒有帳號區的頂部列，造成「閃一下」。
// 之後由各頁的 home.js／top-account.js 向伺服器確認並接手。
// -----------------------------------------------------------------------------
(() => {
  function apply() {
    let token = '', username = '';
    try {
      token = localStorage.getItem('algo_jwt_token') || '';
      username = localStorage.getItem('algo_username') || '';
    } catch {}
    const signedIn = Boolean(token);
    const show = (id, visible) => { const element = document.getElementById(id); if (element) element.hidden = !visible; };
    const name = id => { const element = document.getElementById(id); if (element) { element.textContent = username || '帳號'; element.title = username; } };

    // 首頁：登入按鈕與「名稱＋登出」群組。
    show('headerLoginBtn', !signedIn);
    show('accountArea', signedIn);
    if (signedIn) name('accountName');

    // 程式碼頁：登入連結帶回目前頁面；名稱與登出各自顯示。
    const loginLink = document.getElementById('topLoginLink');
    if (loginLink) loginLink.href = `/?next=${encodeURIComponent(location.pathname + location.search)}`;
    show('topLoginLink', !signedIn);
    show('topAccountName', signedIn);
    show('topLogoutBtn', signedIn);
    show('topVoiceLink', signedIn);
    if (signedIn) name('topAccountName');
  }

  window.ASMSiteHeader = { apply };

  // 換頁過場只在首頁與程式碼頁之間使用。前往其他頁（例如投影片編輯頁）時對方沒有啟用，
  // 瀏覽器會中止過場並以 rejected promise 回報；在這裡直接略過並吞掉，避免主控台錯誤。
  window.addEventListener('pageswap', event => {
    const transition = event.viewTransition;
    if (!transition) return;
    for (const promise of [transition.ready, transition.finished, transition.updateCallbackDone]) promise?.catch?.(() => {});
    const destination = event.activation?.entry?.url;
    if (!destination) return;
    const path = new URL(destination).pathname;
    if (path !== '/' && path !== '/index.html' && path !== '/algorithm.html') transition.skipTransition();
  });
})();
