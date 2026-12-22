#!/usr/bin/env bash
set -euo pipefail

# Determine repository root
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$SCRIPT_DIR"

# Target installation directory
CARTO_HOME="${CARTO_HOME:-$HOME/.carto}"

echo "==> Building Carto..."
npm install
npm run build

echo "==> Installing Carto to $CARTO_HOME..."
# The list of what is copied lives in install-home.mjs only.
CARTO_HOME="$CARTO_HOME" node scripts/install-home.mjs
