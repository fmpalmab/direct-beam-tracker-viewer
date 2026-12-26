#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
exec taskset -c 10-15,26-31 uv run viewer --host 0.0.0.0 --port 8088 --kotekan http://127.0.0.1:12048 "$@"
