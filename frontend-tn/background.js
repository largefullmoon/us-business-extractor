/**
 * Background service worker.
 *
 * Relays "save" requests from the content script to the local backend.
 * Doing the fetch here (instead of in the content script) avoids the
 * page's CORS/CSP restrictions entirely, since the extension has
 * host_permissions for the backend host.
 */

const BACKEND_URL = 'http://148.230.90.86:4123';
const CATEGORY = 'tn'; // category this extension's records are saved under

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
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
// the highest number already saved. TN is NOT refreshed: its widgetConfig/CSRF tokens are minted per rendered page.
importScripts('autostart.js');
Autostart.init({
  backendUrl: BACKEND_URL,
  category: CATEGORY,
  urlMatch: 'https://tncab.tnsos.gov/',
  // NEVER reload: the detail endpoint needs a widgetConfig token (and a CSRF
  // token) minted per rendered page. A reload re-mints them, so the run would
  // start against tokens the content script has not re-read yet.
  hardRefresh: false,
  // Carry forward whatever tokens the last run used; '' makes the content
  // script auto-detect them from the live page, which is the normal path.
  buildStartMessage: async (base) => {
    let widgetConfig = '';
    let csrfToken = '';
    try {
      const got = await chrome.storage.local.get('tnCollectorState');
      const prev = got && got.tnCollectorState;
      if (prev) {
        widgetConfig = prev.widgetConfig || '';
        csrfToken = prev.csrfToken || '';
      }
    } catch {
      /* fall back to auto-detect */
    }
    return { ...base, widgetConfig, csrfToken };
  },
});
