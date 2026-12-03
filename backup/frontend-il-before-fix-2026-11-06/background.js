/**
 * Background service worker.
 *
 * Relays "save" requests from the content script to the local backend.
 * Doing the fetch here (instead of in the content script) avoids the
 * page's CORS/CSP restrictions entirely, since the extension has
 * host_permissions for the backend host.
 */

const BACKEND_URL = 'http://148.230.90.86:4123';
const CATEGORY = 'il'; // category this extension's records are saved under
const SEARCH_URL = 'https://apps.ilsos.gov/businessentitysearch/';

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
  // DOM mode: start the NEXT item in a FRESH tab and close the current one.
  // (Content scripts can't create/close tabs — only the background can.)
  if (message && message.type === 'NEXT_SEARCH_TAB') {
    const oldTabId = sender.tab && sender.tab.id;
    const url = message.url || SEARCH_URL;
    chrome.tabs.create({ url, active: true }, (tab) => {
      auto.tabId = (tab && tab.id) ?? auto.tabId;
      auto.running = true;
      sendResponse({ ok: true, tabId: tab && tab.id });
      // Close the previous tab once the fresh one exists. A short delay lets
      // this response land and the new tab begin loading first.
      if (oldTabId != null) {
        setTimeout(() => chrome.tabs.remove(oldTabId).catch(() => {}), 400);
      }
    });
    return true; // async sendResponse
  }

  // ---------- DOM-mode navigation watchdog (see below) ----------
  if (message && message.type === 'AUTOMATION_ALIVE') {
    auto.running = true;
    if (sender.tab && sender.tab.id != null) auto.tabId = sender.tab.id;
    // A content script is running → this tab loaded fine. Cancel any queued
    // recovery reload, but keep the backoff (only real item-progress resets it).
    clearRetry();
    return; // no response needed
  }
  if (message && message.type === 'AUTOMATION_PROGRESS') {
    // A search actually completed (hit or clean miss) → the throttle is gone.
    auto.backoff = 0;
    clearRetry();
    return;
  }
  if (message && message.type === 'AUTOMATION_STOP') {
    auto.running = false;
    auto.backoff = 0;
    clearRetry();
    return;
  }
});

// ============================================================================
// DOM-mode navigation watchdog
//
// A full-page search/detail navigation can fail (ERR_HTTP2_PROTOCOL_ERROR and
// friends) when Akamai rate-limits the connection. On such a failure Chrome
// shows its own error page, where content scripts DON'T run — so the in-page
// state machine would stall until manually retried. This watchdog lives in the
// background (which keeps running), detects the failed navigation, and retries
// the SAME item after an exponential backoff, so the run self-heals.
// ============================================================================

const auto = { tabId: null, running: false, backoff: 0, retryTimer: null };
const BACKOFF_MIN_MS = 20000; // first retry wait
const BACKOFF_MAX_MS = 300000; // cap at 5 min
// Transient network/HTTP failures worth retrying (NOT ERR_ABORTED, which is a
// normal side effect of starting a new navigation).
const RETRYABLE = /ERR_HTTP2_PROTOCOL_ERROR|ERR_QUIC_PROTOCOL_ERROR|ERR_CONNECTION|ERR_TIMED_OUT|ERR_NETWORK_CHANGED|ERR_EMPTY_RESPONSE|ERR_SSL|ERR_ADDRESS_UNREACHABLE|ERR_TUNNEL_CONNECTION_FAILED|ERR_HTTP_RESPONSE_CODE_FAILURE/i;
const SITE_FILTER = { url: [{ urlPrefix: 'https://apps.ilsos.gov/businessentitysearch' }] };

function clearRetry() {
  if (auto.retryTimer) {
    clearTimeout(auto.retryTimer);
    auto.retryTimer = null;
  }
}

async function bgLog(line) {
  try {
    const store = await chrome.storage.local.get('ilCollectorState');
    const st = store.ilCollectorState || {};
    st.lastMessage = line;
    await chrome.storage.local.set({ ilCollectorState: st });
    chrome.runtime.sendMessage({ type: 'PROGRESS', state: st, logLine: line }).catch(() => {});
  } catch {
    /* ignore */
  }
}

function scheduleRecovery(reason) {
  if (!auto.running || auto.tabId == null || auto.retryTimer) return;
  auto.backoff = auto.backoff ? Math.min(auto.backoff * 2, BACKOFF_MAX_MS) : BACKOFF_MIN_MS;
  const wait = auto.backoff + Math.floor(Math.random() * 5000); // jitter
  bgLog(
    `Navigation failed (${reason}) — the site is rate-limiting. Auto-retrying the same item in ` +
      `${Math.round(wait / 1000)}s…`
  );
  auto.retryTimer = setTimeout(() => {
    auto.retryTimer = null;
    if (!auto.running || auto.tabId == null) return;
    bgLog('Retrying now…');
    chrome.tabs.update(auto.tabId, { url: SEARCH_URL }).catch(() => {
      chrome.tabs.create({ url: SEARCH_URL, active: true }, (t) => {
        if (t && t.id != null) auto.tabId = t.id;
      });
    });
  }, wait);
}

if (chrome.webNavigation) {
  chrome.webNavigation.onErrorOccurred.addListener((d) => {
    if (d.frameId !== 0) return; // main frame only
    if (auto.tabId != null && d.tabId !== auto.tabId) return; // our tab only
    if (!RETRYABLE.test(d.error || '')) return; // ignore ERR_ABORTED etc.
    scheduleRecovery(d.error);
  }, SITE_FILTER);
}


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
