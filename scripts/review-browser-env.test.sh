#!/usr/bin/env bash
# Set REAL_VITE=1 to exercise the installed Vite instead of the fixture.
set -euo pipefail
exec node --test "$(dirname "$0")/../test/scripts/review-browser-env.test.mjs"
