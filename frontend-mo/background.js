/**
 * Background service worker.
 *
 * Relays "save" requests from the content script to the backend.
 * Doing the fetch here (instead of in the content script) avoids the
 * page's CORS/CSP restrictions entirely, since the extension has
 * host_permissions for the backend host.
 */

const BACKEND_URL = 'http://148.230.90.86:4123';
const CATEGORY = 'mo'; // category this extension's records are saved under

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message) return;
  if (message.type === 'SAVE_BUSINESS') {
    saveBusiness(message.payload)
      .then(sendResponse)
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true; // keep the message channel open for the async response
  }
  if (message.type === 'SUBMIT_SEARCH') {
    submitSearch(sender.tab && sender.tab.id, message)
      .then(sendResponse)
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }
  if (message.type === 'EXPORT_CSV') {
    exportCsv()
      .then(sendResponse)
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }
});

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

/**
 * Types the charter number and clicks the search button IN THE PAGE'S MAIN
 * WORLD via chrome.scripting. The content script cannot do this reliably:
 * the search button is an <a href="javascript:WebForm_DoPostBackWithOptions(...)">
 * link (javascript: URLs and injected inline scripts from an isolated world
 * can be blocked), and the Telerik RadTextBox keeps an in-memory value that
 * overwrites the visible input on postback unless it is set through the
 * control's own client API ($find). Running in the MAIN world makes the
 * value sync and the click identical to a manual search, with zero delay
 * between typing and submitting.
 */
async function submitSearch(tabId, { inputId, value, buttonId }) {
  if (tabId == null) throw new Error('SUBMIT_SEARCH: no tab id');
  const [injection] = await chrome.scripting.executeScript({
    target: { tabId },
    world: 'MAIN',
    func: (inputId, value, buttonId) => {
      try {
        const input = document.getElementById(inputId);
        if (!input) return { ok: false, error: 'Business ID input not found' };
        input.value = value;
        try {
          const c = window.$find && window.$find(inputId);
          if (c && c.set_value) c.set_value(value);
        } catch (e) {
          /* not a Telerik control — the plain value is enough */
        }
        const clientState = document.getElementById(inputId + '_ClientState');
        if (clientState) {
          clientState.value = JSON.stringify({
            enabled: true,
            emptyMessage: '',
            validationText: value,
            valueAsString: value,
            lastSetTextBoxValue: value,
          });
        }
        const button =
          (buttonId && document.getElementById(buttonId)) ||
          document.querySelector('a[id$="stdbtnSearch_LinkStandardButton"]');
        if (!button) return { ok: false, error: 'search button not found' };
        button.click(); // runs the javascript:WebForm_DoPostBackWithOptions href
        return { ok: true };
      } catch (e) {
        return { ok: false, error: String((e && e.message) || e) };
      }
    },
    args: [inputId, value, buttonId || ''],
  });
  return (injection && injection.result) || { ok: false, error: 'no injection result' };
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

// ---- Automatic weekday start (00:10-01:00 US Eastern, retrying each slot) ----
// The collector is started from the backend's resume point so it continues from
// the highest number already saved. The page is hard-reloaded first so the run starts on a fresh document.
importScripts('autostart.js');
Autostart.init({
  backendUrl: BACKEND_URL,
  category: CATEGORY,
  urlMatch: 'https://bsd.sos.mo.gov/',
  hardRefresh: true,
});
