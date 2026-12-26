// Inject script - runs in MAIN world context with access to page's Three.js

(function() {
  'use strict';
  
  console.log('[3D Model Exporter v1.0.9] Inject script initializing...');
  
  // ========================================
  // MESHY.AI WORKER HOOKING (Priority #1)
  // ========================================
  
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
      id: 'cap-' + (++captureSeq),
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

  // GLB files start with the ASCII magic "glTF".
  function isGLBBuffer(buffer) {
    try {
      if (!buffer || buffer.byteLength < 4) return false;
      const view = new Uint8Array(buffer, 0, 4);
      return view[0] === 0x67 && view[1] === 0x6c && view[2] === 0x54 && view[3] === 0x46;
    } catch (e) {
      return false;
    }
  }

  // Convert raw bytes / a Blob into a data: URL (string). Using a data URL is
  // important: a blob: URL created here belongs to the page origin and cannot
  // be downloaded from the extension popup.
  function bufferToDataURL(buffer, type) {
    const bytes = new Uint8Array(buffer);
    let binary = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    const mime = type === 'gltf' ? 'model/gltf+json' : 'model/gltf-binary';
    return 'data:' + mime + ';base64,' + btoa(binary);
  }

  function blobToDataURL(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(reader.error || new Error('Failed to read blob'));
      reader.readAsDataURL(blob);
    });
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
              if (data instanceof ArrayBuffer) {
                if (isGLBBuffer(data)) {
                  storeCapturedModel({ buffer: data.slice(0), source: 'worker-decrypt' });
                }
              } else if (data && typeof data === 'object') {
                for (const key in data) {
                  const val = data[key];
                  if (val instanceof ArrayBuffer && isGLBBuffer(val)) {
                    storeCapturedModel({ buffer: val.slice(0), source: 'worker-nested' });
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
            enumerable: true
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
  (function installObjectURLHook() {
    try {
      const originalCreateObjectURL = URL.createObjectURL;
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
        return originalCreateObjectURL.call(this, blob);
      };
      console.log('[3D Model Exporter] ✅ createObjectURL hook installed');
    } catch (e) {
      console.error('[3D Model Exporter] createObjectURL hook failed:', e);
    }
  })();
  
  // Listen for download requests
  window.addEventListener('message', (event) => {
    if (event.data && event.data.type === 'DOWNLOAD_MODEL') {
      const modelId = event.data.modelId;
      const model = loadedModels.find(m => m.id === modelId);
      
      if (model) {
        console.log('[Meshy:CAPTURE] Download request for model:', modelId);
        
        // Send ArrayBuffer back
        window.postMessage({
          type: 'MODEL_DATA',
          modelId: modelId,
          buffer: model.buffer,
          filename: model.filename
        }, '*');
        
        console.log('[Meshy:CAPTURE] ✅ MODEL_DATA posted to window');
      } else {
        console.error('[Meshy:CAPTURE] ❌ Model not found:', modelId);
      }
    } else if (event.data && event.data.type === 'GET_MODELS') {
      // Send model list
      window.postMessage({
        type: 'MODELS_LIST',
        models: loadedModels.map(metaOf)
      }, '*');
    }
  });
  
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
  
  // Anti-detection bypass flags
  let bypassActive = false;
  
  // Hook into fetch and XMLHttpRequest to capture model loads (Priority #1)
  interceptNetworkRequests();
  
  // Disable anti-debugging measures (WebGL Safe Mode)
  disableAntiDebugProtection();
  
  // Hook into Three.js if available
  hookThreeJS();
  
  // Monitor for dynamically added canvases
  observeDOMChanges();
  
  // Break out of iframe sandboxing if needed
  breakIframeSandbox();
  
  // Listen for requests from content script
  window.addEventListener('meshgrab-request', async (event) => {
    const { action, requestId, format, target } = event.detail;
    
    try {
      if (action === 'scan') {
        const data = await scanPage();
        sendResponse(requestId, 'scanResponse', { data });
      } else if (action === 'export') {
        const downloadUrl = await exportModel(format, target);
        sendResponse(requestId, 'exportResponse', { downloadUrl });
      }
    } catch (error) {
      console.error('[3D Model Exporter] Error:', error);
      sendResponse(requestId, action + 'Response', { error: error.message });
    }
  });
  
  // Send response back to content script
  function sendResponse(requestId, action, data) {
    window.dispatchEvent(new CustomEvent('meshgrab-response', {
      detail: { requestId, action, ...data }
    }));
  }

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
  
  // Scan page for Three.js content - ENHANCED VERSION
  async function scanPage() {
    console.log('[3D Model Exporter] Â­ÅŸÃ¶Ä± Deep scanning page...');
    
    detectedData.scenes = [];
    detectedData.renderers = [];
    detectedData.canvases = [];
    detectedData.nestedCanvases = [];
    detectedData.shadowRoots = [];
    
    // Find ALL canvas elements including nested ones
    const canvases = findAllCanvases();
    detectedData.canvases = canvases;
    
    console.log(`[3D Model Exporter] Found ${canvases.length} canvas elements (including nested)`);
    
    // Ã”Â£Â¿ NEW: Check for React Three Fiber by scanning canvas elements
    console.log('[3D Model Exporter] Â­ÅŸÃ¶Ä± Checking for React Three Fiber...');
    const r3fScenes = findReactThreeFiberScenes(canvases);
    if (r3fScenes.length > 0) {
      console.log(`[3D Model Exporter] Ã”Â£Ã´ Found ${r3fScenes.length} React Three Fiber scenes!`);
      detectedData.scenes.push(...r3fScenes);
    }
    
    // Check if Three.js is available in any scope
    const threeInstances = findAllThreeJSInstances();
    
    if (threeInstances.length === 0 && r3fScenes.length === 0) {
      console.log('[3D Model Exporter] Three.js not detected in any scope');
      
      // Still return captured models from network
      return {
        canvasCount: canvases.length,
        scenes: [],
        models: loadedModels.map(metaOf),
        totalMeshes: 0,
        networkModels: loadedModels.length,
        sceneGraphAvailable: false,
        warnings: buildScanWarnings(false)
      };
    }
    
    console.log(`[3D Model Exporter] Ã”Â£Ã´ Three.js detected in ${threeInstances.length} scope(s)!`);
    
    // Try to find scenes in ALL locations (if not already found by R3F)
    if (r3fScenes.length === 0) {
      const scenes = findThreeJSScenes();
      detectedData.scenes.push(...scenes);
    }
    
    // Analyze each scene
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
    
    console.log(`[3D Model Exporter] Ã”Â£Ã´ Found ${detectedData.scenes.length} scenes with ${totalMeshes} total meshes`);
    console.log(`[3D Model Exporter] Ã”Â£Ã´ Captured ${loadedModels.length} models from network`);
    
    const hasSceneGraph = detectedData.scenes.length > 0;
    return {
      canvasCount: canvases.length,
      scenes: sceneData,
      models: loadedModels.map(metaOf),
      totalMeshes,
      networkModels: loadedModels.length,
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
  
  // Ã”Â£Â¿ NEW: MeshySec's method - Find scene via React Fiber graph search
  function findSceneViaMeshySecMethod() {
    console.log('[3D Model Exporter] Â­ÅŸÃ¶Ä± Starting MeshySec React Fiber graph search...');
    
    const roots = [];
    const canvas = document.querySelector('canvas');
    
    if (!canvas) {
      console.log('[3D Model Exporter] Ã”ÃœÃ¡Â´Â©Ã… No canvas found');
      return null;
    }
    
    // Get React Fiber from canvas
    for (const k of Object.keys(canvas)) {
      if (k.startsWith('__react')) {
        try { 
          roots.push(canvas[k]); 
          console.log(`[3D Model Exporter] Ã”Â£Ã´ Found React key on canvas: ${k}`);
        } catch { /* ignore */ }
      }
    }
    
    // Get React Fiber from parent elements
    let node = canvas.parentElement;
    for (let i = 0; i < 12 && node; i++, node = node.parentElement) {
      for (const k of Object.keys(node)) {
        if (k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$')) {
          try { 
            roots.push(node[k]); 
            console.log(`[3D Model Exporter] Ã”Â£Ã´ Found React Fiber on parent ${i}: ${k}`);
          } catch { /* ignore */ }
        }
      }
    }
    
    console.log(`[3D Model Exporter] Â­ÅŸÃ¶Ä± Searching ${roots.length} React Fiber roots...`);
    
    if (roots.length === 0) {
      console.log('[3D Model Exporter] Ã”ÃœÃ¡Â´Â©Ã… No React Fiber roots found');
      return null;
    }
    
    // BFS search through React Fiber tree
    const scene = searchReactFiberForScene(roots);
    
    if (scene) {
      console.log('[3D Model Exporter] Ã”Â£Ã Ã”Â£Ã Ã”Â£Ã  Scene found via React Fiber search!');
      return scene;
    }
    
    console.log('[3D Model Exporter] Ã”ÃœÃ¡Â´Â©Ã… No scene found in React Fiber tree');
    return null;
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
      
      if (ty !== 'object') continue;
      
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
    
    // Check for bundled Three.js in modules
    if (typeof window.__THREE__ !== 'undefined') {
      instances.push({ scope: 'window.__THREE__', THREE: window.__THREE__ });
    }
    
    // Ã”Â£Â¿ NEW: Check React Three Fiber (R3F)
    // React Three Fiber stores scenes in React Fiber tree
    if (typeof window.__THREE_DEVTOOLS__ !== 'undefined' && detectedData.scenes.length > 0) {
      console.log('[3D Model Exporter] Ã”Â£Ã´ React Three Fiber scenes detected via devtools API');
    }
    
    return instances;
  }
  
  // Find Three.js scenes in the page - ENHANCED WITH MESHYSEC METHOD
  function findThreeJSScenes() {
    const scenes = [];
    const foundScenes = new Set(); // Track unique scenes
    
    // Ã”Â£Â¿ METHOD 1: MeshySec's React Fiber Graph Search (PRIORITY!)
    console.log('[3D Model Exporter] Â­ÅŸÃ¶Ä± Method 1: MeshySec React Fiber search...');
    const meshyScene = findSceneViaMeshySecMethod();
    if (meshyScene && !foundScenes.has(meshyScene)) {
      scenes.push(meshyScene);
      foundScenes.add(meshyScene);
      console.log('[3D Model Exporter] Ã”Â£Ã Ã”Â£Ã Ã”Â£Ã  FOUND scene via MeshySec method!');
    }
    
    if (scenes.length > 0) {
      console.log(`[3D Model Exporter] Ã”Â£Ã´ Total scenes found: ${scenes.length}`);
      return scenes; // Return early if found
    }
    
    // Get all Three.js instances
    const threeInstances = findAllThreeJSInstances();
    
    if (threeInstances.length === 0) {
      console.log('[3D Model Exporter] No Three.js instance found');
      return scenes;
    }
    
    const THREE = threeInstances[0].THREE; // Use first instance
    
    // Method 2: Check common global variables (EXPANDED LIST)
    const commonNames = [
      'scene', 'mainScene', 'threeScene', 'Scene', 'app', 'viewer',
      'sceneManager', 'canvas3d', 'model', 'modelViewer', 'renderer',
      'webgl', 'gl', 'three', 'engine', 'world', 'stage', 'composer',
      '__scene', '_scene', 'activeScene', 'currentScene'
    ];
    
    for (const name of commonNames) {
      try {
        if (window[name]) {
          // Direct scene
          if (window[name] instanceof THREE.Scene && !foundScenes.has(window[name])) {
            scenes.push(window[name]);
            foundScenes.add(window[name]);
            console.log(`[3D Model Exporter] Ã”Â£Ã´ Found scene in window.${name}`);
          }
          
          // Scene in object property
          if (window[name].scene instanceof THREE.Scene && !foundScenes.has(window[name].scene)) {
            scenes.push(window[name].scene);
            foundScenes.add(window[name].scene);
            console.log(`[3D Model Exporter] Ã”Â£Ã´ Found scene in window.${name}.scene`);
          }
          
          // Scene in nested property
          if (window[name].renderer?.scene instanceof THREE.Scene && !foundScenes.has(window[name].renderer.scene)) {
            scenes.push(window[name].renderer.scene);
            foundScenes.add(window[name].renderer.scene);
            console.log(`[3D Model Exporter] Ã”Â£Ã´ Found scene in window.${name}.renderer.scene`);
          }
        }
      } catch (e) {
        // Ignore
      }
    }
    
    // Method 2: Deep search through ALL window properties
    console.log('[3D Model Exporter] Â­ÅŸÃ¶Ã„ Deep scanning window properties...');
    for (const key in window) {
      try {
        const obj = window[key];
        if (!obj || typeof obj !== 'object') continue;
        
        // Check if it's a Scene
        if (obj instanceof THREE.Scene && !foundScenes.has(obj)) {
          scenes.push(obj);
          foundScenes.add(obj);
          console.log(`[3D Model Exporter] Ã”Â£Ã´ Found scene in window.${key}`);
        }
        
        // Check nested properties
        for (const prop in obj) {
          try {
            if (obj[prop] instanceof THREE.Scene && !foundScenes.has(obj[prop])) {
              scenes.push(obj[prop]);
              foundScenes.add(obj[prop]);
              console.log(`[3D Model Exporter] Ã”Â£Ã´ Found scene in window.${key}.${prop}`);
            }
          } catch (e) {
            // Ignore
          }
        }
      } catch (e) {
        // Ignore access errors
      }
    }
    
    // Method 3: Extract from ALL Canvas elements (including nested)
    const canvases = findAllCanvases();
    console.log(`[3D Model Exporter] Â­ÅŸÃ¶Ã„ Checking ${canvases.length} canvas elements for Three.js contexts...`);
    
    canvases.forEach((canvas, index) => {
      try {
        // Ã”ÃœÃ¡Â´Â©Ã… CRITICAL: DO NOT call getContext() - it breaks WebGL initialization!
        // Instead, check if the canvas already has a context assigned
        // See: https://github.com/3Dparallax/insight/issues/122
        
        // Check if canvas already has a WebGL context (without creating one)
        const hasContext = canvas.width > 0 && canvas.height > 0;
        
        if (hasContext) {
          console.log(`[3D Model Exporter] Canvas ${index} detected (passive check)`);
          
          // Try MULTIPLE methods to find renderer (without touching WebGL context)
          const renderer = findRendererFromCanvas(canvas);
          
          if (renderer) {
            console.log(`[3D Model Exporter] Ã”Â£Ã´ Found THREE.WebGLRenderer on canvas ${index}`);
            
            // Extract scene from renderer - try ALL possible properties
            const sceneProperties = ['_scene', 'scene', '__scene', 'currentScene', 'activeScene'];
            
            for (const prop of sceneProperties) {
              if (renderer[prop] instanceof THREE.Scene && !foundScenes.has(renderer[prop])) {
                scenes.push(renderer[prop]);
                foundScenes.add(renderer[prop]);
                console.log(`[3D Model Exporter] Ã”Â£Ã´ Extracted scene from renderer.${prop}`);
              }
            }
            
            // Store renderer for later use
            if (!detectedData.renderers.includes(renderer)) {
              detectedData.renderers.push(renderer);
            }
          }
          
          // Check canvas attached properties
          const canvasProperties = ['__three_scene', '_scene', 'scene', '__scene', '__threeScene'];
          
          for (const prop of canvasProperties) {
            if (canvas[prop] instanceof THREE.Scene && !foundScenes.has(canvas[prop])) {
              scenes.push(canvas[prop]);
              foundScenes.add(canvas[prop]);
              console.log(`[3D Model Exporter] Ã”Â£Ã´ Found scene attached to canvas.${prop}`);
            }
          }
          
          // Check parent elements
          let parent = canvas.parentElement;
          let depth = 0;
          while (parent && depth < 5) {
            for (const prop of canvasProperties) {
              if (parent[prop] instanceof THREE.Scene && !foundScenes.has(parent[prop])) {
                scenes.push(parent[prop]);
                foundScenes.add(parent[prop]);
                console.log(`[3D Model Exporter] Ã”Â£Ã´ Found scene in parent element`);
              }
            }
            parent = parent.parentElement;
            depth++;
          }
        }
      } catch (e) {
        console.debug(`[3D Model Exporter] Error checking canvas ${index}:`, e);
      }
    });
    
    // Method 4: Deep search in React/Vue/Angular component trees
    const componentScenes = findScenesInComponents();
    componentScenes.forEach(scene => {
      if (!foundScenes.has(scene)) {
        scenes.push(scene);
        foundScenes.add(scene);
        console.log(`[3D Model Exporter] Ã”Â£Ã´ Found scene in component tree`);
      }
    });
    
    // Method 5: Memory scanning for Scene instances (aggressive)
    console.log('[3D Model Exporter] Â­ÅŸÃ¶Ã„ Memory scanning for orphaned scenes...');
    const memoryScenes = scanMemoryForScenes(THREE);
    memoryScenes.forEach(scene => {
      if (!foundScenes.has(scene)) {
        scenes.push(scene);
        foundScenes.add(scene);
        console.log(`[3D Model Exporter] Ã”Â£Ã´ Found orphaned scene in memory`);
      }
    });
    
    return scenes;
  }
  
  // Ã”Ã˜Ã® REMOVED: extractRendererFromWebGL() - Breaks WebGL by calling getContext()
  // This function was causing "WebGL unavailable" errors on Meshy.ai
  // See: https://github.com/3Dparallax/insight/issues/122
  // 
  // function extractRendererFromWebGL(canvas, ctx) {
  //   // DO NOT call getContext() - it locks the canvas to that context type
  //   // and prevents the page from getting its own context!
  // }
  
  // Memory scan for orphaned scenes
  function scanMemoryForScenes(THREE) {
    const scenes = [];
    
    try {
      // Scan window object deeply
      function deepScan(obj, depth = 0, maxDepth = 3, visited = new WeakSet()) {
        if (depth > maxDepth || !obj || typeof obj !== 'object') return;
        if (visited.has(obj)) return;
        visited.add(obj);
        
        try {
          if (obj instanceof THREE.Scene) {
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
    
    // Search all THREE.WebGLRenderer instances in window
    for (const key in window) {
      try {
        const obj = window[key];
        if (obj && obj instanceof THREE.WebGLRenderer && obj.domElement === canvas) {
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
      const THREE = window.THREE;
      if (!THREE) return null;
      
      for (const key in context) {
        const val = context[key];
        if (val && val instanceof THREE.Scene) {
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
      const THREE = window.THREE;
      if (!THREE) return null;
      
      // Check props
      if (component.props) {
        for (const key in component.props) {
          const prop = component.props[key];
          if (prop && prop instanceof THREE.Scene) {
            return prop;
          }
        }
      }
      
      // Check data
      if (component.data) {
        for (const key in component.data) {
          const data = component.data[key];
          if (data && data instanceof THREE.Scene) {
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
          if (prop && prop instanceof THREE.Scene) {
            return prop;
          }
        }
      }
      
      // Check memoizedState
      if (fiber.memoizedState) {
        for (const key in fiber.memoizedState) {
          const state = fiber.memoizedState[key];
          if (state && state instanceof THREE.Scene) {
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
        if (prop && prop instanceof THREE.Scene) {
          return prop;
        }
      }
      
      // Check $data
      if (vm.$data) {
        for (const key in vm.$data) {
          const data = vm.$data[key];
          if (data && data instanceof THREE.Scene) {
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
  
  // Count meshes in a scene
  function countMeshes(scene) {
    let count = 0;
    scene.traverse((object) => {
      if (object instanceof THREE.Mesh) {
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
    } else if (target.startsWith('model-')) {
      const index = parseInt(target.split('-')[1]);
      const modelData = loadedModels[index];
      
      if (!modelData) {
        throw new Error('Model not found');
      }
      
      // We keep the original bytes, so hand back a data: URL the popup can
      // download. A blob: URL created here belongs to the page origin and
      // cannot be downloaded from the extension popup.
      if (modelData.buffer) {
        return bufferToDataURL(modelData.buffer, modelData.type);
      }
      if (modelData.blob) {
        return await blobToDataURL(modelData.blob);
      }

      throw new Error('Model data not available for export');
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
    
    // Hand back a data: URL (blob: URLs are not downloadable from the popup).
    return await blobToDataURL(blob);
  }
  
  // Load Three.js exporters
  async function loadExporters() {
    if (window.GLTFExporter && window.OBJExporter) {
      return; // Already loaded
    }
    
    // Request exporter scripts from content script
    return new Promise((resolve, reject) => {
      const requestId = `load-${Date.now()}`;
      
      const responseHandler = (event) => {
        if (event.detail.requestId === requestId && event.detail.action === 'exportersLoaded') {
          window.removeEventListener('meshgrab-exporters', responseHandler);
          
          if (event.detail.error) {
            reject(new Error(event.detail.error));
          } else {
            console.log('[3D Model Exporter] Exporters loaded');
            resolve();
          }
        }
      };
      
      window.addEventListener('meshgrab-exporters', responseHandler);
      
      // Request exporters
      window.dispatchEvent(new CustomEvent('meshgrab-load-exporters', {
        detail: { requestId }
      }));
      
      // Timeout after 5 seconds
      setTimeout(() => {
        window.removeEventListener('meshgrab-exporters', responseHandler);
        reject(new Error('Timeout loading exporters'));
      }, 5000);
    });
  }
  
  // Export as GLTF/GLB
  function exportGLTF(object, binary = true) {
    return new Promise((resolve, reject) => {
      if (!window.GLTFExporter) {
        reject(new Error('GLTFExporter not available'));
        return;
      }
      
      const exporter = new THREE.GLTFExporter();
      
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
      if (!window.OBJExporter) {
        reject(new Error('OBJExporter not available'));
        return;
      }
      
      try {
        const exporter = new THREE.OBJExporter();
        const result = exporter.parse(object);
        resolve(new Blob([result], { type: 'text/plain' }));
      } catch (error) {
        reject(new Error('OBJ export failed: ' + error.message));
      }
    });
  }
  
  // Hook into Three.js constructor to track scenes
  function hookThreeJS() {
    // Use Three.js official devtools API (non-invasive approach)
    // See: https://github.com/mrdoob/three.js/blob/dev/devtools/README.md
    
    // Set up devtools flag - Three.js will detect this and send us data
    window.__THREE_DEVTOOLS__ = {
      revision: 'unknown',
      dispatchEvent: function(event) {
        if (event.type === 'register') {
          console.log(`[3D Model Exporter] Ã”Â£Ã´ Three.js detected: r${event.revision}`);
          window.__THREE_DEVTOOLS__.revision = event.revision;
        } else if (event.type === 'observe') {
          // Three.js is sending us objects (renderers, scenes, etc.)
          if (event.object) {
            if (event.object.isWebGLRenderer || event.object.isWebGPURenderer) {
              console.log('[3D Model Exporter] Ã”Â£Ã´ Renderer detected via devtools API');
              detectedData.renderers.push(event.object);
            } else if (event.object.isScene) {
              console.log('[3D Model Exporter] Ã”Â£Ã´ Scene detected via devtools API');
              if (!detectedData.scenes.includes(event.object)) {
                detectedData.scenes.push(event.object);
              }
            }
          }
        }
      }
    };
    
    // If Three.js is already loaded, it won't trigger register event
    // So we also do passive detection as backup
    if (typeof THREE !== 'undefined' && window.THREE) {
      console.log('[3D Model Exporter] Ã”Â£Ã´ Three.js already loaded (passive detection)');
      // Don't hook or modify - just note it's available
    } else {
      // Three.js not loaded yet, try again later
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
  
  // Disable anti-debugging protection
  function disableAntiDebugProtection() {
    try {
      console.log('[3D Model Exporter] Â­ÅŸÃ¸Ã­Â´Â©Ã… Disabling anti-debug protections...');
      
      // 1. Disable debugger statements
      const originalFunction = Function;
      window.Function = function(...args) {
        const code = args[args.length - 1] || '';
        if (typeof code === 'string' && code.includes('debugger')) {
          console.log('[3D Model Exporter] Ã”Â£Ã´ Blocked debugger statement');
          return originalFunction(...args.slice(0, -1), '');
        }
        return originalFunction(...args);
      };
      
      // 2. Disable console.clear() attempts
      const originalClear = console.clear;
      console.clear = function() {
        console.log('[3D Model Exporter] Ã”Â£Ã´ Blocked console.clear()');
        // Don't actually clear
      };
      
      // 3. Disable DevTools detection
      let devtoolsOpen = false;
      const element = new Image();
      Object.defineProperty(element, 'id', {
        get: function() {
          devtoolsOpen = true;
          return 'devtools';
        }
      });
      
      // Override common devtools detection methods
      window.__defineGetter__('devtools', () => false);
      
      // 4. Disable Object.freeze on important objects
      const originalFreeze = Object.freeze;
      Object.freeze = function(obj) {
        // Don't freeze our stuff
        if (obj === window || obj === window.fetch || obj === XMLHttpRequest.prototype) {
          console.log('[3D Model Exporter] Ã”Â£Ã´ Prevented Object.freeze on critical object');
          return obj;
        }
        return originalFreeze(obj);
      };
      
      // 5. Disable Object.seal
      const originalSeal = Object.seal;
      Object.seal = function(obj) {
        if (obj === window || obj === window.fetch || obj === XMLHttpRequest.prototype) {
          console.log('[3D Model Exporter] Ã”Â£Ã´ Prevented Object.seal on critical object');
          return obj;
        }
        return originalSeal(obj);
      };
      
      // 6. Timing-based detection prevention REMOVED
      // NOTE: Date.now() override breaks WebGL performance timing!
      // WebGL uses performance.now() and requestAnimationFrame timing
      // Overriding Date.now() causes WebGL initialization failures
      // SOLUTION: Don't override time-related functions for WebGL compatibility
      
      // 7. Disable Function.toString checks
      const originalToString = Function.prototype.toString;
      Function.prototype.toString = function() {
        if (this === window.fetch || this === XMLHttpRequest.prototype.open) {
          // Return clean version without our modifications
          return 'function fetch() { [native code] }';
        }
        return originalToString.call(this);
      };
      
      // 8. Canvas fingerprinting prevention REMOVED
      // NOTE: HTMLCanvasElement.prototype.getContext override breaks WebGL!
      // Modifying getContext() interferes with WebGL context creation
      // SOLUTION: Don't override getContext - let WebGL work naturally
      
      bypassActive = true;
      console.log('[3D Model Exporter] Ã”Â£Ã´ Anti-debug bypass active (WebGL Safe Mode)');
      
    } catch (e) {
      console.error('[3D Model Exporter] Failed to disable protections:', e);
    }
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
      
      observer.observe(document.body, {
        childList: true,
        subtree: true
      });
      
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
