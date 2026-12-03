/**
 * Background service worker.
 *
 * Relays "save" requests from the content script to the local backend.
 * Doing the fetch here (instead of in the content script) avoids the
 * page's CORS/CSP restrictions entirely, since the extension has
 * host_permissions for the backend host.
 */

const BACKEND_URL = 'http://148.230.90.86:4123';
const CATEGORY = 'mt'; // category this extension's records are saved under

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message && message.type === 'SAVE_BUSINESS') {
    saveBusiness(message.payload)
      .then(sendResponse)
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true; // keep the message channel open for the async response
  }
  if (message && message.type === 'CHECK_EXISTS') {
    fetch(
      `${BACKEND_URL}/api/exists?category=${CATEGORY}&fileNumber=${encodeURIComponent(message.fileNumber)}`
    )
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`Backend responded ${r.status}`))))
      .then((d) => sendResponse({ ok: true, exists: !!d.exists, archived: !!d.archived }))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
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
// the highest number already saved. The page is hard-reloaded first so the run starts on a fresh document.
importScripts('autostart.js');
Autostart.init({
  backendUrl: BACKEND_URL,
  category: CATEGORY,
  urlMatch: 'https://biz.sosmt.gov/',
  hardRefresh: true,
});
