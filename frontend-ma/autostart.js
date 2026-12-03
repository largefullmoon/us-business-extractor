/**
 * Shared auto-start scheduler for every collector extension.
 *
 * Runs the collector automatically on weekdays at six US-Eastern times:
 * 00:10, 00:20, 00:30, 00:40, 00:50 and 01:00. The FIRST slot that succeeds
 * wins the day; the later slots are retries and do nothing once a start has
 * landed. The repeats exist because a start can fail (no network yet, the site
 * is down, the tab is not open), so there are six chances to get going.
 *
 * A run that is already in progress at the first slot is STOPPED and restarted
 * from the backend's current resume point - yesterday's run may be far behind
 * the highest number now stored, so restarting is what puts it back on the
 * latest ground.
 *
 * Before starting, the page is hard-reloaded so the collector begins on a fresh
 * document. ONE exception: Tennessee. Its detail endpoint needs a widgetConfig
 * token (and a CSRF token) that are minted per rendered page, and a reload
 * re-mints them mid-flight, so TN is started on the page as it stands.
 *
 * The starting number is fetched from the backend (/api/next-number), so each
 * run resumes one past the highest number already collected rather than from
 * whatever was last typed into the popup.
 *
 * Usage from a background service worker:
 *   importScripts('_autostart.js');
 *   Autostart.init({ backendUrl: BACKEND_URL, category: CATEGORY,
 *                    urlMatch: 'https://file.dos.pa.gov/', hardRefresh: true });
 */

