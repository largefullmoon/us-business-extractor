/**
 * Runs inside the reCAPTCHA anchor iframe (google.com/recaptcha).
 *
 * The "I'm not a robot" checkbox lives in a cross-origin iframe, so the main
 * content script cannot reach it. This script auto-clicks the checkbox
 * whenever it is unchecked (initially, and again after the token expires or
 * the page resets the widget between searches).
 *
 * Note: if Google escalates to an image challenge, that has to be solved by
 * hand — this only handles the plain checkbox case.
 */

(() => {
  function tick() {
    const anchor = document.getElementById('recaptcha-anchor');
    if (!anchor) return;

    const unchecked = anchor.getAttribute('aria-checked') === 'false';
    const spinning = anchor.classList.contains('recaptcha-checkbox-loading');
    if (unchecked && !spinning) {
      anchor.click();
    }
  }

  tick();
  setInterval(tick, 1500);
})();
