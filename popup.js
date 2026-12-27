// Popup script for 3D Model Exporter extension v1.1.2
// Cross-browser implementation powered by Mozilla's webextension-polyfill (`browser.*`).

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
const permissionBannerEl = document.getElementById('permission-banner');
const grantPermissionBtn = document.getElementById('grant-permission-btn');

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

function sanitizeFilename(name) {
  const cleaned = String(name || 'model.glb')
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/^\.+/, '')
    .trim();
  return cleaned || `model-${Date.now()}.glb`;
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

  if (grantPermissionBtn) {
    grantPermissionBtn.addEventListener('click', requestHostPermission);
  }

  checkHostPermissions();
  loadStoredModels();

  browser.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes.capturedModels) {
      storedModels = changes.capturedModels.newValue || [];
      renderResults();
    }
  });

  // Auto-scan on popup open
  scanPage();
});

// In Firefox MV3, host_permissions (<all_urls>) may require an explicit user grant
// before document_start content scripts run automatically on every site.
async function checkHostPermissions() {
  if (!permissionBannerEl || !browser.permissions || typeof browser.permissions.contains !== 'function') {
    return;
  }
  try {
    const granted = await browser.permissions.contains({ origins: ['<all_urls>'] });
    permissionBannerEl.classList.toggle('hidden', granted);
  } catch (e) {
    permissionBannerEl.classList.add('hidden');
  }
}

async function requestHostPermission() {
  if (!browser.permissions || typeof browser.permissions.request !== 'function') return;
  try {
    const granted = await browser.permissions.request({ origins: ['<all_urls>'] });
    if (permissionBannerEl) {
      permissionBannerEl.classList.toggle('hidden', granted);
    }
    if (granted) {
      showMessage('✅ Site access granted! Reload the tab to capture models on load.', 'success');
    }
  } catch (error) {
    console.error('Permission request failed:', error);
    showMessage(`Permission error: ${error.message}`, 'error');
  }
}

async function loadStoredModels() {
  try {
    const result = await browser.storage.local.get(['capturedModels']);
    storedModels = result.capturedModels || [];
    if (!sceneData) renderResults();
  } catch (error) {
    console.error('Failed to load stored models:', error);
  }
}

// Ensure both the MAIN-world hook script and ISOLATED-world polyfilled content script
// are loaded on the active tab (handles pre-existing tabs and extension reloads).
async function ensureTabScripts(tabId) {
  if (!browser.scripting || typeof browser.scripting.executeScript !== 'function') return;

  try {
    await browser.scripting.executeScript({
      target: { tabId, allFrames: true },
      files: ['inject.js'],
      world: 'MAIN'
    });
  } catch (e) {
    // Older browsers without world:'MAIN' in executeScript fall back to content.js injection.
    console.log('[3D Exporter] MAIN-world injection note:', e.message);
  }

  try {
    await browser.scripting.executeScript({
      target: { tabId },
      files: ['lib/browser-polyfill.min.js', 'content.js']
    });
  } catch (e) {
    // Content script might already be injected, that's okay
    console.log('[3D Exporter] Content script injection note:', e.message);
  }
}

// Scan the current page for 3D content
async function scanPage() {
  showMessage('Scanning page...', 'info');
  scanBtn.disabled = true;
  scanBtn.innerHTML = '🔍 Scanning<span class="loading"></span>';

  try {
    const [tab] = await browser.tabs.query({ active: true, currentWindow: true });

    if (!tab?.id) {
      throw new Error('No active tab found');
    }

    await ensureTabScripts(tab.id);

    // Send scan request to content script
    const response = await browser.tabs.sendMessage(tab.id, { action: 'scan' });

    if (response && response.error) {
      throw new Error(response.error);
    }

    sceneData = response ? response.data : null;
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

// Download exported blob: URL in a way that works across Chrome, Firefox, Edge, Opera, and Safari.
async function triggerCrossBrowserDownload(tabId, downloadUrl, filename) {
  // Fast path (Chrome / Edge / Brave / Opera): downloads.download accepts page-origin blob: URLs.
  if (browser.downloads && typeof browser.downloads.download === 'function') {
    try {
      await browser.downloads.download({
        url: downloadUrl,
        filename,
        saveAs: true
      });
      return { success: true };
    } catch (error) {
      const msg = error && error.message ? error.message : String(error);
      if (/cancel/i.test(msg)) {
        return { canceled: true };
      }
      // Firefox rejects page-origin blob: URLs ("Access denied for URL blob:...");
      // fall through to the extension-owned blob / anchor download path.
      console.log('[3D Exporter] Direct blob download rejected, using cross-browser fallback:', msg);
    }
  }

  const fallback = await browser.tabs.sendMessage(tabId, {
    action: 'download-fallback',
    downloadUrl,
    filename
  });

  if (fallback && fallback.canceled) {
    return { canceled: true };
  }
  if (fallback && fallback.error) {
    throw new Error(fallback.error);
  }
  return { success: true };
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
    const [tab] = await browser.tabs.query({ active: true, currentWindow: true });

    if (!tab?.id) {
      throw new Error('No active tab found');
    }

    await ensureTabScripts(tab.id);

    const response = await browser.tabs.sendMessage(tab.id, {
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
      filename = sanitizeFilename((model && model.filename) || `model-${Date.now()}.${format}`);
    } else {
      filename = sanitizeFilename(`meshgrab-export-${Date.now()}.${format}`);
    }

    const downloadResult = await triggerCrossBrowserDownload(tab.id, response.downloadUrl, filename);

    if (downloadResult.canceled) {
      showMessage('Export canceled', 'info');
    } else if (isModel) {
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
