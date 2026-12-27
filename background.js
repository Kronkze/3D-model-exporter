// background.js - Cross-browser background script / service worker (Chrome, Firefox, Edge, Brave, Opera, Safari)
// Uses Mozilla's webextension-polyfill for a unified Promise-based `browser.*` API.

if (typeof globalThis.browser === 'undefined' && typeof importScripts === 'function') {
  importScripts('lib/browser-polyfill.min.js');
}

console.log('[3D Exporter] Background worker initialized');

const activeBlobDownloads = new Map(); // downloadId -> objectUrl

function sanitizeFilename(name) {
  const cleaned = String(name || 'model.glb')
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/^\.+/, '')
    .trim();
  return cleaned || `model-${Date.now()}.glb`;
}

// Clean up extension-owned blob URLs once their download finishes or cancels.
if (browser.downloads && browser.downloads.onChanged) {
  browser.downloads.onChanged.addListener((delta) => {
    const state = delta.state && delta.state.current;
    if (state !== 'complete' && state !== 'interrupted') return;

    const objectUrl = activeBlobDownloads.get(delta.id);
    if (objectUrl) {
      activeBlobDownloads.delete(delta.id);
      try {
        URL.revokeObjectURL(objectUrl);
      } catch (e) {
        /* ignore */
      }
    }
  });
}

async function saveCapturedModel(model) {
  const result = await browser.storage.local.get(['capturedModels']);
  const models = result.capturedModels || [];

  if (models.some((m) => m.id === model.id)) {
    return { success: true };
  }

  models.push(model);
  if (models.length > 100) models.splice(0, models.length - 100);

  await browser.storage.local.set({ capturedModels: models });
  console.log('[Background] Captured model metadata saved:', model.filename);
  return { success: true };
}

function isBlob(val) {
  return val != null && (val instanceof Blob || Object.prototype.toString.call(val) === '[object Blob]');
}

// Firefox and strict browsers block downloads.download() on page-origin blob: URLs.
// Creating an extension-origin blob: URL here (where Firefox structured-clones the
// Blob and keeps the background event page alive while Save As is open) works reliably.
async function downloadBlobFromExtension({ blob, buffer, mimeType, filename }) {
  if (!browser.downloads || typeof browser.downloads.download !== 'function') {
    return { success: false, unsupported: true, error: 'downloads API unavailable' };
  }
  if (typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
    return { success: false, unsupported: true, error: 'URL.createObjectURL unavailable' };
  }

  let finalBlob = null;
  if (isBlob(blob)) {
    finalBlob = blob;
  } else if (buffer instanceof ArrayBuffer || ArrayBuffer.isView(buffer)) {
    finalBlob = new Blob([buffer], { type: mimeType || 'application/octet-stream' });
  }

  if (!finalBlob) {
    return { success: false, error: 'No binary payload available for extension download' };
  }

  const objectUrl = URL.createObjectURL(finalBlob);
  try {
    const downloadId = await browser.downloads.download({
      url: objectUrl,
      filename: sanitizeFilename(filename),
      saveAs: true
    });

    activeBlobDownloads.set(downloadId, objectUrl);
    setTimeout(() => {
      if (activeBlobDownloads.has(downloadId)) {
        activeBlobDownloads.delete(downloadId);
        try {
          URL.revokeObjectURL(objectUrl);
        } catch (e) {
          /* ignore */
        }
      }
    }, 10 * 60 * 1000);

    return { success: true, downloadId };
  } catch (error) {
    try {
      URL.revokeObjectURL(objectUrl);
    } catch (e) {
      /* ignore */
    }
    const msg = error && error.message ? error.message : String(error);
    return {
      success: false,
      canceled: /cancel/i.test(msg),
      error: msg
    };
  }
}

async function injectMainScripts(tabId, files) {
  if (!tabId || !Array.isArray(files) || files.length === 0) {
    return { success: false, error: 'Invalid script injection request' };
  }
  try {
    await browser.scripting.executeScript({
      target: { tabId },
      files,
      world: 'MAIN'
    });
    return { success: true };
  } catch (error) {
    return { success: false, error: error && error.message ? error.message : String(error) };
  }
}

// Note: With webextension-polyfill, listeners return a Promise for handled messages
// and return undefined for unhandled messages (never use sendResponse + return true).
browser.runtime.onMessage.addListener((message, sender) => {
  if (!message || typeof message !== 'object') return;

  if (message.type === 'SAVE_MODEL' && message.model) {
    return saveCapturedModel(message.model);
  }

  if (message.type === 'DOWNLOAD_BLOB') {
    return downloadBlobFromExtension(message);
  }

  if (message.type === 'INJECT_MAIN_SCRIPTS' && sender && sender.tab && sender.tab.id != null) {
    return injectMainScripts(sender.tab.id, message.files);
  }
});
