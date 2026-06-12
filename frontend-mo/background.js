/**
 * Background service worker.
 *
 * Relays "save" requests from the content script to the backend.
 * Doing the fetch here (instead of in the content script) avoids the
 * page's CORS/CSP restrictions entirely, since the extension has
 * host_permissions for the backend host.
 */

const BACKEND_URL = 'http://148.230.90.86:4123';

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
});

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
