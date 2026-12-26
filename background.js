// background.js - Service worker for captured-model storage

console.log('[3D Exporter] Background service worker started');

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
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
