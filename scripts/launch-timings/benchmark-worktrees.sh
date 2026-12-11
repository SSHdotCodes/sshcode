#!/bin/sh
set -eu
# Usage: benchmark-worktrees.sh [--source REPO] [--commit REV] [--repeat COUNT]
#                              [--warm COUNT] [--spares COUNT] [--idle-seconds SECONDS]
#                              [--staggered | --staggered-waves 2|3]
exec node "$(dirname "$0")/../../apps/server/scripts/benchmark-worktrees.ts" "$@"
