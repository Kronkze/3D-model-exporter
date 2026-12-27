// Cross-platform, cross-browser build script for 3D Model Exporter.
//
// Syncs Mozilla's webextension-polyfill from node_modules (when installed) and produces:
//   build/                                -> staged universal copy of the extension
//   dist/3D-Model-Exporter-vX.zip         -> universal package (Chrome 121+, Edge, Brave, Opera, Firefox 128+)
//   dist/3D-Model-Exporter-chrome-vX.zip  -> Chromium store-clean package (no Firefox-only manifest keys)
//   dist/3D-Model-Exporter-firefox-vX.zip -> Firefox store-clean package (background.scripts + gecko settings)
//
// The ZIP is written by hand so that every entry name uses a forward slash
// ("/") exactly as required by the ZIP spec and by Chrome/Firefox loaders.

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const ROOT = path.resolve(__dirname, '..');
const BUILD_DIR = path.join(ROOT, 'build');
const DIST_DIR = path.join(ROOT, 'dist');

const POLYFILL_SRC_DIR = path.join(ROOT, 'node_modules', 'webextension-polyfill', 'dist');
const POLYFILL_FILES = [
  'browser-polyfill.min.js',
  'browser-polyfill.min.js.map'
];

// Files that make up the installable extension (relative to the project root).
const REQUIRED_FILES = [
  'manifest.json',
  'background.js',
  'content.js',
  'inject.js',
  'popup.html',
  'popup.js',
  'lib/browser-polyfill.min.js',
  'lib/GLTFExporter.js',
  'lib/OBJExporter.js',
  'lib/three.module.min.js',
  'icons/icon16.png',
  'icons/icon48.png',
  'icons/icon128.png'
];

// Extra files that are copied when present (never fatal when missing).
const OPTIONAL_FILES = [
  'lib/browser-polyfill.min.js.map',
  'icons/icon16.svg',
  'icons/icon48.svg',
  'icons/icon128.svg',
  'README.md',
  'CHANGELOG.md',
  'LICENSE',
  'VERSION'
];

// ---------------------------------------------------------------------------
// Minimal ZIP writer (no external dependencies)
// ---------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c;
  }
  return table;
})();

