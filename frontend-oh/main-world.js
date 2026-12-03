/**
 * Runs in the PAGE's MAIN world at document_start (see manifest.json), before
 * any of the site's own scripts execute.
 *
 * The Ohio site occasionally fires a native browser dialog (alert / confirm)
 * — e.g. a session/timeout or error popup — which freezes JavaScript and the
 * automation loop until someone manually presses Enter/OK. A content script in
 * the isolated world can't dismiss those (they're native and block the MAIN
 * world), so we neutralise them here: alert becomes a no-op and confirm
 * auto-returns true. That is exactly equivalent to pressing Enter every time,
 * so the collector never stalls waiting on a dialog.
 *
 * This site is a read-only search app, so auto-confirming is safe.
 */

(() => {
  try {
    const noop = function () {};
    // alert(): just dismiss it (returns undefined like the real one).
    window.alert = noop;
    // confirm(): "press Enter" → OK → true.
    window.confirm = function () {
      return true;
    };
    // prompt(): return the default text (or empty) instead of blocking.
    window.prompt = function (_message, def) {
      return def != null ? def : '';
    };

    // Some pages reach the dialog functions via the bare global; keep those in
    // sync too (harmless if they resolve to the same window methods).
    try {
      // eslint-disable-next-line no-global-assign
      alert = window.alert;
      confirm = window.confirm;
      prompt = window.prompt;
    } catch (e) {
      /* assigning bare globals can throw in strict contexts — ignore */
    }
  } catch (e) {
    /* never let this break the page */
  }
})();
