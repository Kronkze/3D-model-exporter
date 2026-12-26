// Popup script for 3D Model Exporter extension v1.1.0

let sceneData = null;       // Result of the last live scan (may be null).
let storedModels = [];      // Captured-model metadata persisted by the extension.

// DOM elements
const canvasCountEl = document.getElementById('canvas-count');
const sceneCountEl = document.getElementById('scene-count');
const meshCountEl = document.getElementById('mesh-count');
const modelCountEl = document.getElementById('model-count');
const scanBtn = document.getElementById('scan-btn');
const exportBtn = document.getElementById('export-btn');
const formatSelect = document.getElementById('format-select');
const targetSelect = document.getElementById('target-select');
const messageEl = document.getElementById('message');

// Map a capture source to a friendly strategy label.
const SOURCE_LABELS = {
  'fetch': 'Direct URL',
  'xhr': 'Direct URL',
  'worker-decrypt': 'Worker',
  'worker-nested': 'Worker',
  'createObjectURL': 'Blob'
};

function sourceLabel(source) {
  return SOURCE_LABELS[source] || source || 'Unknown';
}

// Live-scan captures take priority; persisted metadata fills in the rest.
// This is what lets already-captured models show up instantly, without a scan.
function allModels() {
  const live = (sceneData && sceneData.models) || [];
  const seen = new Set(live.map((m) => m.id));
  return live.concat(storedModels.filter((m) => !seen.has(m.id)));
}

// Initialize popup
document.addEventListener('DOMContentLoaded', () => {
  scanBtn.addEventListener('click', scanPage);
  exportBtn.addEventListener('click', exportModel);

  loadStoredModels();
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes.capturedModels) {
      storedModels = changes.capturedModels.newValue || [];
      renderResults();
    }
  });

  // Auto-scan on popup open
  scanPage();
});

function loadStoredModels() {
  chrome.storage.local.get(['capturedModels'], (result) => {
    storedModels = result.capturedModels || [];
    if (!sceneData) renderResults();
  });
}

// Scan the current page for 3D content
async function scanPage() {
  showMessage('Scanning page...', 'info');
  scanBtn.disabled = true;
  scanBtn.innerHTML = '🔍 Scanning<span class="loading"></span>';

  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });

    if (!tab?.id) {
      throw new Error('No active tab found');
    }

    // Ensure content script is injected
    try {
      await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        files: ['content.js']
      });
    } catch (e) {
      // Content script might already be injected, that's okay
      console.log('[MeshGrab] Content script injection note:', e.message);
    }

    // Send scan request to content script
    const response = await chrome.tabs.sendMessage(tab.id, { action: 'scan' });

    if (response && response.error) {
      throw new Error(response.error);
    }

    sceneData = response.data;
    renderResults();
  } catch (error) {
    console.error('Scan error:', error);
    // A scan can fail on unusual pages; still surface anything already captured.
    renderResults(error.message);
  } finally {
    scanBtn.disabled = false;
    scanBtn.innerHTML = '🔍 Scan Page';
  }
}

// Render status counters and the target dropdown from all known models/scenes.
function renderResults(scanError) {
  const models = allModels();
  const scenes = (sceneData && sceneData.scenes) || [];

  updateStatusValue(canvasCountEl, (sceneData && sceneData.canvasCount) || 0);
  updateStatusValue(sceneCountEl, scenes.length);
  updateStatusValue(meshCountEl, (sceneData && sceneData.totalMeshes) || 0);
  updateStatusValue(modelCountEl, models.length);

  populateTargetSelect(models, scenes);

  if (models.length > 0 || scenes.length > 0) {
    const parts = [];
    if (models.length > 0) parts.push(`${models.length} model`);
    if (scenes.length > 0) parts.push(`${scenes.length} scene`);
    showMessage(`✅ 3D content detected (${parts.join(', ')})`, 'success');
  } else if (scanError) {
    showMessage(`Error: ${scanError}`, 'error');
  } else if (sceneData && sceneData.warnings && sceneData.warnings.length > 0) {
    showMessage(sceneData.warnings[0], 'error');
  } else {
    showMessage('No Three.js scenes or models detected on this page', 'info');
  }
}

function updateStatusValue(element, value) {
  element.textContent = value;
  element.classList.toggle('zero', value === 0);
}

