/**
 * MAIN-world hook for biz.sosmt.gov (runs at document_start).
 *
 * The site's own app makes its search / filing-detail requests (with its own
 * headers). This script does not make or alter any request: it only reads the
 * JSON responses of those two endpoints after the app receives them and hands
 * a copy to the extension's content script via window.postMessage.
 */
(() => {
  if (window.__mtHookInstalled) return;
  window.__mtHookInstalled = true;

  const WATCH = /\/api\/(Records\/businesssearch|FilingDetail\/business\/)/i;

  function emit(url, status, text, reqBody) {
    let body = null;
    try {
      body = JSON.parse(text);
    } catch {
      body = null;
    }
    let req = null;
    try {
      req = typeof reqBody === 'string' ? JSON.parse(reqBody) : null;
    } catch {
      req = null;
    }
    window.postMessage({ __mtHook: true, url: String(url), status, body, req }, location.origin);
  }

  // fetch
  const origFetch = window.fetch;
  if (typeof origFetch === 'function') {
    window.fetch = function (input, init) {
      const url = typeof input === 'string' ? input : input && input.url;
      const p = origFetch.apply(this, arguments);
      if (url && WATCH.test(url)) {
        p.then((resp) => {
          resp
            .clone()
            .text()
            .then((t) => emit(url, resp.status, t, init && init.body))
            .catch(() => {});
        }).catch(() => emit(url, 0, '', init && init.body));
      }
      return p;
    };
  }

  // XMLHttpRequest (axios)
  const XO = XMLHttpRequest.prototype.open;
  const XS = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (method, url) {
    this.__mtUrl = url;
    return XO.apply(this, arguments);
  };
  XMLHttpRequest.prototype.send = function (body) {
    const url = this.__mtUrl;
    if (url && WATCH.test(String(url))) {
      this.addEventListener('loadend', () => {
        let text = '';
        try {
          text =
            this.responseType === '' || this.responseType === 'text'
              ? this.responseText
              : this.responseType === 'json'
                ? JSON.stringify(this.response)
                : '';
        } catch {
          text = '';
        }
        emit(url, this.status, text, body);
      });
    }
    return XS.apply(this, arguments);
  };
})();
