// background.js - Service worker for model downloads

console.log('[3D Exporter] Background service worker started');

// Rebuild a Blob from a data: URL (the bytes travel as a string, so they are
// not corrupted the way an ArrayBuffer is when sent through runtime messaging).
function dataUrlToBlob(dataUrl) {
  const comma = dataUrl.indexOf(',');
  const meta = dataUrl.slice(0, comma);
  const body = dataUrl.slice(comma + 1);
  const mimeMatch = /data:([^;,]+)/i.exec(meta);
  const mime = mimeMatch ? mimeMatch[1] : 'application/octet-stream';

  if (!/;base64/i.test(meta)) {
    return new Blob([decodeURIComponent(body)], { type: mime });
  }

  const binary = atob(body);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new Blob([bytes], { type: mime });
}

// Handle downloads
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.type === 'DOWNLOAD_MODEL') {
    console.log('[Background] Download request received:', message.filename);

    try {
      const filename = message.filename || `model_${Date.now()}.glb`;

      // Prefer a blob: URL created here (extension origin) — this is what makes
      // the "Save As" dialog appear. Fall back to the data: URL itself if
      // createObjectURL is not available in this context.
      let url = message.dataUrl;
      let objectUrl = null;
      try {
        objectUrl = URL.createObjectURL(dataUrlToBlob(message.dataUrl));
        url = objectUrl;
      } catch (e) {
        console.warn('[Background] Blob URL unavailable, using data URL:', e.message);
      }

      chrome.downloads.download({
        url: url,
        filename: filename,
        saveAs: true  // This opens the "Save As" dialog
      }, (downloadId) => {
        if (chrome.runtime.lastError) {
          console.error('[Background] Download error:', chrome.runtime.lastError);
          if (objectUrl) URL.revokeObjectURL(objectUrl);
          sendResponse({ success: false, error: chrome.runtime.lastError.message });
        } else {
          console.log('[Background] Download started:', downloadId);
          if (objectUrl) setTimeout(() => URL.revokeObjectURL(objectUrl), 60000);
          sendResponse({ success: true, downloadId: downloadId });
        }
      });
    } catch (error) {
      console.error('[Background] Download setup error:', error);
      sendResponse({ success: false, error: error.message });
    }

    return true; // Keep message channel open for async response
  }

  // Persist captured-model metadata so the popup can list captured models
  // immediately, independent of a live scan.
  if (message.type === 'SAVE_MODEL') {
    chrome.storage.local.get(['capturedModels'], (result) => {
      const models = result.capturedModels || [];

      if (models.some((m) => m.id === message.model.id)) {
        sendResponse({ success: true });
        return;
      }

      models.push(message.model);
      if (models.length > 100) models.splice(0, models.length - 100);

      chrome.storage.local.set({ capturedModels: models }, () => {
        console.log('[Background] Captured model metadata saved:', message.model.filename);
        sendResponse({ success: true });
      });
    });

    return true; // Keep message channel open for async response
  }
});