// Populate target selection dropdown
function populateTargetSelect(models, scenes) {
  targetSelect.innerHTML = '';

  // Captured models FIRST (Tripo.ai / Meshy.ai style - direct download)
  if (models.length > 0) {
    const networkGroup = document.createElement('optgroup');
    networkGroup.label = '📥 Captured Models (Direct Download)';

    models.forEach((model) => {
      const option = document.createElement('option');
      option.value = `id:${model.id}`;
      const filename = model.filename
        || (model.url ? model.url.split('/').pop().split('?')[0] : '')
        || `model.${model.type || 'glb'}`;
      const sizeKB = model.size ? ` (${(model.size / 1024).toFixed(2)} KB)` : '';
      option.textContent = `${filename}${sizeKB} · ${sourceLabel(model.source)}`;
      option.title = model.url || filename;
      networkGroup.appendChild(option);
    });

    targetSelect.appendChild(networkGroup);
  }

  // Scenes SECOND (need export processing)
  if (scenes.length > 0) {
    const sceneGroup = document.createElement('optgroup');
    sceneGroup.label = '📦 Three.js Scenes (Export Required)';

    scenes.forEach((scene, index) => {
      const option = document.createElement('option');
      option.value = `scene-${index}`;
      option.textContent = `Scene ${index + 1} (${scene.meshCount} meshes)`;
      sceneGroup.appendChild(option);
    });

    targetSelect.appendChild(sceneGroup);
  }

  const hasTargets = models.length > 0 || scenes.length > 0;
  if (!hasTargets) {
    targetSelect.innerHTML = '<option value="">No exportable content</option>';
  }
  targetSelect.disabled = !hasTargets;
  exportBtn.disabled = !hasTargets;
}

// Export selected model
async function exportModel() {
  const format = formatSelect.value;
  const target = targetSelect.value;

  if (!target) {
    showMessage('Please select a target to export', 'error');
    return;
  }

  showMessage('Exporting...', 'info');
  exportBtn.disabled = true;
  exportBtn.innerHTML = '📦 Exporting<span class="loading"></span>';

  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });

    if (!tab?.id) {
      throw new Error('No active tab found');
    }

    // Ensure content script is injected
    try {
      await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        files: ['content.js']
      });
    } catch (e) {
      // Content script might already be injected, that's okay
      console.log('[MeshGrab] Content script injection note:', e.message);
    }

    const response = await chrome.tabs.sendMessage(tab.id, {
      action: 'export',
      format: format,
      target: target
    });

    if (response && response.error) {
      throw new Error(response.error);
    }

    if (!response || !response.downloadUrl) {
      throw new Error('No download URL received');
    }

    // Determine output filename
    let filename;
    const isModel = target.startsWith('id:');
    if (isModel) {
      const id = target.slice(3);
      const model = allModels().find((m) => m.id === id);
      filename = (model && model.filename) || `model-${Date.now()}.${format}`;
    } else {
      filename = `meshgrab-export-${Date.now()}.${format}`;
    }

    // Route the download through the background service worker so it can build
    // a Blob (extension origin) and show the "Save As" dialog. Sending the raw
    // data: URL through runtime messaging keeps the bytes intact.
    const dl = await chrome.runtime.sendMessage({
      type: 'DOWNLOAD_MODEL',
      dataUrl: response.downloadUrl,
      filename: filename
    });

    if (!dl || !dl.success) {
      throw new Error((dl && dl.error) || 'Download failed');
    }

    if (isModel) {
      showMessage(`✅ Downloaded ${filename} successfully!`, 'success');
    } else {
      showMessage(`✅ Exported successfully as ${format.toUpperCase()}!`, 'success');
    }
  } catch (error) {
    console.error('Export error:', error);
    showMessage(`Export failed: ${error.message}`, 'error');
  } finally {
    exportBtn.disabled = false;
    exportBtn.innerHTML = '📦 Export Model';
  }
}

// Show message to user
function showMessage(text, type = 'info') {
  messageEl.textContent = text;
  messageEl.className = `message ${type}`;
  messageEl.style.display = 'block';

  if (type === 'success') {
    setTimeout(() => {
      messageEl.style.display = 'none';
    }, 3000);
  }
}
