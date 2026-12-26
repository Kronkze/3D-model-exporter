#!/bin/bash
# Build script for 3D Model Exporter
# Delegates to scripts/build.js so the ZIP always contains every required file
# (including background.js) with forward-slash path separators.

set -e
cd "$(dirname "$0")"

if ! command -v node >/dev/null 2>&1; then
  echo "[ERROR] Node.js was not found in PATH. Install it from https://nodejs.org"
  exit 1
fi

node scripts/build.js
