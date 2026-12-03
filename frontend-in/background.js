/**
 * Background service worker.
 *
 * Relays "save" requests from the content script to the backend.
 * Doing the fetch here (instead of in the content script) avoids the
 * page's CORS/CSP restrictions entirely, since the extension has
 * host_permissions for the backend host.
 */

const BACKEND_URL = 'http://148.230.90.86:4123';
const CATEGORY = 'in'; // category this extension's records are saved under

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  // Which tab is this page in? The main (search) tab records its own id so the
  // detail tab can tell itself apart and never drive the run.
  if (message && message.type === 'WHOAMI') {
    sendResponse({ ok: true, tabId: sender.tab ? sender.tab.id : null });
    return;
  }
  // Hard refresh (cache bypassed) of the sender's tab: used after the
  // "Verification failed" pause. A page can't bypass the cache on its own.
  if (message && message.type === 'HARD_RELOAD') {
    if (sender.tab && sender.tab.id != null) {
      chrome.tabs.reload(sender.tab.id, { bypassCache: true }).catch(() => {});
    }
    sendResponse({ ok: true });
    return;
  }
  // (Unused by IN: kept for parity with the other page-driven collectors.)
  if (message && message.type === 'CLOSE_TAB') {
    if (sender.tab && sender.tab.id != null) chrome.tabs.remove(sender.tab.id).catch(() => {});
    sendResponse({ ok: true });
    return;
  }
  if (message && message.type === 'SAVE_BUSINESS') {
    saveBusiness(message.payload)
      .then(sendResponse)
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true; // keep the message channel open for the async response
  }
  if (message && message.type === 'EXPORT_CSV') {
    exportCsv()
      .then(sendResponse)
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }
});

async function saveBusiness(payload) {
  const res = await fetch(`${BACKEND_URL}/api/businesses`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!res.ok && res.status !== 200 && res.status !== 201) {
    const text = await res.text().catch(() => '');
    throw new Error(`Backend responded ${res.status}: ${text}`);
  }
  const data = await res.json();
  return { ok: true, saved: data.saved, duplicate: data.duplicate };
}

/**
 * Fetches every record saved under this extension's category from the
 * backend as ready-made CSV (built server-side by GET /api/businesses/export
 * so all state extensions share one format). The popup turns the returned
 * text into a .csv file download.
 */
async function exportCsv() {
  const res = await fetch(`${BACKEND_URL}/api/businesses/export?category=${CATEGORY}`);
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Backend responded ${res.status}: ${text}`);
  }
  const csv = await res.text();
  const count = Number(res.headers.get('X-Record-Count'));
  const stamp = new Date().toISOString().slice(0, 10);
  return {
    ok: true,
    csv,
    count: Number.isFinite(count) ? count : null,
    filename: `${CATEGORY}-businesses-${stamp}.csv`,
  };
}

// ---- Automatic weekday start (00:10-01:00 US Eastern, retrying each slot) ----
// The collector is started from the backend's resume point so it continues from
// the highest Business ID already saved. The page is hard-reloaded first so
// the run starts on a fresh document.
importScripts('autostart.js');
Autostart.init({
  backendUrl: BACKEND_URL,
  category: CATEGORY,
  urlMatch: 'https://inbiz.in.gov/',
  hardRefresh: true,
});
