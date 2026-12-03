/**
 * Popup UI logic.
 *
 * Talks to the content script on the active tab (START / STOP / GET_STATUS)
 * and listens for PROGRESS broadcasts to live-update stats and the log.
 * Note: on this site every search is a full page navigation, so the popup
 * (which closes when the page navigates away under it) is best reopened to
 * check progress — state always reflects the persisted run.
 */

const SEARCH_PAGE_PATTERN = /^https:\/\/arc-sos\.state\.al\.us\//;
const STORAGE_KEY = 'alCollectorState';
const ID_LENGTH = 9;

const els = {
  badge: document.getElementById('statusBadge'),
  wrongPage: document.getElementById('wrongPage'),
  startNumber: document.getElementById('startNumber'),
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

const pad = (n) => String(n).padStart(ID_LENGTH, '0');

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
  if (!/^\d{1,9}$/.test(value)) {
    appendLog('Please enter an entity ID like 001257725.', 'error');
    return;
  }
  els.log.textContent = '';
  try {
    const resp = await chrome.tabs.sendMessage(activeTabId, {
      type: 'START',
      baseNumber: value,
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
    /* tab navigating; also clear the persisted run so it doesn't resume */
    const stored = await chrome.storage.local.get(STORAGE_KEY);
    const st = stored[STORAGE_KEY];
    if (st) {
      st.running = false;
      st.pendingQuery = null;
      st.finishedReason = 'Stopped by user';
      await chrome.storage.local.set({ [STORAGE_KEY]: st });
      renderState(st);
    }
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
    state.currentNumber != null ? pad(state.currentNumber) : '–';
  els.statFound.textContent = state.found ?? 0;
  els.statSaved.textContent = state.saved ?? 0;
  els.statDupes.textContent = state.duplicates ?? 0;
  els.statStreak.textContent = `${state.missStreak ?? 0}/30`;

  if (state.running) {
    setBadge('Running', 'running');
    els.startBtn.disabled = true;
    els.stopBtn.disabled = false;
  } else {
    const finished = state.finishedReason;
    setBadge(finished ? 'Done' : 'Idle', finished ? 'done' : 'idle');
    els.startBtn.disabled = false;
    els.stopBtn.disabled = true;
  }

  if (state.baseNumber != null && !els.startNumber.value) {
    els.startNumber.value = pad(state.baseNumber);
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
