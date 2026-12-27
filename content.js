// Content script (ISOLATED world) - bridge between popup and page (MAIN world)
//
// inject.js runs in the MAIN world and streams MODEL_CAPTURED notifications via
// window.postMessage. Popup requests (scan/export) and the exporter-library
// handshake use custom events (meshgrab-request / meshgrab-response), which is
// the same mechanism the reference builds use.

// Guard against double-injection (manifest content_script + scripting.executeScript).
if (!window.__meshgrabContentInitialized) {
  window.__meshgrabContentInitialized = true;

  console.log('[3D Model Exporter] Content script (ISOLATED world) loaded');

  // Inject the MAIN-world bridge script (inject.js) into the page. This mirrors
  // the reference (V4) build: the popup re-runs content.js on every request, so
  // the bridge is (re)installed even when the manifest content script never ran
  // (e.g. the extension was reloaded while the tab was already open).
  function injectScript() {
    return new Promise((resolve) => {
      const script = document.createElement('script');
      script.src = chrome.runtime.getURL('inject.js');
      script.type = 'module';
      script.onload = () => { script.remove(); resolve(); };
      script.onerror = () => { script.remove(); resolve(); };
      (document.head || document.documentElement).appendChild(script);
    });
  }

  // Ask the MAIN world to answer a liveness probe. Resolves true when the
  // bridge (inject.js) is present and listening.
  function pingPage(timeoutMs = 500) {
    return new Promise((resolve) => {
      const requestId = `ping-${Date.now()}-${Math.random().toString(36).slice(2, 11)}`;
      let settled = false;

      const handler = (event) => {
        const detail = event.detail;
        if (!detail || detail.requestId !== requestId) return;
        settled = true;
        window.removeEventListener('meshgrab-response', handler);
        resolve(true);
      };

      window.addEventListener('meshgrab-response', handler);
      window.dispatchEvent(new CustomEvent('meshgrab-request', { detail: { action: 'ping', requestId } }));

      setTimeout(() => {
        if (settled) return;
        window.removeEventListener('meshgrab-response', handler);
        resolve(false);
      }, timeoutMs);
    });
  }

  // Guarantee the MAIN-world bridge exists before sending a request. If it does
  // not answer a ping, inject inject.js and probe again.
  let pageBridgeReady = false;
  async function ensurePageBridge() {
    if (pageBridgeReady) return;
    if (await pingPage()) {
      pageBridgeReady = true;
      return;
    }

    console.log('[3D Model Exporter] MAIN-world bridge not detected, injecting inject.js');
    await injectScript();
    await pingPage();
    pageBridgeReady = true;
  }

  // Load an exporter library into the page (MAIN world) context.
  function loadExporter(src) {
    return new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = chrome.runtime.getURL(src);
      script.onload = () => {
        resolve();
        script.remove();
      };
      script.onerror = () => {
        reject(new Error(`Failed to load ${src}`));
        script.remove();
      };
      (document.head || document.documentElement).appendChild(script);
    });
  }

  // The MAIN world asks us to inject the exporter libraries into the page.
  window.addEventListener('meshgrab-load-exporters', async (event) => {
    const { requestId } = event.detail || {};

    try {
      await loadExporter('lib/GLTFExporter.js');
      await loadExporter('lib/OBJExporter.js');
      window.dispatchEvent(new CustomEvent('meshgrab-exporters', {
        detail: { requestId, action: 'exportersLoaded' }
      }));
    } catch (error) {
      console.error('[3D Model Exporter] Failed to load exporters:', error);
      window.dispatchEvent(new CustomEvent('meshgrab-exporters', {
        detail: { requestId, action: 'exportersLoaded', error: error.message }
      }));
    }
  });

  // Captured-model notifications coming from the MAIN world (inject.js).
  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || typeof data !== 'object') return;

    if (data.type === 'MODEL_CAPTURED' && data.model) {
      chrome.runtime.sendMessage({ type: 'SAVE_MODEL', model: data.model });
    }
  });

  // Requests from the popup.
  chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    if (request.action === 'scan') {
      requestPage('scan', {}, sendResponse);
      return true; // Keep channel open for async response
    }
    if (request.action === 'export') {
      requestPage('export', { format: request.format, target: request.target }, sendResponse);
      return true;
    }
  });

  // Forward a request to the MAIN world and resolve when it answers.
  async function requestPage(action, extra, sendResponse) {
    // Make sure the bridge exists before we send anything, so the request is
    // never left waiting (which would surface as "Export timeout").
    await ensurePageBridge();

    const requestId = `req-${Date.now()}-${Math.random().toString(36).slice(2, 11)}`;
    let done = false;

    const responseHandler = (event) => {
      const detail = event.detail;
      if (!detail || detail.requestId !== requestId) return;

      window.removeEventListener('meshgrab-response', responseHandler);
      if (done) return;
      done = true;

      if (detail.error) {
        sendResponse({ error: detail.error });
      } else if (typeof detail.downloadUrl === 'string') {
        sendResponse({ downloadUrl: detail.downloadUrl });
      } else {
        sendResponse({ data: detail.data });
      }
    };

    window.addEventListener('meshgrab-response', responseHandler);

    window.dispatchEvent(new CustomEvent('meshgrab-request', {
      detail: { action, requestId, ...extra }
    }));

    const timeoutMs = action === 'export' ? 30000 : 15000;
    setTimeout(() => {
      if (done) return;
      done = true;
      window.removeEventListener('meshgrab-response', responseHandler);
      sendResponse({ error: action === 'export' ? 'Export timeout' : 'Scan timeout - page may not be using Three.js' });
    }, timeoutMs);
  }
}
