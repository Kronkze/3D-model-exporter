// background.js - Service worker for model downloads

console.log('[3D Exporter] Background service worker started');

// Handle downloads
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.type === 'DOWNLOAD_MODEL') {
    console.log('[Background] Download request received:', message.filename);
    
    try {
      // Convert ArrayBuffer to base64 data URL (Service Worker compatible)
      const bytes = new Uint8Array(message.buffer);
      let binary = '';
      for (let i = 0; i < bytes.byteLength; i++) {
        binary += String.fromCharCode(bytes[i]);
      }
      const base64 = btoa(binary);
      const dataUrl = 'data:model/gltf-binary;base64,' + base64;
      
      console.log('[Background] Data URL created, size:', message.buffer.byteLength);
      
      // Download file with saveAs dialog
      chrome.downloads.download({
        url: dataUrl,
        filename: message.filename || `model_${Date.now()}.glb`,
        saveAs: true  // This opens the "Save As" dialog
      }, (downloadId) => {
        if (chrome.runtime.lastError) {
          console.error('[Background] Download error:', chrome.runtime.lastError);
          sendResponse({ success: false, error: chrome.runtime.lastError.message });
        } else {
          console.log('[Background] âœ… Download started:', downloadId);
          sendResponse({ success: true, downloadId: downloadId });
        }
      });
    } catch (error) {
      console.error('[Background] Download setup error:', error);
      sendResponse({ success: false, error: error.message });
    }
    
    return true; // Keep message channel open for async response
  }
});