function crc32(buffer) {
  let c = -1;
  for (let i = 0; i < buffer.length; i++) {
    c = CRC_TABLE[(c ^ buffer[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ -1) >>> 0;
}

function dosDateTime(date) {
  const year = Math.max(date.getFullYear(), 1980);
  const time = ((date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1)) & 0xffff;
  const day = (((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate()) & 0xffff;
  return { time, day };
}

// entries: [{ name: 'icons/icon16.png', data: Buffer }]
function createZip(entries, outPath) {
  const localParts = [];
  const centralParts = [];
  const { time, day } = dosDateTime(new Date());
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const data = entry.data;
    const crc = crc32(data);

    const deflated = zlib.deflateRawSync(data, { level: 9 });
    const useDeflate = deflated.length < data.length;
    const method = useDeflate ? 8 : 0;
    const stored = useDeflate ? deflated : data;

    // Local file header (30 bytes) + name + payload
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);       // local file header signature
    local.writeUInt16LE(20, 4);               // version needed to extract
    local.writeUInt16LE(0x0800, 6);           // general purpose flag (UTF-8 names)
    local.writeUInt16LE(method, 8);           // compression method
    local.writeUInt16LE(time, 10);            // last mod time
    local.writeUInt16LE(day, 12);             // last mod date
    local.writeUInt32LE(crc, 14);             // crc-32
    local.writeUInt32LE(stored.length, 18);   // compressed size
    local.writeUInt32LE(data.length, 22);     // uncompressed size
    local.writeUInt16LE(nameBuf.length, 26);  // file name length
    local.writeUInt16LE(0, 28);               // extra field length

    localParts.push(local, nameBuf, stored);

    // Central directory record (46 bytes) + name
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);     // central directory signature
    central.writeUInt16LE(20, 4);             // version made by
    central.writeUInt16LE(20, 6);             // version needed to extract
    central.writeUInt16LE(0x0800, 8);         // general purpose flag (UTF-8 names)
    central.writeUInt16LE(method, 10);        // compression method
    central.writeUInt16LE(time, 12);          // last mod time
    central.writeUInt16LE(day, 14);           // last mod date
    central.writeUInt32LE(crc, 16);           // crc-32
    central.writeUInt32LE(stored.length, 20); // compressed size
    central.writeUInt32LE(data.length, 24);   // uncompressed size
    central.writeUInt16LE(nameBuf.length, 28);// file name length
    central.writeUInt16LE(0, 30);             // extra field length
    central.writeUInt16LE(0, 32);             // file comment length
    central.writeUInt16LE(0, 34);             // disk number start
    central.writeUInt16LE(0, 36);             // internal attributes
    central.writeUInt32LE(0, 38);             // external attributes
    central.writeUInt32LE(offset, 42);        // relative offset of local header

    centralParts.push(central, nameBuf);

    offset += local.length + nameBuf.length + stored.length;
  }

  const centralBuf = Buffer.concat(centralParts);

  // End of central directory record (22 bytes)
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);          // end of central directory signature
  eocd.writeUInt16LE(0, 4);                   // number of this disk
  eocd.writeUInt16LE(0, 6);                   // disk with start of central directory
  eocd.writeUInt16LE(entries.length, 8);      // entries on this disk
  eocd.writeUInt16LE(entries.length, 10);     // total entries
  eocd.writeUInt32LE(centralBuf.length, 12);  // size of central directory
  eocd.writeUInt32LE(offset, 16);             // offset of central directory
  eocd.writeUInt16LE(0, 20);                  // comment length

  fs.writeFileSync(outPath, Buffer.concat([...localParts, centralBuf, eocd]));
}

// ---------------------------------------------------------------------------

function syncPolyfill() {
  if (!fs.existsSync(POLYFILL_SRC_DIR)) return;
  const libDir = path.join(ROOT, 'lib');
  fs.mkdirSync(libDir, { recursive: true });
  for (const filename of POLYFILL_FILES) {
    const src = path.join(POLYFILL_SRC_DIR, filename);
    if (fs.existsSync(src)) {
      fs.copyFileSync(src, path.join(libDir, filename));
    }
  }
  console.log('Synced webextension-polyfill from node_modules to lib/');
}

function buildChromeManifest(baseManifest) {
  const m = JSON.parse(JSON.stringify(baseManifest));
  if (m.background) {
    delete m.background.scripts;
  }
  delete m.browser_specific_settings;
  return Buffer.from(JSON.stringify(m, null, 2) + '\n', 'utf8');
}

function buildFirefoxManifest(baseManifest) {
  const m = JSON.parse(JSON.stringify(baseManifest));
  if (m.background) {
    delete m.background.service_worker;
  }
  return Buffer.from(JSON.stringify(m, null, 2) + '\n', 'utf8');
}

function withManifestOverride(entries, manifestBuf) {
  return entries.map((entry) =>
    entry.name === 'manifest.json' ? { name: 'manifest.json', data: manifestBuf } : entry
  );
}

function main() {
  syncPolyfill();

  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));
  const version = manifest.version;
  const packageName = `3D-Model-Exporter-v${version}`;

  console.log(`Building 3D Model Exporter v${version}`);
  console.log('========================================');

  // Verify the required extension files exist before doing anything.
  const missing = REQUIRED_FILES.filter(f => !fs.existsSync(path.join(ROOT, f)));
  if (missing.length > 0) {
    console.error('Missing required files:');
    missing.forEach(f => console.error(`   - ${f}`));
    process.exit(1);
  }

  if (manifest.background) {
    if (manifest.background.service_worker) {
      const sw = manifest.background.service_worker;
      if (!fs.existsSync(path.join(ROOT, sw))) {
        console.error(`manifest.json declares a service worker "${sw}" that does not exist.`);
        process.exit(1);
      }
    }
    if (Array.isArray(manifest.background.scripts)) {
      for (const script of manifest.background.scripts) {
        if (!fs.existsSync(path.join(ROOT, script))) {
          console.error(`manifest.json declares a background script "${script}" that does not exist.`);
          process.exit(1);
        }
      }
    }
  }

  // Reset the staging and output directories.
  fs.rmSync(BUILD_DIR, { recursive: true, force: true });
  fs.mkdirSync(BUILD_DIR, { recursive: true });
  fs.mkdirSync(DIST_DIR, { recursive: true });

  const files = [
    ...REQUIRED_FILES,
    ...OPTIONAL_FILES.filter(f => fs.existsSync(path.join(ROOT, f)))
  ];

  const entries = [];
  for (const rel of files) {
    const src = path.join(ROOT, rel);
    const dest = path.join(BUILD_DIR, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);

    // ZIP entry names always use forward slashes, regardless of the OS.
    entries.push({ name: rel.split(path.sep).join('/'), data: fs.readFileSync(src) });
  }

  const universalZipPath = path.join(DIST_DIR, `${packageName}.zip`);
  const chromeZipPath = path.join(DIST_DIR, `3D-Model-Exporter-chrome-v${version}.zip`);
  const firefoxZipPath = path.join(DIST_DIR, `3D-Model-Exporter-firefox-v${version}.zip`);

  createZip(entries, universalZipPath);
  createZip(withManifestOverride(entries, buildChromeManifest(manifest)), chromeZipPath);
  createZip(withManifestOverride(entries, buildFirefoxManifest(manifest)), firefoxZipPath);

  console.log(`Staged ${entries.length} files in build/`);
  console.log(`Created ${path.relative(ROOT, universalZipPath)} (Universal: Chrome, Edge, Brave, Opera, Firefox)`);
  console.log(`Created ${path.relative(ROOT, chromeZipPath)} (Chromium store-clean)`);
  console.log(`Created ${path.relative(ROOT, firefoxZipPath)} (Firefox store-clean)`);
  entries.forEach(e => console.log(`   / ${e.name}`));
  console.log('');
  console.log('Build complete.');
}

main();
