// Inject script - runs in MAIN world context with access to page's Three.js

(function() {
  'use strict';

  // Guard against double-injection (manifest world:'MAIN' + fallback injection).
  if (window.__meshgrabInjectInitialized) {
    return;
  }
  window.__meshgrabInjectInitialized = true;

  const CHANNEL = '3d-model-exporter';
  const FRAME_ID = Math.random().toString(36).slice(2, 7);
  const pendingExports = new Map(); // blobUrl -> Blob (retained briefly for cross-browser download fallback)
  const pendingExporterLoads = new Map(); // requestId -> { resolve, reject, timer }
  const devtoolsScenes = []; // Persisted across scans (captured via __THREE_DEVTOOLS__ / renderer.render)
  const devtoolsRenderers = [];
  let threeJSRetries = 0;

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

  function isThreeScene(obj) {
    if (!obj || typeof obj !== 'object') return false;
    try {
      if (obj.isScene === true && typeof obj.traverse === 'function') return true;
      if (typeof THREE !== 'undefined' && THREE.Scene && obj instanceof THREE.Scene) return true;
    } catch (e) { /* ignore exotic getters */ }
    return false;
  }

  function isThreeMesh(obj) {
    if (!obj || typeof obj !== 'object') return false;
    try {
      if (obj.isMesh === true) return true;
      if (typeof THREE !== 'undefined' && THREE.Mesh && obj instanceof THREE.Mesh) return true;
    } catch (e) { /* ignore */ }
    return false;
  }

  function recordDevtoolsScene(scene) {
    if (isThreeScene(scene) && !devtoolsScenes.includes(scene)) {
      devtoolsScenes.push(scene);
    }
  }

  function hookRendererInstance(renderer) {
    if (!renderer || typeof renderer !== 'object' || renderer.__meshgrabHooked) return;
    renderer.__meshgrabHooked = true;
    if (!devtoolsRenderers.includes(renderer)) {
      devtoolsRenderers.push(renderer);
    }
    if (typeof renderer.render === 'function') {
      const originalRender = renderer.render;
      renderer.render = function(scene, camera, ...rest) {
        try {
          if (scene) recordDevtoolsScene(scene);
        } catch (e) { /* ignore */ }
        return originalRender.call(this, scene, camera, ...rest);
      };
    }
  }

  console.log('[3D Model Exporter v1.1.2] Inject script initializing...');

  // ========================================
  // REQUEST BRIDGE (window.postMessage - cross-browser safe across Chrome & Firefox)
  // ========================================
  // Registered FIRST, before any hook setup below. That way the content script
  // always gets an answer, even if one of the hooks fails to install.
  window.addEventListener('message', (event) => {
    if (!isCurrentWindowSource(event.source)) return;
    const data = event.data;
    if (!data || typeof data !== 'object') return;
    if (data.__meshgrabChannel !== CHANNEL || data.direction !== 'to-page') return;

    if (data.action === 'exporters-loaded') {
      const pending = pendingExporterLoads.get(data.requestId);
      if (!pending) return;
      pendingExporterLoads.delete(data.requestId);
      clearTimeout(pending.timer);
      if (data.error) {
        pending.reject(new Error(data.error));
      } else {
        console.log('[3D Model Exporter] Exporters loaded');
        pending.resolve();
      }
      return;
    }

    if (data.action === 'ping') {
      // Liveness probe from the content script - proves the MAIN-world bridge is alive.
      sendResponse(data.requestId, 'pingResponse', { ok: true });
    } else if (data.action === 'scan') {
      scanPage().then(
        (result) => sendResponse(data.requestId, 'scanResponse', { data: result }),
        (error) => sendResponse(data.requestId, 'scanResponse', { error: error.message })
      );
    } else if (data.action === 'export') {
      exportModel(data.format, data.target).then(
        (downloadUrl) => sendResponse(data.requestId, 'exportResponse', { downloadUrl }),
        (error) => sendResponse(data.requestId, 'exportResponse', { error: error.message })
      );
    } else if (data.action === 'get-export-blob') {
      const blob = pendingExports.get(data.downloadUrl);
      if (blob instanceof Blob) {
        sendResponse(data.requestId, 'exportBlobResponse', { blob });
      } else {
        sendResponse(data.requestId, 'exportBlobResponse', { error: 'Exported model blob is no longer cached' });
      }
    } else if (data.action === 'page-download') {
      try {
        const a = document.createElement('a');
        a.href = data.downloadUrl;
        a.download = data.filename || 'model.glb';
        a.style.display = 'none';
        (document.body || document.documentElement).appendChild(a);
        a.click();
        a.remove();
        sendResponse(data.requestId, 'pageDownloadResponse', { ok: true });
      } catch (error) {
        sendResponse(data.requestId, 'pageDownloadResponse', { error: error.message });
      }
    }
  });

  // Send a response back to the content script.
  function sendResponse(requestId, action, payload) {
    window.postMessage({
      __meshgrabChannel: CHANNEL,
      direction: 'to-content',
      requestId,
      action,
      ...payload
    }, '*');
  }

  // Register an exported Blob with a native page-origin blob: URL and retain the
  // Blob briefly so browsers that disallow cross-origin blob downloads (Firefox)
  // can retrieve the Blob cleanly via structured clone.
  function registerExportBlob(blob) {
    const downloadUrl = nativeCreateObjectURL(blob);
    pendingExports.set(downloadUrl, blob);
    setTimeout(() => {
      pendingExports.delete(downloadUrl);
      try {
        URL.revokeObjectURL(downloadUrl);
      } catch (e) {
        /* ignore */
      }
    }, 10 * 60 * 1000);
    return downloadUrl;
  }

  // ========================================
  // CAPTURE STORE (unified: worker + network + createObjectURL)
  // ========================================
  // Every captured payload keeps its raw bytes (ArrayBuffer and/or Blob) plus
  // the metadata the popup needs. Keeping the bytes here is what allows the
  // extension to download the *original* model file instead of re-exporting it.
  const loadedModels = [];
  const modelCache = new Map(); // Prevent duplicate captures by URL
  let captureSeq = 0;
  let corsBlockedCount = 0; // Model responses that could not be read (CORS/opaque)

  function buildFilename(url, source) {
    if (url) {
      try {
        const name = url.split('/').pop().split('?')[0];
        if (name) return name;
      } catch (e) { /* ignore */ }
    }
    return `${source || 'model'}_${Date.now()}.glb`;
  }

  // JSON-safe view of a captured model (no ArrayBuffer/Blob) for messaging.
  function metaOf(model) {
    return {
      id: model.id,
      size: model.size,
      source: model.source,
      url: model.url || null,
      type: model.type || 'glb',
      timestamp: model.timestamp,
      filename: model.filename
    };
  }

  function storeCapturedModel({ buffer = null, blob = null, size = null, source, url = null, type = null, filename = null }) {
    if (url && modelCache.has(url)) {
      return modelCache.get(url);
    }

    const model = {
      id: `cap-${FRAME_ID}-${++captureSeq}`,
      buffer,
      blob,
      size: size != null ? size : (buffer ? buffer.byteLength : (blob ? blob.size : 0)),
      source: source || 'unknown',
      url: url || null,
      type: type || 'glb',
      timestamp: Date.now(),
      filename: filename || buildFilename(url, source)
    };

    loadedModels.push(model);
    if (url) modelCache.set(url, model);

    console.log(`[3D Model Exporter] Captured model #${loadedModels.length} (${model.source}) ${model.filename} ${(model.size / 1024).toFixed(1)} KB`);

    try {
      window.postMessage({ type: 'MODEL_CAPTURED', model: metaOf(model) }, '*');
    } catch (e) { /* ignore */ }

    return model;
  }

  // Normalize the raw model bytes to a Uint8Array view. Accepts both a plain
  // ArrayBuffer and a typed-array view (Uint8Array, DataView, ...): some
  // decoders hand the decrypted model back as a Uint8Array rather than an
  // ArrayBuffer.
  function toUint8(bytes) {
    if (bytes instanceof Uint8Array) return bytes;
    if (ArrayBuffer.isView(bytes)) {
      return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    }
    return new Uint8Array(bytes);
  }

  // GLB files start with the ASCII magic "glTF".
  function isGLBBuffer(bytes) {
    try {
      if (!bytes || bytes.byteLength < 4) return false;
      const view = toUint8(bytes);
      return view[0] === 0x67 && view[1] === 0x6c && view[2] === 0x54 && view[3] === 0x46;
    } catch (e) {
      return false;
    }
  }

  // Independent ArrayBuffer copy of the given bytes, so the stored model is not
  // affected when the page detaches or reuses its buffer.
  function copyToArrayBuffer(bytes) {
    const view = toUint8(bytes);
    const copy = new Uint8Array(view.byteLength);
    copy.set(view);
    return copy.buffer;
  }

  // ========================================
  // WORKER HOOKING (GLB decrypted/loaded inside a Web Worker)
  // ========================================
  (function installWorkerHook() {
    try {
      const OriginalWorker = window.Worker;
      if (!OriginalWorker) return;

      window.Worker = new Proxy(OriginalWorker, {
        construct(target, args) {
          const worker = new target(...args);
          const workerURL = args[0];

          console.log('[3D Model Exporter] 🔧 Worker created:', workerURL);

          let userHandler = null;

          const inspect = function(event) {
            try {
              const data = event && event.data;
              if (data instanceof ArrayBuffer || ArrayBuffer.isView(data)) {
                if (isGLBBuffer(data)) {
                  storeCapturedModel({ buffer: copyToArrayBuffer(data), source: 'worker-decrypt' });
                }
              } else if (data && typeof data === 'object') {
                for (const key in data) {
                  const val = data[key];
                  if ((val instanceof ArrayBuffer || ArrayBuffer.isView(val)) && isGLBBuffer(val)) {
                    storeCapturedModel({ buffer: copyToArrayBuffer(val), source: 'worker-nested' });
                  }
                }
              }
            } catch (e) {
              console.error('[3D Model Exporter] Worker inspect error:', e);
            }
          };

          const protoDescriptor = Object.getOwnPropertyDescriptor(Worker.prototype, 'onmessage');

          Object.defineProperty(worker, 'onmessage', {
            get() {
              return userHandler;
            },
            set(handler) {
              userHandler = handler;
              const wrapped = function(event) {
                inspect(event);
                if (userHandler) return userHandler.call(worker, event);
              };
              if (protoDescriptor && protoDescriptor.set) {
                protoDescriptor.set.call(worker, wrapped);
              }
            },
            configurable: true,
            enumerable: false
          });

          // Capture handlers registered via addEventListener('message').
          const originalAddEventListener = worker.addEventListener.bind(worker);
          worker.addEventListener = function(type, listener, options) {
            if (type === 'message' && typeof listener === 'function') {
              const wrapped = function(event) {
                inspect(event);
                return listener.call(this, event);
              };
              return originalAddEventListener(type, wrapped, options);
            }
            return originalAddEventListener(type, listener, options);
          };

          return worker;
        }
      });

      console.log('[3D Model Exporter] ✅ Worker hook installed');
    } catch (e) {
      console.error('[3D Model Exporter] Worker hook failed:', e);
    }
  })();

  // ========================================
  // URL.createObjectURL HOOKING (Blob that is a GLB)
  // ========================================
  // Keep the native function so our own export code can create blob URLs
  // without re-triggering the capture hook below.
  const nativeCreateObjectURL = URL.createObjectURL.bind(URL);

  (function installObjectURLHook() {
    try {
      URL.createObjectURL = function(blob) {
        try {
          if (blob instanceof Blob && blob.size >= 4) {
            // Only read the full blob when the magic bytes say it is a GLB.
            const headReader = new FileReader();
            headReader.onload = function(e) {
              if (isGLBBuffer(e.target.result)) {
                const reader = new FileReader();
                reader.onload = function(ev) {
                  storeCapturedModel({ buffer: ev.target.result, blob, size: blob.size, source: 'createObjectURL' });
                };
                reader.readAsArrayBuffer(blob);
              }
            };
            headReader.readAsArrayBuffer(blob.slice(0, 4));
          }
        } catch (e) {
          console.error('[3D Model Exporter] createObjectURL hook error:', e);
        }
        return nativeCreateObjectURL(blob);
      };
      console.log('[3D Model Exporter] ✅ createObjectURL hook installed');
    } catch (e) {
      console.error('[3D Model Exporter] createObjectURL hook failed:', e);
    }
  })();
  
  // ========================================
  // THREE.JS SCENE DETECTION (Original Code)
  // ========================================
  
  // Storage for detected scenes and models
  const detectedData = {
    scenes: [],
    models: [],
    renderers: [],
    canvases: [],
    nestedCanvases: [],
    shadowRoots: []
  };
  
  // Captured models are tracked in the unified capture store defined at the
  // top of this file (loadedModels / modelCache).
  
  
  // Hook into fetch and XMLHttpRequest to capture model loads (Priority #1).
  // Each hook is installed in isolation so a failure in one never prevents the
  // others (or, more importantly, the request bridge above) from working.
  try { interceptNetworkRequests(); } catch (e) { console.error('[3D Model Exporter] Network hook failed:', e); }

  // Hook into Three.js if available
  try { hookThreeJS(); } catch (e) { console.error('[3D Model Exporter] Three.js hook failed:', e); }

  // Monitor for dynamically added canvases
  try { observeDOMChanges(); } catch (e) { console.error('[3D Model Exporter] DOM observer failed:', e); }

  // Break out of iframe sandboxing if needed
  try { breakIframeSandbox(); } catch (e) { console.error('[3D Model Exporter] Iframe check failed:', e); }

  // Human-readable warnings describing why extraction may be limited.
  function buildScanWarnings(hasSceneGraph) {
    const warnings = [];
    if (!hasSceneGraph && detectedData.canvases.length > 0) {
      warnings.push('Canvas found but no accessible Three.js scene graph. The page may use raw WebGL or a wrapper that does not expose Three.js.');
    }
    if (corsBlockedCount > 0) {
      warnings.push(`${corsBlockedCount} model response(s) could not be read because of CORS/opaque responses.`);
    }
    return warnings;
  }
  
  // Expose frame-local captured state so the top window can aggregate scenes and
  // captured models from accessible same-origin iframes (e.g. threejs.org/examples).
  window.__meshgrabFrameState = {
    getScenes: () => devtoolsScenes.slice(),
    getRenderers: () => devtoolsRenderers.slice(),
    getModels: () => loadedModels.slice()
  };

  function collectChildFrameStates() {
    const states = [];
    document.querySelectorAll('iframe').forEach((iframe) => {
      try {
        const win = iframe.contentWindow;
        if (win && win.__meshgrabFrameState) {
          states.push(win.__meshgrabFrameState);
        }
      } catch (e) { /* cross-origin iframe */ }
    });
    return states;
  }

  function getAllCapturedModels() {
    const all = loadedModels.slice();
    const seen = new Set(all.map((m) => m.id));
    for (const st of collectChildFrameStates()) {
      try {
        for (const m of st.getModels()) {
          if (!seen.has(m.id)) {
            seen.add(m.id);
            all.push(m);
          }
        }
      } catch (e) { /* ignore */ }
    }
    return all;
  }

  // Scan page for Three.js content - ENHANCED VERSION
  async function scanPage() {
    console.log('[3D Model Exporter] Deep scanning page...');

    detectedData.scenes = [];
    detectedData.renderers = devtoolsRenderers.slice();
    detectedData.canvases = [];
    detectedData.nestedCanvases = [];
    detectedData.shadowRoots = [];

    const foundScenes = new Set();
    const addScene = (scene) => {
      if (isThreeScene(scene) && !foundScenes.has(scene)) {
        foundScenes.add(scene);
        detectedData.scenes.push(scene);
      }
    };

    // Find ALL canvas elements including nested ones
    const canvases = findAllCanvases();
    detectedData.canvases = canvases;

    console.log(`[3D Model Exporter] Found ${canvases.length} canvas elements (including nested)`);

    // 1. Always preserve scenes captured via __THREE_DEVTOOLS__ / renderer.render (this frame + same-origin iframes)
    devtoolsScenes.forEach(addScene);
    for (const st of collectChildFrameStates()) {
      try {
        st.getScenes().forEach(addScene);
        st.getRenderers().forEach((r) => {
          if (!detectedData.renderers.includes(r)) detectedData.renderers.push(r);
        });
      } catch (e) { /* ignore */ }
    }

    // 2. React Three Fiber & React Fiber BFS search (works even when window.THREE is NOT exposed)
    const r3fScenes = findReactThreeFiberScenes(canvases);
    r3fScenes.forEach(addScene);

    if (detectedData.scenes.length === 0) {
      const meshyScene = findSceneViaMeshySecMethod(canvases);
      if (meshyScene) addScene(meshyScene);
    }

    // 3. Global, iframe, canvas, component-tree, and memory scene search
    if (detectedData.scenes.length === 0) {
      const scenes = findThreeJSScenes(canvases);
      scenes.forEach(addScene);
    }

    const allModels = getAllCapturedModels();

    // Analyze each scene (never crashes if window.THREE is undefined)
    const sceneData = detectedData.scenes.map(scene => {
      const meshCount = countMeshes(scene);
      return {
        meshCount,
        hasTextures: hasTextures(scene),
        hasMaterials: hasMaterials(scene),
        bounds: getSceneBounds(scene)
      };
    });

    const totalMeshes = sceneData.reduce((sum, s) => sum + s.meshCount, 0);

    console.log(`[3D Model Exporter] Found ${detectedData.scenes.length} scenes with ${totalMeshes} total meshes`);
    console.log(`[3D Model Exporter] Captured ${allModels.length} models from network/workers`);

    const hasSceneGraph = detectedData.scenes.length > 0;
    return {
      canvasCount: canvases.length,
      scenes: sceneData,
      models: allModels.map(metaOf),
      totalMeshes,
      networkModels: allModels.length,
      sceneGraphAvailable: hasSceneGraph,
      warnings: buildScanWarnings(hasSceneGraph)
    };
  }
  
  // Find ALL canvas elements including nested and shadow DOM
  function findAllCanvases() {
    const canvases = [];
    const foundElements = new Set();
    
    // Method 1: Regular DOM query
    document.querySelectorAll('canvas').forEach(c => {
      if (!foundElements.has(c)) {
        canvases.push(c);
        foundElements.add(c);
      }
    });
    
    // Method 2: Search in iframes
    document.querySelectorAll('iframe').forEach(iframe => {
      try {
        const iframeDoc = iframe.contentDocument || iframe.contentWindow?.document;
        if (iframeDoc) {
          iframeDoc.querySelectorAll('canvas').forEach(c => {
            if (!foundElements.has(c)) {
              canvases.push(c);
              foundElements.add(c);
              detectedData.nestedCanvases.push({ type: 'iframe', canvas: c });
            }
          });
        }
      } catch (e) {
        // Cross-origin iframe - cannot access
        console.debug('[3D Model Exporter] Cross-origin iframe blocked');
      }
    });
    
    // Method 3: Search in Shadow DOM
    function searchShadowDOM(root) {
      root.querySelectorAll('*').forEach(el => {
        if (el.shadowRoot) {
          detectedData.shadowRoots.push(el.shadowRoot);
          
          el.shadowRoot.querySelectorAll('canvas').forEach(c => {
            if (!foundElements.has(c)) {
              canvases.push(c);
              foundElements.add(c);
              detectedData.nestedCanvases.push({ type: 'shadow-dom', canvas: c });
            }
          });
          
          // Recursive search in nested shadow DOMs
          searchShadowDOM(el.shadowRoot);
        }
      });
    }
    
    searchShadowDOM(document);
    
    // Method 4: Check for canvas in Web Components
    document.querySelectorAll('*').forEach(el => {
      const tagName = el.tagName.toLowerCase();
      if (tagName.includes('-') || tagName.includes('viewer') || tagName.includes('canvas')) {
        // Might be a web component
        if (el.shadowRoot) {
          searchShadowDOM(el);
        }
      }
    });
    
    console.log(`[3D Model Exporter] Â­ÅŸÃ„Â» Total canvases found: ${canvases.length} (nested: ${detectedData.nestedCanvases.length})`);
    
    return canvases;
  }
  
  // MeshySec's method - Find scene via React Fiber BFS graph search across ALL canvases
  function findSceneViaMeshySecMethod(canvasesList) {
    console.log('[3D Model Exporter] Starting React Fiber BFS graph search...');

    const roots = [];
    const targetCanvases = Array.isArray(canvasesList) && canvasesList.length > 0
      ? canvasesList
      : Array.from(document.querySelectorAll('canvas'));

    if (targetCanvases.length === 0) {
      return null;
    }

    for (const canvas of targetCanvases) {
      // Direct R3F / Zustand store attached to canvas (e.g. canvas.__r3f)
      if (canvas.__r3f) roots.push(canvas.__r3f);

      // Get React Fiber / Props from canvas
      for (const k of Object.keys(canvas)) {
        if (k.startsWith('__react')) {
          try {
            roots.push(canvas[k]);
          } catch { /* ignore */ }
        }
      }

      // Get React Fiber from parent elements
      let node = canvas.parentElement;
      for (let i = 0; i < 12 && node; i++, node = node.parentElement) {
        if (node.__r3f) roots.push(node.__r3f);
        for (const k of Object.keys(node)) {
          if (k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$') || k.startsWith('__reactContainer$')) {
            try {
              roots.push(node[k]);
            } catch { /* ignore */ }
          }
        }
      }
    }

    if (roots.length === 0) {
      return null;
    }

    return searchReactFiberForScene(roots);
  }
  
  // Search React Fiber tree for Three.js Scene (BFS)
  function searchReactFiberForScene(roots) {
    const maxNodes = 300000;
    const maxDepth = 30;
    const maxMs = 3000;
    const t0 = performance.now();
    const seen = new Set();
    const queue = [];
    let head = 0;
    
    for (const r of roots) queue.push([r, 0]);
    let nodes = 0;
    
    while (head < queue.length) {
      if (nodes > maxNodes) {
        console.log('[3D Model Exporter] Ã”ÃœÃ¡Â´Â©Ã… Reached max nodes limit');
        break;
      }
      if (performance.now() - t0 > maxMs) {
        console.log('[3D Model Exporter] Ã”ÃœÃ¡Â´Â©Ã… Reached time limit');
        break;
      }
      
      const [v, depth] = queue[head++];
      if (v == null || depth > maxDepth) continue;
      
      const ty = typeof v;
      if (ty !== 'object' && ty !== 'function') continue;
      if (seen.has(v)) continue;
      seen.add(v);
      nodes++;
      
      try {
        // Found a Scene!
        if (v.isScene) {
          console.log(`[3D Model Exporter] Ã”Â£Ã  Found scene at depth ${depth}, ${nodes} nodes searched`);
          return v;
        }
        
        // Found an Object3D/Mesh - climb to scene
        if (v.isObject3D || v.isMesh) {
          let n = v;
          const guard = new Set();
          while (n && typeof n === 'object' && !guard.has(n)) {
            guard.add(n);
            if (n.isScene) {
              console.log(`[3D Model Exporter] Ã”Â£Ã  Found scene by climbing from Object3D`);
              return n;
            }
            try { n = n.parent; } catch { break; }
          }
        }
      } catch { /* exotic getter - ignore */ }
      
      // Skip DOM nodes and window
      try {
        if (v instanceof Node || v === window || v === document) continue;
      } catch { /* ignore */ }
      
      // Inspect Zustand / R3F root store functions (store.getState().scene)
      if (ty === 'function') {
        try {
          if (typeof v.getState === 'function') {
            const st = v.getState();
            if (st && typeof st === 'object') {
              if (isThreeScene(st.scene)) return st.scene;
              queue.push([st, depth + 1]);
            }
          }
        } catch { /* ignore */ }
        continue;
      }

      let keys;
      try { keys = Object.keys(v); } catch { continue; }
      
      if (Array.isArray(v)) {
        const lim = Math.min(v.length, 4000);
        for (let i = 0; i < lim; i++) queue.push([v[i], depth + 1]);
      } else {
        for (const k of keys) {
          if (k === '_owner' || k === '_debugOwner') continue; // React back-pointers
          let cv;
          try { cv = v[k]; } catch { continue; }
          queue.push([cv, depth + 1]);
        }
      }
    }
    
    console.log(`[3D Model Exporter] Ã”ÃœÃ¡Â´Â©Ã… Scene not found. Searched ${nodes} nodes in ${Math.round(performance.now() - t0)}ms`);
    return null;
  }
  function findReactThreeFiberScenes(canvases) {
    console.log('[3D Model Exporter] Â­ÅŸÃ¶Ä± Scanning for React Three Fiber...');
    const scenes = [];
    const foundScenes = new Set();
    
    if (canvases.length === 0) {
      console.log('[3D Model Exporter] Ã”ÃœÃ¡Â´Â©Ã… No canvases to scan');
      return scenes;
    }
    
    canvases.forEach((canvas, index) => {
      try {
        console.log(`[3D Model Exporter] Â­ÅŸÃ¶Ä± Scanning canvas ${index}...`);
        
        // Log all properties of canvas for debugging
        const allKeys = Object.keys(canvas);
        console.log(`[3D Model Exporter] Canvas ${index} has ${allKeys.length} properties`);
        
        // React Three Fiber stores React Fiber node in special properties
        // Check common React Fiber properties
        const fiberKey = Object.keys(canvas).find(key => 
          key.startsWith('__reactFiber') || 
          key.startsWith('__reactProps') ||
          key.startsWith('__reactInternalInstance')
        );
        
        if (fiberKey) {
          console.log(`[3D Model Exporter] Ã”Â£Ã  Canvas ${index} has React Fiber: ${fiberKey}`);
          
          // Try to extract scene from React Fiber tree
          const fiber = canvas[fiberKey];
          console.log(`[3D Model Exporter] Â­ÅŸÃ¶Ä± Traversing React Fiber tree...`);
          const scene = extractSceneFromReactFiber(fiber, canvas);
          
          if (scene && !foundScenes.has(scene)) {
            console.log(`[3D Model Exporter] Ã”Â£Ã Ã”Â£Ã Ã”Â£Ã  FOUND React Three Fiber scene on canvas ${index}!`);
            scenes.push(scene);
            foundScenes.add(scene);
          } else {
            console.log(`[3D Model Exporter] Ã”ÃœÃ¡Â´Â©Ã… No scene found in React Fiber tree for canvas ${index}`);
          }
        } else {
          console.log(`[3D Model Exporter] Ã”ÃœÃ¡Â´Â©Ã… Canvas ${index} has NO React Fiber properties`);
          // Log first 10 keys for debugging
          console.log(`[3D Model Exporter] Canvas ${index} keys:`, allKeys.slice(0, 10));
        }
        
        // Alternative: Check if canvas has __THREE__ or similar properties
        if (canvas.__three__ || canvas.__r3f__ || canvas.__threeRenderer) {
          console.log(`[3D Model Exporter] Ã”Â£Ã´ Canvas ${index} has Three.js reference`);
          const scene = canvas.__three__?.scene || canvas.__r3f__?.scene || canvas.__threeRenderer?.scene;
          if (scene && !foundScenes.has(scene)) {
            scenes.push(scene);
            foundScenes.add(scene);
          }
        }
        
        // Try to find scene through canvas parent elements (R3F often wraps canvas)
        let parent = canvas.parentElement;
        let depth = 0;
        while (parent && depth < 5) {
          const parentFiberKey = Object.keys(parent).find(key => 
            key.startsWith('__reactFiber') || 
            key.startsWith('__reactProps')
          );
          
          if (parentFiberKey) {
            const fiber = parent[parentFiberKey];
            const scene = extractSceneFromReactFiber(fiber, canvas);
            if (scene && !foundScenes.has(scene)) {
              console.log(`[3D Model Exporter] Ã”Â£Ã´ Found scene in React parent (depth ${depth})`);
              scenes.push(scene);
              foundScenes.add(scene);
              break;
            }
          }
          
          parent = parent.parentElement;
          depth++;
        }
        
      } catch (e) {
        console.debug(`[3D Model Exporter] Error scanning canvas ${index}:`, e.message);
      }
    });
    
    return scenes;
  }
  
  // Extract Three.js scene from React Fiber tree
  function extractSceneFromReactFiber(fiber, canvas) {
    if (!fiber) return null;
    
    const visited = new WeakSet();
    const maxDepth = 10;
    
    function traverse(node, depth = 0) {
      if (!node || depth > maxDepth || visited.has(node)) return null;
      visited.add(node);
      
      try {
        // Check if this fiber node has a scene
        if (node.memoizedState?.scene) return node.memoizedState.scene;
        if (node.stateNode?.scene) return node.stateNode.scene;
        if (node.memoizedProps?.scene) return node.memoizedProps.scene;
        
        // Check for renderer with scene
        if (node.memoizedState?.gl?.scene) return node.memoizedState.gl.scene;
        if (node.stateNode?.gl?.scene) return node.stateNode.gl.scene;
        
        // Traverse children
        if (node.child) {
          const scene = traverse(node.child, depth + 1);
          if (scene) return scene;
        }
        
        // Traverse siblings
        if (node.sibling) {
          const scene = traverse(node.sibling, depth + 1);
          if (scene) return scene;
        }
        
        // Traverse return (parent)
        if (node.return) {
          const scene = traverse(node.return, depth + 1);
          if (scene) return scene;
        }
      } catch (e) {
        // Ignore errors in fiber traversal
      }
      
      return null;
    }
    
    return traverse(fiber);
  }
  
  // Find ALL Three.js instances in any scope
  function findAllThreeJSInstances() {
    const instances = [];
    
    // Check window scope
    if (typeof window.THREE !== 'undefined') {
      instances.push({ scope: 'window', THREE: window.THREE });
    }
    
    // Check all iframes
    document.querySelectorAll('iframe').forEach((iframe, idx) => {
      try {
        const iframeWindow = iframe.contentWindow;
        if (iframeWindow && typeof iframeWindow.THREE !== 'undefined') {
          instances.push({ scope: `iframe-${idx}`, THREE: iframeWindow.THREE });
        }
      } catch (e) {
        // Cross-origin
      }
    });
    
    // Check for bundled Three.js namespace object (note: modern Three.js sets window.__THREE__ to a version string)
    if (typeof window.__THREE__ === 'object' && window.__THREE__ !== null && window.__THREE__.Scene) {
      instances.push({ scope: 'window.__THREE__', THREE: window.__THREE__ });
    }
    
    // Ã”Â£Â¿ NEW: Check React Three Fiber (R3F)
    // React Three Fiber stores scenes in React Fiber tree
    if (typeof window.__THREE_DEVTOOLS__ !== 'undefined' && detectedData.scenes.length > 0) {
      console.log('[3D Model Exporter] Ã”Â£Ã´ React Three Fiber scenes detected via devtools API');
    }
    
    return instances;
  }
  
  // Find Three.js scenes in the page (works both with global THREE and bundled/ESM Three.js)
  function findThreeJSScenes(canvasesList) {
    const scenes = [];
    const foundScenes = new Set(); // Track unique scenes
    const addFound = (obj) => {
      if (isThreeScene(obj) && !foundScenes.has(obj)) {
        scenes.push(obj);
        foundScenes.add(obj);
      }
    };

    // Collect this window + accessible same-origin iframe windows
    const scopes = [window];
    document.querySelectorAll('iframe').forEach((iframe) => {
      try {
        if (iframe.contentWindow) scopes.push(iframe.contentWindow);
      } catch (e) { /* cross-origin */ }
    });

    // Check common global variables across all accessible scopes (duck-typed via isScene too)
    const commonNames = [
      'scene', 'mainScene', 'threeScene', 'Scene', 'app', 'viewer',
      'sceneManager', 'canvas3d', 'model', 'modelViewer', 'renderer',
      'webgl', 'gl', 'three', 'engine', 'world', 'stage', 'composer',
      '__scene', '_scene', 'activeScene', 'currentScene'
    ];

    for (const scope of scopes) {
      for (const name of commonNames) {
        try {
          const val = scope[name];
          if (!val || typeof val !== 'object') continue;
          addFound(val);
          addFound(val.scene);
          addFound(val._scene);
          if (val.renderer) addFound(val.renderer.scene || val.renderer._scene);
        } catch (e) { /* ignore */ }
      }
    }

    if (scenes.length > 0) {
      return scenes;
    }

    // Deep scan enumerable properties on accessible window scopes using duck-typing (isScene)
    for (const scope of scopes) {
      for (const key in scope) {
        try {
          const obj = scope[key];
          if (!obj || typeof obj !== 'object') continue;
          if (obj === window || obj === document || obj === scope) continue;

          addFound(obj);

          for (const prop in obj) {
            try {
              addFound(obj[prop]);
            } catch (e) { /* ignore */ }
          }
        } catch (e) { /* ignore access errors */ }
      }
    }

    // Check canvas-attached properties & parent elements (works without global THREE)
    const canvases = Array.isArray(canvasesList) ? canvasesList : findAllCanvases();
    const canvasProperties = ['__three_scene', '_scene', 'scene', '__scene', '__threeScene'];
    canvases.forEach((canvas) => {
      try {
        for (const prop of canvasProperties) {
          addFound(canvas[prop]);
        }
        let parent = canvas.parentElement;
        let depth = 0;
        while (parent && depth < 5) {
          for (const prop of canvasProperties) {
            addFound(parent[prop]);
          }
          parent = parent.parentElement;
          depth++;
        }
      } catch (e) { /* ignore */ }
    });

    // Check renderers, component trees, and shallow memory scan (all use isThreeScene, no global THREE required)
    const THREE = threeInstances.length > 0 ? threeInstances[0].THREE : null;
    console.log(`[3D Model Exporter] Checking ${canvases.length} canvas elements for Three.js contexts...`);

    canvases.forEach((canvas, index) => {
      try {
        // CRITICAL: DO NOT call getContext() - it breaks WebGL initialization!
        const hasContext = canvas.width > 0 && canvas.height > 0;

        if (hasContext) {
          const renderer = findRendererFromCanvas(canvas);

          if (renderer) {
            const sceneProperties = ['_scene', 'scene', '__scene', 'currentScene', 'activeScene'];
            for (const prop of sceneProperties) {
              addFound(renderer[prop]);
            }
            if (!detectedData.renderers.includes(renderer)) {
              detectedData.renderers.push(renderer);
            }
          }
        }
      } catch (e) {
        console.debug(`[3D Model Exporter] Error checking canvas ${index}:`, e);
      }
    });

    // Deep search in React/Vue/Angular component trees
    const componentScenes = findScenesInComponents();
    componentScenes.forEach(addFound);

    // Memory scanning for Scene instances
    if (scenes.length === 0) {
      const memoryScenes = scanMemoryForScenes(THREE);
      memoryScenes.forEach(addFound);
    }

    return scenes;
  }

  // Memory scan for orphaned scenes
  function scanMemoryForScenes() {
    const scenes = [];

    try {
      // Scan window object deeply
      function deepScan(obj, depth = 0, maxDepth = 3, visited = new WeakSet()) {
        if (depth > maxDepth || !obj || typeof obj !== 'object') return;
        if (visited.has(obj)) return;
        visited.add(obj);

        try {
          if (isThreeScene(obj)) {
            scenes.push(obj);
            return;
          }

          for (const key in obj) {
            try {
              deepScan(obj[key], depth + 1, maxDepth, visited);
            } catch (e) {}
          }
        } catch (e) {}
      }

      deepScan(window);
    } catch (e) {
      console.debug('[3D Model Exporter] Memory scan error:', e);
    }

    return scenes;
  }

  // Get scene bounds for verification
  function getSceneBounds(scene) {
    try {
      if (typeof THREE === 'undefined' || !THREE.Box3 || !THREE.Vector3) return null;
      const box = new THREE.Box3();
      scene.traverse(obj => {
        if (obj.geometry) {
          obj.geometry.computeBoundingBox();
          if (obj.geometry.boundingBox) {
            box.expandByObject(obj);
          }
        }
      });
      return {
        min: box.min,
        max: box.max,
        size: box.getSize(new THREE.Vector3())
      };
    } catch (e) {
      return null;
    }
  }

  // Try to find renderer from canvas element
  function findRendererFromCanvas(canvas) {
    // Check if renderer is attached to canvas
    if (canvas.__three_renderer) {
      return canvas.__three_renderer;
    }

    // Check parent elements
    let element = canvas;
    while (element) {
      if (element.__three_renderer) {
        return element.__three_renderer;
      }

      // Check for common property names
      if (element.renderer && element.renderer.domElement === canvas) {
        return element.renderer;
      }

      element = element.parentElement;
    }

    // Search WebGLRenderer instances in window
    for (const key in window) {
      try {
        const obj = window[key];
        if (obj && typeof obj === 'object' && obj.domElement === canvas &&
            (obj.isWebGLRenderer || obj.isWebGPURenderer || (typeof THREE !== 'undefined' && THREE.WebGLRenderer && obj instanceof THREE.WebGLRenderer))) {
          return obj;
        }
      } catch (e) {
        // Ignore
      }
    }

    return null;
  }
  
  // Find scenes in ALL component frameworks
  function findScenesInComponents() {
    const scenes = [];
    
    // React
    scenes.push(...findScenesInReactComponents());
    
    // Vue
    scenes.push(...findScenesInVueComponents());
    
    // Angular
    scenes.push(...findScenesInAngularComponents());
    
    return scenes;
  }
  
  // Find scenes in React/Vue component trees
  function findScenesInReactComponents() {
    const scenes = [];
    
    try {
      // Look for React Fiber nodes
      const allElements = document.querySelectorAll('*');
      
      allElements.forEach(element => {
        // React Fiber
        const fiberKey = Object.keys(element).find(key => key.startsWith('__reactFiber') || key.startsWith('__reactInternalInstance'));
        
        if (fiberKey) {
          const fiber = element[fiberKey];
          const scene = searchFiberForScene(fiber);
          if (scene) scenes.push(scene);
        }
        
        // Vue
        if (element.__vue__) {
          const scene = searchVueForScene(element.__vue__);
          if (scene) scenes.push(scene);
        }
      });
    } catch (e) {
      console.debug('[3D Model Exporter] Error searching component trees:', e);
    }
    
    return scenes;
  }
  
  // Find scenes in Vue components
  function findScenesInVueComponents() {
    const scenes = [];
    
    try {
      const allElements = document.querySelectorAll('*');
      
      allElements.forEach(element => {
        // Vue 2
        if (element.__vue__) {
          const scene = searchVueForScene(element.__vue__);
          if (scene) scenes.push(scene);
        }
        
        // Vue 3
        if (element.__vueParentComponent) {
          const scene = searchVue3ForScene(element.__vueParentComponent);
          if (scene) scenes.push(scene);
        }
      });
    } catch (e) {
      console.debug('[3D Model Exporter] Error searching Vue components:', e);
    }
    
    return scenes;
  }
  
  // Find scenes in Angular components
  function findScenesInAngularComponents() {
    const scenes = [];
    
    try {
      const allElements = document.querySelectorAll('*');
      
      allElements.forEach(element => {
        // Angular debug data
        if (element.__ngContext__) {
          const scene = searchAngularForScene(element.__ngContext__);
          if (scene) scenes.push(scene);
        }
      });
    } catch (e) {
      console.debug('[3D Model Exporter] Error searching Angular components:', e);
    }
    
    return scenes;
  }
  
  // Search Angular context for THREE.Scene
  function searchAngularForScene(context, depth = 0, maxDepth = 10) {
    if (!context || depth > maxDepth || typeof context !== 'object') return null;

    try {
      for (const key in context) {
        const val = context[key];
        if (isThreeScene(val)) {
          return val;
        }
        if (typeof val === 'object' && val !== null) {
          const scene = searchAngularForScene(val, depth + 1, maxDepth);
          if (scene) return scene;
        }
      }
    } catch (e) {}

    return null;
  }

  // Search Vue 3 component for THREE.Scene
  function searchVue3ForScene(component, depth = 0, maxDepth = 10) {
    if (!component || depth > maxDepth) return null;

    try {
      // Check props
      if (component.props) {
        for (const key in component.props) {
          const prop = component.props[key];
          if (isThreeScene(prop)) {
            return prop;
          }
        }
      }

      // Check data
      if (component.data) {
        for (const key in component.data) {
          const data = component.data[key];
          if (isThreeScene(data)) {
            return data;
          }
        }
      }

      // Check subTree
      if (component.subTree) {
        const scene = searchVue3ForScene(component.subTree, depth + 1, maxDepth);
        if (scene) return scene;
      }
    } catch (e) {}

    return null;
  }

  // Search React Fiber for THREE.Scene
  function searchFiberForScene(fiber, depth = 0, maxDepth = 10) {
    if (!fiber || depth > maxDepth) return null;

    try {
      // Check memoizedProps
      if (fiber.memoizedProps) {
        for (const key in fiber.memoizedProps) {
          const prop = fiber.memoizedProps[key];
          if (isThreeScene(prop)) {
            return prop;
          }
        }
      }

      // Check memoizedState
      if (fiber.memoizedState) {
        for (const key in fiber.memoizedState) {
          const state = fiber.memoizedState[key];
          if (isThreeScene(state)) {
            return state;
          }
        }
      }

      // Recurse to child and sibling
      const childScene = searchFiberForScene(fiber.child, depth + 1, maxDepth);
      if (childScene) return childScene;

      const siblingScene = searchFiberForScene(fiber.sibling, depth + 1, maxDepth);
      if (siblingScene) return siblingScene;
    } catch (e) {
      // Ignore
    }

    return null;
  }

  // Search Vue component for THREE.Scene
  function searchVueForScene(vm, depth = 0, maxDepth = 10) {
    if (!vm || depth > maxDepth) return null;

    try {
      // Check Vue instance properties
      for (const key in vm) {
        const prop = vm[key];
        if (isThreeScene(prop)) {
          return prop;
        }
      }

      // Check $data
      if (vm.$data) {
        for (const key in vm.$data) {
          const data = vm.$data[key];
          if (isThreeScene(data)) {
            return data;
          }
        }
      }

      // Recurse to children
      if (vm.$children) {
        for (const child of vm.$children) {
          const scene = searchVueForScene(child, depth + 1, maxDepth);
          if (scene) return scene;
        }
      }
    } catch (e) {
      // Ignore
    }

    return null;
  }
  
  // Count meshes in a scene (works both with global THREE and bundled/ESM Three.js)
  function countMeshes(scene) {
    let count = 0;
    scene.traverse((object) => {
      if (isThreeMesh(object)) {
        count++;
      }
    });
    return count;
  }
  
  // Check if scene has textures
  function hasTextures(scene) {
    let found = false;
    scene.traverse((object) => {
      if (object.material) {
        const materials = Array.isArray(object.material) ? object.material : [object.material];
        materials.forEach(mat => {
          if (mat.map || mat.normalMap || mat.roughnessMap || mat.metalnessMap) {
            found = true;
          }
        });
      }
    });
    return found;
  }
  
  // Check if scene has materials
  function hasMaterials(scene) {
    let found = false;
    scene.traverse((object) => {
      if (object.material) {
        found = true;
      }
    });
    return found;
  }
  
  // Export model in specified format
  async function exportModel(format, target) {
    console.log(`[3D Model Exporter] Exporting ${target} as ${format}`);
    
    let exportObject = null;
    
    // Determine what to export
    if (target.startsWith('scene-')) {
      const index = parseInt(target.split('-')[1]);
      exportObject = detectedData.scenes[index];
      
      if (!exportObject) {
        throw new Error('Scene not found');
      }
    } else if (target.startsWith('id:')) {
      const id = target.slice(3);
      const modelData = getAllCapturedModels().find(m => m.id === id);
      
      if (!modelData) {
        throw new Error('Model not found (reload the page and capture it again)');
      }
      
      // Hand back a blob: URL for the original file. The native createObjectURL
      // is used so this does not re-trigger the capture hook above.
      const blob = modelData.blob || (modelData.buffer
        ? new Blob([modelData.buffer], { type: modelData.type === 'gltf' ? 'model/gltf+json' : 'model/gltf-binary' })
        : null);
      if (!blob) {
        throw new Error('Model data not available for export');
      }
      return registerExportBlob(blob);
    } else {
      throw new Error('Invalid export target');
    }
    
    // Load exporters dynamically
    await loadExporters();
    
    // Export based on format
    let blob;
    
    if (format === 'glb' || format === 'gltf') {
      blob = await exportGLTF(exportObject, format === 'glb');
    } else if (format === 'obj') {
      blob = await exportOBJ(exportObject);
    } else {
      throw new Error('Unsupported format');
    }
    
    // Hand back a blob: URL the popup can download with the Save As dialog.
    return registerExportBlob(blob);
  }
  
  // Load Three.js exporters
  async function loadExporters() {
    if (window.GLTFExporter && window.OBJExporter) {
      return; // Already loaded
    }
    
    // Request exporter scripts from the content script (ISOLATED world) via
    // window.postMessage (cross-browser safe across Chrome and Firefox).
    return new Promise((resolve, reject) => {
      const requestId = `load-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
      const timer = setTimeout(() => {
        pendingExporterLoads.delete(requestId);
        reject(new Error('Timeout loading exporters'));
      }, 5000);

      pendingExporterLoads.set(requestId, { resolve, reject, timer });
      sendResponse(requestId, 'load-exporters', {});
    });
  }
  
  // Export as GLTF/GLB
  function exportGLTF(object, binary = true) {
    return new Promise((resolve, reject) => {
      const ExporterClass = window.GLTFExporter || (typeof THREE !== 'undefined' && THREE.GLTFExporter);
      if (!ExporterClass) {
        reject(new Error('GLTFExporter not available'));
        return;
      }

      const exporter = new ExporterClass();

      exporter.parse(
        object,
        (result) => {
          if (binary) {
            resolve(new Blob([result], { type: 'application/octet-stream' }));
          } else {
            const json = JSON.stringify(result, null, 2);
            resolve(new Blob([json], { type: 'application/json' }));
          }
        },
        (error) => {
          reject(new Error('GLTF export failed: ' + error.message));
        },
        { binary }
      );
    });
  }

  // Export as OBJ
  function exportOBJ(object) {
    return new Promise((resolve, reject) => {
      const ExporterClass = window.OBJExporter || (typeof THREE !== 'undefined' && THREE.OBJExporter);
      if (!ExporterClass) {
        reject(new Error('OBJExporter not available'));
        return;
      }

      try {
        const exporter = new ExporterClass();
        const result = exporter.parse(object);
        resolve(new Blob([result], { type: 'text/plain' }));
      } catch (error) {
        reject(new Error('OBJ export failed: ' + error.message));
      }
    });
  }

  // Hook into Three.js official devtools API (non-invasive approach)
  // Three.js dispatches CustomEvents where the payload is in `event.detail`
  // (e.g. `new CustomEvent('observe', { detail: rendererOrScene })`).
  function hookThreeJS() {
    if (!window.__THREE_DEVTOOLS__ || !window.__THREE_DEVTOOLS__.__meshgrabInstalled) {
      const existingDevtools = window.__THREE_DEVTOOLS__;
      const devtoolsProxy = {
        __meshgrabInstalled: true,
        revision: (existingDevtools && existingDevtools.revision) || 'unknown',
        dispatchEvent: function(event) {
          try {
            if (event && event.type === 'register') {
              const rev = (event.detail && event.detail.revision) || event.revision || 'unknown';
              console.log(`[3D Model Exporter] Three.js detected via devtools API: r${rev}`);
              devtoolsProxy.revision = rev;
            } else if (event && event.type === 'observe') {
              const target = event.detail || event.object;
              if (target && typeof target === 'object') {
                if (target.isWebGLRenderer || target.isWebGPURenderer || typeof target.render === 'function') {
                  console.log('[3D Model Exporter] Renderer detected via devtools API');
                  hookRendererInstance(target);
                } else if (isThreeScene(target)) {
                  console.log('[3D Model Exporter] Scene detected via devtools API');
                  recordDevtoolsScene(target);
                }
              }
            }
          } catch (e) { /* ignore */ }

          if (existingDevtools && typeof existingDevtools.dispatchEvent === 'function') {
            try {
              existingDevtools.dispatchEvent(event);
            } catch (e) { /* ignore */ }
          }
        }
      };

      window.__THREE_DEVTOOLS__ = devtoolsProxy;
    }

    if (typeof THREE !== 'undefined' && window.THREE) {
      console.log('[3D Model Exporter] Three.js already loaded (passive detection)');
    } else if (threeJSRetries++ < 20) {
      setTimeout(hookThreeJS, 500);
    }
  }
  
  // Intercept network requests to capture loaded models
  function interceptNetworkRequests() {
    console.log('[3D Model Exporter] Â­ÅŸÃ®Ã‰ Setting up network interception...');
    
    // Intercept fetch
    const originalFetch = window.fetch;
    window.fetch = async function(...args) {
      const url = typeof args[0] === 'string' ? args[0] : args[0].url;
      
      // Log ALL requests to see what's being loaded
      if (url && (url.includes('glb') || url.includes('gltf') || url.includes('model') || url.includes('3d'))) {
        console.log('[3D Model Exporter] Â­ÅŸÃ¶Ä± Fetch detected:', url);
      }
      
      const response = await originalFetch.apply(this, args);
      
      // Check if this is a 3D model file
      if (isModelFile(url)) {
        console.log('[3D Model Exporter] MODEL FILE DETECTED:', url);
        if (response.type === 'opaque') {
          // Cross-origin response without CORS headers - the body cannot be read.
          corsBlockedCount++;
          console.warn('[3D Model Exporter] Opaque (CORS-restricted) model response, cannot read body:', url);
        } else {
          try {
            const buffer = await response.clone().arrayBuffer();
            if (isGLBBuffer(buffer) || getModelType(url) === 'gltf') {
              storeCapturedModel({ buffer, source: 'fetch', url, type: getModelType(url) });
            }
          } catch (e) {
            corsBlockedCount++;
            console.error('[3D Model Exporter] Failed to read model response (possibly CORS):', url, e);
          }
        }
      }
      
      return response;
    };
    
    // Intercept XMLHttpRequest
    const originalOpen = XMLHttpRequest.prototype.open;
    const originalSend = XMLHttpRequest.prototype.send;
    
    XMLHttpRequest.prototype.open = function(method, url, ...rest) {
      this._meshgrab_url = url;
      
      // Log ALL XHR requests
      if (url && (url.includes('glb') || url.includes('gltf') || url.includes('model') || url.includes('3d'))) {
        console.log('[3D Model Exporter] Â­ÅŸÃ¶Ä± XHR detected:', url);
      }
      
      return originalOpen.apply(this, [method, url, ...rest]);
    };
    
    XMLHttpRequest.prototype.send = function(...args) {
      if (isModelFile(this._meshgrab_url)) {
        console.log('[3D Model Exporter] XHR MODEL FILE:', this._meshgrab_url);
        this.addEventListener('load', function() {
          if (this.status === 200) {
            try {
              const url = this._meshgrab_url;
              const type = getModelType(url);
              if (this.response instanceof Blob) {
                storeCapturedModel({ blob: this.response, size: this.response.size, source: 'xhr', url, type });
              } else if (this.response instanceof ArrayBuffer) {
                if (isGLBBuffer(this.response) || type === 'gltf') {
                  storeCapturedModel({ buffer: this.response, source: 'xhr', url, type });
                }
              } else if (this.response == null) {
                // Body is not accessible (CORS-restricted response).
                corsBlockedCount++;
                console.warn('[3D Model Exporter] XHR model response unreadable (possibly CORS):', url);
              }
            } catch (e) {
              corsBlockedCount++;
              console.error('[3D Model Exporter] Failed to read XHR model response:', e);
            }
          }
        });
      }
      return originalSend.apply(this, args);
    };
    
    console.log('[3D Model Exporter] Ã”Â£Ã  Network interception active');
  }
  
  // Check if URL is a model file - EXPANDED LIST
  function isModelFile(url) {
    if (!url) return false;
    const lowerUrl = url.toLowerCase();
    return lowerUrl.endsWith('.glb') || 
           lowerUrl.endsWith('.gltf') || 
           lowerUrl.endsWith('.obj') ||
           lowerUrl.endsWith('.fbx') ||
           lowerUrl.endsWith('.dae') ||
           lowerUrl.endsWith('.stl') ||
           lowerUrl.endsWith('.ply') ||
           lowerUrl.endsWith('.3ds') ||
           lowerUrl.includes('.glb?') ||
           lowerUrl.includes('.gltf?') ||
           lowerUrl.includes('/models/') ||
           lowerUrl.includes('/assets/') ||
           lowerUrl.includes('/3d/') ||
           lowerUrl.includes('meshy') && lowerUrl.includes('.glb') ||
           lowerUrl.includes('meshy') && lowerUrl.includes('.gltf') ||
           (lowerUrl.includes('3d') && (lowerUrl.includes('.bin') || lowerUrl.includes('.buffer')));
  }
  
  // Monitor DOM for dynamically added canvases
  function observeDOMChanges() {
    try {
      const observer = new MutationObserver((mutations) => {
        for (const mutation of mutations) {
          // Check for added nodes
          for (const node of mutation.addedNodes) {
            if (node.nodeName === 'CANVAS') {
              console.log('[3D Model Exporter] Â­ÅŸÃ¥Ã² New canvas detected dynamically');
              detectedData.canvases.push(node);
            }
            
            // Check for added iframes
            if (node.nodeName === 'IFRAME') {
              console.log('[3D Model Exporter] Â­ÅŸÃ¥Ã² New iframe detected');
              setTimeout(() => {
                try {
                  const iframeDoc = node.contentDocument || node.contentWindow?.document;
                  if (iframeDoc) {
                    const canvases = iframeDoc.querySelectorAll('canvas');
                    canvases.forEach(c => detectedData.nestedCanvases.push({ type: 'iframe', canvas: c }));
                  }
                } catch (e) {
                  console.debug('[3D Model Exporter] Cross-origin iframe');
                }
              }, 1000);
            }
          }
        }
      });
      
      const targetNode = document.body || document.documentElement;
      if (targetNode) {
        observer.observe(targetNode, {
          childList: true,
          subtree: true
        });
      }
      
      console.log('[3D Model Exporter] Ã”Â£Ã´ DOM observer active');
    } catch (e) {
      console.error('[3D Model Exporter] Failed to setup DOM observer:', e);
    }
  }
  
  // Break iframe sandbox restrictions
  function breakIframeSandbox() {
    try {
      // If we're in an iframe, try to access parent
      if (window.self !== window.top) {
        console.log('[3D Model Exporter] Â­ÅŸÃ´Ä Running inside iframe');
        
        try {
          // Try to access parent window
          if (window.parent.THREE) {
            console.log('[3D Model Exporter] Ã”Â£Ã´ Found THREE.js in parent window');
          }
        } catch (e) {
          console.log('[3D Model Exporter] Ã”ÃœÃ¡Â´Â©Ã… Cross-origin iframe restriction');
        }
      }
    } catch (e) {
      console.debug('[3D Model Exporter] Iframe check error:', e);
    }
  }
  
  // Get model type from URL
  function getModelType(url) {
    if (!url) return 'unknown';
    const lowerUrl = url.toLowerCase();
    if (lowerUrl.includes('.glb')) return 'glb';
    if (lowerUrl.includes('.gltf')) return 'gltf';
    if (lowerUrl.includes('.obj')) return 'obj';
    if (lowerUrl.includes('.fbx')) return 'fbx';
    return 'unknown';
  }
  
  console.log('[3D Model Exporter] Inject script ready');
})();