const Autostart = (() => {
  // Minutes past midnight, US Eastern, on which to attempt a start.
  const SLOTS = ['00:10', '00:20', '00:30', '00:40', '00:50', '01:00'];
  const ALARM_PREFIX = 'autostart-';
  const STATE_KEY = 'autostartState';
  // A start is only considered "already running" if the collector reported
  // progress recently; otherwise a crashed run would block every later slot.
  const RUNNING_GRACE_MS = 12 * 60 * 1000;

  let cfg = {
    backendUrl: '',
    category: '',
    urlMatch: '',
    hardRefresh: true,
    // Extra fields merged into the START message (TN passes tokens this way).
    buildStartMessage: null,
  };

  /** Today's date in US Eastern as YYYY-MM-DD. */
  function easternDate(d = new Date()) {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/New_York',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(d);
  }

  /** US-Eastern wall clock parts for a Date. */
  function easternParts(d = new Date()) {
    const f = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/New_York',
      hour12: false,
      weekday: 'short',
      hour: '2-digit',
      minute: '2-digit',
    }).formatToParts(d);
    const get = (t) => (f.find((p) => p.type === t) || {}).value;
    return { weekday: get('weekday'), hour: Number(get('hour')) % 24, minute: Number(get('minute')) };
  }

  function isWeekday(d = new Date()) {
    const { weekday } = easternParts(d);
    return weekday !== 'Sat' && weekday !== 'Sun';
  }

  /**
   * Next occurrence of HH:MM US-Eastern, as epoch ms. Walks forward a minute at
   * a time from the next minute boundary - DST-safe without any offset maths,
   * and cheap because it only ever scans a couple of days.
   */
  function nextEasternTime(hhmm, from = Date.now()) {
    const [h, m] = hhmm.split(':').map(Number);
    let t = Math.ceil((from + 1000) / 60000) * 60000;
    for (let i = 0; i < 60 * 24 * 8; i += 1) {
      const p = easternParts(new Date(t));
      if (p.hour === h && p.minute === m) return t;
      t += 60000;
    }
    return from + 86400000;
  }

  async function getState() {
    const got = await chrome.storage.local.get(STATE_KEY);
    return got[STATE_KEY] || { lastStartedDate: '', lastAttemptAt: 0, lastResult: '' };
  }
  async function setState(patch) {
    const cur = await getState();
    const next = { ...cur, ...patch };
    await chrome.storage.local.set({ [STATE_KEY]: next });
    return next;
  }

  /** Ask the backend where this category left off. */
  async function fetchNextNumber(series) {
    const u = new URL(`${cfg.backendUrl}/api/next-number`);
    u.searchParams.set('category', cfg.category);
    if (series != null) u.searchParams.set('series', series);
    const res = await fetch(u.toString(), { method: 'GET' });
    if (!res.ok) throw new Error(`next-number HTTP ${res.status}`);
    const body = await res.json();
    if (!body || !body.ok || !body.next) throw new Error('no resume point available');
    return body.next; // { series, biggest, next, nextNumber, records }
  }

  /** The collector's own tab, if one is open. */
  async function findTab() {
    const tabs = await chrome.tabs.query({});
    return tabs.find((t) => t.url && t.url.startsWith(cfg.urlMatch)) || null;
  }

  /** Is the content script already collecting? */
  async function isRunning(tabId) {
    try {
      const resp = await chrome.tabs.sendMessage(tabId, { type: 'GET_STATUS' });
      const st = resp && resp.state;
      if (!st || !st.running) return false;
      // Guard against a run that died without clearing its flag.
      const seen = Number(st.lastProgressAt || st.updatedAt || 0);
      if (seen && Date.now() - seen > RUNNING_GRACE_MS) return false;
      return true;
    } catch {
      return false; // no content script on the page yet
    }
  }

  /** Wait for a tab to finish loading after a reload. */
  function waitForLoad(tabId, timeoutMs = 60000) {
    return new Promise((resolve) => {
      const done = (ok) => {
        chrome.tabs.onUpdated.removeListener(onUpdated);
        clearTimeout(timer);
        resolve(ok);
      };
      const onUpdated = (id, info) => {
        if (id === tabId && info.status === 'complete') done(true);
      };
      const timer = setTimeout(() => done(false), timeoutMs);
      chrome.tabs.onUpdated.addListener(onUpdated);
    });
  }

  /** Give the content script a moment to attach after a load. */
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  /**
   * One scheduled attempt. Returns a short status string for the log.
   */
  async function attempt(reason) {
    if (!isWeekday()) return 'skipped (weekend)';

    const today = easternDate();
    const st = await getState();
    if (st.lastStartedDate === today) return 'skipped (already started today)';

    const tab = await findTab();
    if (!tab) return 'no tab open for this site';

    // A run still going from a previous day is stopped first: it is working
    // from an old starting number, and the point of the daily start is to pick
    // up from the latest one. STOP is best-effort - if the content script is
    // gone the reload/START below replaces it anyway.
    let wasRunning = false;
    if (await isRunning(tab.id)) {
      wasRunning = true;
      try {
        await chrome.tabs.sendMessage(tab.id, { type: 'STOP' });
        await sleep(1200); // let the loop notice and unwind
      } catch {
        /* no content script / already gone */
      }
    }

    // Resume point first: if the backend is unreachable there is no point
    // reloading the page, and the next slot can retry cleanly.
    let resume;
    try {
      resume = await fetchNextNumber();
    } catch (err) {
      await setState({ lastAttemptAt: Date.now(), lastResult: `backend: ${err.message}` });
      return `backend unreachable (${err.message})`;
    }

    if (cfg.hardRefresh) {
      // bypassCache = true: a hard reload, so a stale bundle can't linger.
      await chrome.tabs.reload(tab.id, { bypassCache: true });
      await waitForLoad(tab.id);
      await sleep(2500); // let the content script attach and the app boot
    }

    const base = {
      type: 'START',
      baseNumber: resume.nextNumber,
      baseValue: resume.next,
      auto: true,
    };
    const message = cfg.buildStartMessage ? await cfg.buildStartMessage(base, tab) : base;

    try {
      const resp = await chrome.tabs.sendMessage(tab.id, message);
      if (!resp || resp.ok === false) throw new Error((resp && resp.error) || 'content script refused');
      const how = wasRunning ? `restarted at ${resume.next}` : `started at ${resume.next}`;
      await setState({ lastStartedDate: today, lastAttemptAt: Date.now(), lastResult: how });
      return how;
    } catch (err) {
      await setState({ lastAttemptAt: Date.now(), lastResult: `start failed: ${err.message}` });
      return `start failed (${err.message})`;
    }
  }

  /** (Re)arm one chrome.alarm per slot. */
  async function scheduleAll() {
    for (const slot of SLOTS) {
      const when = nextEasternTime(slot);
      chrome.alarms.create(`${ALARM_PREFIX}${slot}`, { when });
    }
  }

  function init(options) {
    cfg = { ...cfg, ...options };

    chrome.alarms.onAlarm.addListener(async (alarm) => {
      if (!alarm.name.startsWith(ALARM_PREFIX)) return;
      const slot = alarm.name.slice(ALARM_PREFIX.length);
      let result;
      try {
        result = await attempt(`alarm ${slot}`);
      } catch (err) {
        result = `error: ${err.message}`;
      }
      console.log(`[autostart ${cfg.category}] ${slot} -> ${result}`);
      // Re-arm this slot for the next occurrence (alarms here are one-shot so
      // the US-Eastern time stays correct across DST changes).
      chrome.alarms.create(alarm.name, { when: nextEasternTime(slot) });
    });

    chrome.runtime.onInstalled.addListener(scheduleAll);
    chrome.runtime.onStartup.addListener(scheduleAll);
    // Also arm on worker wake-up, so a missed install/startup event can't leave
    // the extension permanently unscheduled.
    scheduleAll();

    // Let the popup show/trigger the schedule.
    chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
      if (!msg) return;
      if (msg.type === 'AUTOSTART_STATUS') {
        (async () => {
          const st = await getState();
          const alarms = await chrome.alarms.getAll();
          sendResponse({
            ok: true,
            state: st,
            slots: SLOTS,
            next: alarms
              .filter((a) => a.name.startsWith(ALARM_PREFIX))
              .map((a) => ({ slot: a.name.slice(ALARM_PREFIX.length), when: a.scheduledTime }))
              .sort((a, b) => a.when - b.when),
          });
        })();
        return true;
      }
      if (msg.type === 'AUTOSTART_RUN_NOW') {
        (async () => {
          // Manual trigger ignores the once-a-day guard.
          await setState({ lastStartedDate: '' });
          const result = await attempt('manual');
          sendResponse({ ok: true, result });
        })();
        return true;
      }
    });
  }

  return { init, attempt, scheduleAll, nextEasternTime, easternDate, isWeekday };
})();
