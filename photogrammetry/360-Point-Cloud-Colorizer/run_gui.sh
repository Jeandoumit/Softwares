#!/usr/bin/env bash
# Start the 360 Point Cloud Colorizer (macOS / Linux).
# The first start creates a private Python environment (.venv) and installs the packages.
set -e
cd "$(dirname "$0")"
if [ ! -x .venv/bin/python ]; then
  echo "First start: installing packages, this takes a few minutes..."
  PY=${PYTHON:-python3}
  "$PY" -m venv .venv || { echo "Python 3.10-3.13 is required."; exit 1; }
  .venv/bin/python -m pip install --upgrade pip
  .venv/bin/python -m pip install -r requirements.txt || { rm -rf .venv; echo "Installation failed."; exit 1; }
fi
exec .venv/bin/python -m pc360 gui
