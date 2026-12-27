// Content script (ISOLATED world) - cross-browser bridge between popup and page (MAIN world)
//
// Uses Mozilla's webextension-polyfill (`browser.*`) for unified Chrome/Firefox/Edge/Opera/Safari
// messaging and `window.postMessage` for the ISOLATED <-> MAIN world bridge (avoids Firefox Xray
// compartment permission errors on CustomEvent.detail and supports structured-cloned Blobs).

// Guard against double-injection (manifest content_script + scripting.executeScript).
if (!window.__meshgrabContentInitialized) {
  window.__meshgrabContentInitialized = true;

  const CHANNEL = '3d-model-exporter';
  const pendingRequests = new Map(); // requestId -> { resolve, timer }

  function isBlob(val) {
    return val != null && (val instanceof Blob || Object.prototype.toString.call(val) === '[object Blob]');
  }

  // In Firefox content scripts, event.source may be the unwrapped page window
  // (window.wrappedJSObject) or null across compartment boundaries, so strict
  // `event.source === window` can falsely return false.
  function isCurrentWindowSource(source) {
    if (!source) return true;
    if (source === window) return true;
    try {
      if (window.wrappedJSObject && (source === window.wrappedJSObject || source.wrappedJSObject === window.wrappedJSObject)) {
        return true;
      }
    } catch (e) { /* cross-origin frame */ }
    return false;
  }

  console.log('[3D Model Exporter] Content script (ISOLATED world) loaded');

  function postToPage(payload) {
    window.postMessage({
      __meshgrabChannel: CHANNEL,
      direction: 'to-page',
      ...payload
    }, '*');
  }

  // Fallback script injection into the page's MAIN world when manifest/scripting
  // world:'MAIN' has not run yet (e.g. extension reloaded while tab was open).
  function injectScript() {
    return new Promise((resolve) => {
      const script = document.createElement('script');
      script.src = browser.runtime.getURL('inject.js');
      script.onload = () => { script.remove(); resolve(true); };
      script.onerror = () => { script.remove(); resolve(false); };
      (document.head || document.documentElement).appendChild(script);
    });
  }

  // Ask the MAIN world to answer a liveness probe.
  function pingPage(timeoutMs = 500) {
    return new Promise((resolve) => {
      const requestId = `ping-${Date.now()}-${Math.random().toString(36).slice(2, 11)}`;
      const timer = setTimeout(() => {
        pendingRequests.delete(requestId);
        resolve(false);
      }, timeoutMs);

      pendingRequests.set(requestId, {
        timer,
        resolve: () => resolve(true)
      });

      postToPage({ action: 'ping', requestId });
    });
  }

  // Guarantee the MAIN-world bridge exists before sending a request.
  let pageBridgeReady = false;
  async function ensurePageBridge() {
    if (pageBridgeReady) return;
    if (await pingPage()) {
      pageBridgeReady = true;
      return;
    }

    console.log('[3D Model Exporter] MAIN-world bridge not detected, injecting inject.js');
    const injected = await injectScript();
    if (injected && await pingPage(1000)) {
      pageBridgeReady = true;
      return;
    }

    // Fallback via scripting.executeScript(world: 'MAIN') for pages with strict CSP.
    try {
      const result = await browser.runtime.sendMessage({
        type: 'INJECT_MAIN_SCRIPTS',
        files: ['inject.js']
      });
      if (result && result.success && await pingPage(1000)) {
        pageBridgeReady = true;
      }
    } catch (e) {
      console.warn('[3D Model Exporter] MAIN-world fallback injection failed:', e);
    }
  }

  // Load an exporter library into the page (MAIN world) context.
  function loadExporterViaScriptTag(src) {
    return new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = browser.runtime.getURL(src);
      script.onload = () => {
        script.remove();
        resolve();
      };
      script.onerror = () => {
        script.remove();
        reject(new Error(`Failed to load ${src}`));
      };
      (document.head || document.documentElement).appendChild(script);
    });
  }

  async function loadExportersIntoPage() {
    const files = ['lib/GLTFExporter.js', 'lib/OBJExporter.js'];
    try {
      for (const file of files) {
        await loadExporterViaScriptTag(file);
      }
    } catch (tagError) {
      // Strict page CSP may block <script> tags; fall back to MV3 scripting.executeScript.
      const result = await browser.runtime.sendMessage({
        type: 'INJECT_MAIN_SCRIPTS',
        files
      });
      if (!result || !result.success) {
        throw new Error((result && result.error) || tagError.message);
      }
    }
  }

  // Messages coming from the MAIN world (inject.js).
  window.addEventListener('message', async (event) => {
    if (!isCurrentWindowSource(event.source)) return;
    const data = event.data;
    if (!data || typeof data !== 'object') return;

    // Captured-model notifications from inject.js -> persist metadata via background.
    if (data.type === 'MODEL_CAPTURED' && data.model) {
      browser.runtime.sendMessage({ type: 'SAVE_MODEL', model: data.model }).catch(() => {
        /* ignore transient background wake/unload errors */
      });
      return;
    }

    if (data.__meshgrabChannel !== CHANNEL || data.direction !== 'to-content') return;

    // MAIN world asks us to inject the Three.js exporter libraries.
    if (data.action === 'load-exporters') {
      const requestId = data.requestId;
      try {
        await loadExportersIntoPage();
        postToPage({ action: 'exporters-loaded', requestId });
      } catch (error) {
        console.error('[3D Model Exporter] Failed to load exporters:', error);
        postToPage({ action: 'exporters-loaded', requestId, error: error.message });
      }
      return;
    }

    // Response to an outstanding ping/scan/export/blob request.
    if (data.requestId && pendingRequests.has(data.requestId)) {
      const entry = pendingRequests.get(data.requestId);
      pendingRequests.delete(data.requestId);
      clearTimeout(entry.timer);

      if (data.error) {
        entry.resolve({ error: data.error });
      } else if (isBlob(data.blob)) {
        entry.resolve({ blob: data.blob });
      } else if (typeof data.downloadUrl === 'string') {
        entry.resolve({ downloadUrl: data.downloadUrl });
      } else if (typeof data.ok === 'boolean') {
        entry.resolve({ ok: data.ok });
      } else {
        entry.resolve({ data: data.data });
      }
    }
  });

  // Forward a request to the MAIN world and resolve with its reply.
  async function requestPage(action, extra = {}) {
    await ensurePageBridge();

    const requestId = `req-${Date.now()}-${Math.random().toString(36).slice(2, 11)}`;
    const timeoutMs = action === 'export' ? 30000 : 15000;

    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        pendingRequests.delete(requestId);
        if (action === 'scan' || action === 'export') {
          pageBridgeReady = false;
        }
        resolve({
          error: action === 'export'
            ? 'Export timeout'
            : 'Scan timeout - page may not be using Three.js'
        });
      }, timeoutMs);

      pendingRequests.set(requestId, { timer, resolve });
      postToPage({ action, requestId, ...extra });
    });
  }

  // Cross-browser download fallback (used by Firefox when downloads.download rejects
  // page-origin blob: URLs, and by browsers without the downloads API).
  async function handleDownloadFallback(downloadUrl, filename) {
    try {
      const blobReply = await requestPage('get-export-blob', { downloadUrl });
      if (blobReply && isBlob(blobReply.blob)) {
        const bgResult = await browser.runtime.sendMessage({
          type: 'DOWNLOAD_BLOB',
          blob: blobReply.blob,
          filename
        });

        if (bgResult && bgResult.success) {
          return { success: true };
        }
        if (bgResult && bgResult.canceled) {
          return { canceled: true, error: bgResult.error || 'Download canceled' };
        }
      }
    } catch (e) {
      console.warn('[3D Model Exporter] Extension blob download fallback failed, trying anchor download:', e);
    }

    // Final fallback: trigger an in-page <a download> click in the MAIN world.
    const pageReply = await requestPage('page-download', { downloadUrl, filename });
    if (pageReply && pageReply.error) {
      return { error: pageReply.error };
    }
    return { success: true };
  }

  // Requests from the popup. Return a Promise for handled actions (webextension-polyfill pattern).
  browser.runtime.onMessage.addListener((request) => {
    if (!request || typeof request !== 'object') return;

    if (request.action === 'scan') {
      return requestPage('scan');
    }
    if (request.action === 'export') {
      return requestPage('export', { format: request.format, target: request.target });
    }
    if (request.action === 'download-fallback') {
      return handleDownloadFallback(request.downloadUrl, request.filename);
    }
  });
}
