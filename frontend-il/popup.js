/**
 * Popup UI logic.
 *
 * Talks to the content script on the active tab (START / STOP / GET_STATUS)
 * and listens for PROGRESS broadcasts to live-update stats and the log.
 */

const SEARCH_PAGE_PATTERN = /^https:\/\/apps\.ilsos\.gov\/businessentitysearch/;
const STORAGE_KEY = 'ilCollectorState';

const els = {
  badge: document.getElementById('statusBadge'),
  wrongPage: document.getElementById('wrongPage'),
  startNumber: document.getElementById('startNumber'),
  method: document.getElementById('method'),
  startBtn: document.getElementById('startBtn'),
  stopBtn: document.getElementById('stopBtn'),
  exportBtn: document.getElementById('exportBtn'),
  statCurrent: document.getElementById('statCurrent'),
  statFound: document.getElementById('statFound'),
  statSaved: document.getElementById('statSaved'),
  statDupes: document.getElementById('statDupes'),
  statStreak: document.getElementById('statStreak'),
  log: document.getElementById('log'),
};

let activeTabId = null;

init();

async function init() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || !SEARCH_PAGE_PATTERN.test(tab.url || '')) {
    els.wrongPage.classList.remove('hidden');
    els.startBtn.disabled = true;
    els.stopBtn.disabled = true;
    return;
  }
  activeTabId = tab.id;

  // Restore last known state (covers the case where the popup was closed
  // while a run is in progress).
  try {
    const resp = await chrome.tabs.sendMessage(activeTabId, { type: 'GET_STATUS' });
    if (resp && resp.state) renderState(resp.state);
  } catch {
    // Content script not ready (e.g. page just loaded) — fall back to storage.
    const stored = await chrome.storage.local.get(STORAGE_KEY);
    if (stored[STORAGE_KEY]) renderState(stored[STORAGE_KEY]);
  }
}

els.startBtn.addEventListener('click', async () => {
  const value = els.startNumber.value.trim();
  const method = els.method ? els.method.value : 'dom';
  if (!/^\d{4,15}$/.test(value)) {
    appendLog(
      method === 'api'
        ? 'Please enter a transId like 696845487.'
        : 'Please enter a File Number like 18192552.',
      'error'
    );
    return;
  }
  els.log.textContent = '';
  try {
    const resp = await chrome.tabs.sendMessage(activeTabId, {
      type: 'START',
      baseNumber: value,
      method,
    });
    if (resp && resp.state) renderState(resp.state);
  } catch (err) {
    appendLog('Could not reach the page. Reload the tab and try again.', 'error');
  }
});

els.stopBtn.addEventListener('click', async () => {
  try {
    const resp = await chrome.tabs.sendMessage(activeTabId, { type: 'STOP' });
    if (resp && resp.state) renderState(resp.state);
  } catch {
    /* tab gone; nothing to stop */
  }
});

chrome.runtime.onMessage.addListener((message) => {
  if (message && message.type === 'PROGRESS') {
    renderState(message.state);
    if (message.logLine) {
      const cls = /error|unreachable/i.test(message.logLine)
        ? 'error'
        : /saved|Hit/i.test(message.logLine)
          ? 'hit'
          : 'miss';
      appendLog(message.logLine, cls);
    }
  }
});

function renderState(state) {
  els.statCurrent.textContent =
    state.currentNumber != null
      ? String(state.currentNumber).padStart(state.numLength || 0, '0')
      : '–';
  els.statFound.textContent = state.found ?? 0;
  els.statSaved.textContent = state.saved ?? 0;
  els.statDupes.textContent = state.duplicates ?? 0;
  els.statStreak.textContent = `${state.missStreak ?? 0}`;

  if (els.method && state.method) els.method.value = state.method;

  if (state.running) {
    setBadge('Running', 'running');
    els.startBtn.disabled = true;
    els.stopBtn.disabled = false;
    if (els.method) els.method.disabled = true;
  } else {
    const finished = state.finishedReason;
    setBadge(finished ? 'Done' : 'Idle', finished ? 'done' : 'idle');
    els.startBtn.disabled = false;
    els.stopBtn.disabled = true;
    if (els.method) els.method.disabled = false;
  }

  if (state.baseNumber != null && !els.startNumber.value) {
    // API mode iterates the transId verbatim; DOM mode zero-pads the File No.
    els.startNumber.value =
      state.method === 'api'
        ? String(state.baseNumber)
        : String(state.baseNumber).padStart(state.numLength || 0, '0');
  }
}

function setBadge(text, cls) {
  els.badge.textContent = text;
  els.badge.className = `badge ${cls}`;
}

function appendLog(line, cls) {
  const div = document.createElement('div');
  div.textContent = `[${new Date().toLocaleTimeString()}] ${line}`;
  if (cls) div.className = cls;
  els.log.appendChild(div);
  els.log.scrollTop = els.log.scrollHeight;
}

// ---------- CSV export ----------

els.exportBtn.addEventListener('click', async () => {
  els.exportBtn.disabled = true;
  try {
    const resp = await chrome.runtime.sendMessage({ type: 'EXPORT_CSV' });
    if (!resp || !resp.ok) {
      throw new Error((resp && resp.error) || 'No response from background');
    }
    if (resp.count === 0) {
      appendLog('Nothing to export yet — no saved records.', 'miss');
      return;
    }
    downloadCsv(resp.csv, resp.filename);
    appendLog(
      `Exported ${resp.count != null ? resp.count : 'all'} records to ${resp.filename}`,
      'hit'
    );
  } catch (err) {
    appendLog(`Export failed: ${err.message}`, 'error');
  } finally {
    els.exportBtn.disabled = false;
  }
});

/** Hands the CSV text to the browser as a regular .csv file download. */
function downloadCsv(csv, filename) {
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}
