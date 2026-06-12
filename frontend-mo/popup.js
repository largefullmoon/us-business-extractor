/**
 * Popup UI logic.
 *
 * Talks to the content script on the active tab (START / STOP / GET_STATUS)
 * and listens for PROGRESS broadcasts to live-update stats and the log.
 */

const SEARCH_PAGE_PATTERN = /^https:\/\/bsd\.sos\.mo\.gov\//;
const STORAGE_KEY = 'moCollectorState';
const NUM_LENGTH = 9;

const els = {
  badge: document.getElementById('statusBadge'),
  wrongPage: document.getElementById('wrongPage'),
  startNumber: document.getElementById('startNumber'),
  startBtn: document.getElementById('startBtn'),
  stopBtn: document.getElementById('stopBtn'),
  statCurrent: document.getElementById('statCurrent'),
  statFound: document.getElementById('statFound'),
  statSaved: document.getElementById('statSaved'),
  statDupes: document.getElementById('statDupes'),
  statStreak: document.getElementById('statStreak'),
  log: document.getElementById('log'),
};

let activeTabId = null;

const charterNo = (state, n) =>
  (state.prefix || 'LC') + String(n).padStart(NUM_LENGTH, '0');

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
  if (!/^[A-Za-z]{0,4}\s*\d{1,9}$/.test(value)) {
    appendLog('Please enter a charter number like LC014734325.', 'error');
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
    state.currentNumber != null ? charterNo(state, state.currentNumber) : '–';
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
    els.startNumber.value = charterNo(state, state.baseNumber);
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
