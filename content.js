// Content script (ISOLATED world) - bridge between popup and page (MAIN world)
//
// inject.js runs in the MAIN world and streams MODEL_CAPTURED notifications via
// window.postMessage. Popup requests (scan/export) are forwarded to the MAIN
// world over the same postMessage channel, because window.postMessage is the
// only channel that reliably crosses the ISOLATED <-> MAIN world boundary (a
// CustomEvent's `detail` does not reach the other world).

// Guard against double-injection (manifest content_script + scripting.executeScript).
if (!window.__meshgrabContentInitialized) {
  window.__meshgrabContentInitialized = true;

  console.log('[3D Model Exporter] Content script (ISOLATED world) loaded');

  const pending = new Map(); // requestId -> sendResponse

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

  // Messages coming from the MAIN world (inject.js).
  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || typeof data !== 'object') return;

    // A model was captured -> persist its metadata so the popup can list it.
    if (data.type === 'MODEL_CAPTURED' && data.model) {
      chrome.runtime.sendMessage({ type: 'SAVE_MODEL', model: data.model });
      return;
    }

    // The MAIN world asks us to inject the exporter libraries into the page.
    if (data.__meshgrab === 'req' && data.action === 'load-exporters') {
      loadExportersForPage(data.requestId);
      return;
    }

    // A response to a scan/export request we sent.
    if (data.__meshgrab === 'res') {
      const sendResponse = pending.get(data.requestId);
      if (!sendResponse) return;
      pending.delete(data.requestId);

      if (data.error) {
        sendResponse({ error: data.error });
      } else if (typeof data.downloadUrl === 'string') {
        sendResponse({ downloadUrl: data.downloadUrl });
      } else {
        sendResponse({ data: data.data });
      }
    }
  });

  async function loadExportersForPage(requestId) {
    try {
      await loadExporter('lib/GLTFExporter.js');
      await loadExporter('lib/OBJExporter.js');
      window.postMessage({ __meshgrab: 'res', action: 'exportersLoaded', requestId }, '*');
    } catch (error) {
      console.error('[MeshGrab] Failed to load exporters:', error);
      window.postMessage({ __meshgrab: 'res', action: 'exportersLoaded', requestId, error: error.message }, '*');
    }
  }

  // Messages from the popup.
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
  function requestPage(action, extra, sendResponse) {
    const requestId = `req-${Date.now()}-${Math.random().toString(36).slice(2, 11)}`;
    pending.set(requestId, sendResponse);

    window.postMessage({ __meshgrab: 'req', action, requestId, ...extra }, '*');

    const timeoutMs = action === 'export' ? 30000 : 15000;
    setTimeout(() => {
      if (pending.has(requestId)) {
        pending.delete(requestId);
        sendResponse({ error: action === 'export' ? 'Export timeout' : 'Scan timeout - page may not be using Three.js' });
      }
    }, timeoutMs);
  }
}
