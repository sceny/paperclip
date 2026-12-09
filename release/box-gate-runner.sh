#!/bin/sh
# Run pnpm in the build dir the way the sandbox runs its tests: private network namespace
# with IPv6 loopback, as uid 1000, with the agent-injected variables removed (env -i).
# Usage: box-gate-runner.sh <build-dir> <pnpm args...>
set -eu
export REBUILD_BUILD_DIR="$1"; shift
exec unshare -rn sh -c '
  ip link set lo up
  exec unshare --user --map-user=1000 --map-group=1000 sh -c "
    cd \"\$REBUILD_BUILD_DIR\"
    exec env -i HOME=/home/jca USER=jca LANG=C.UTF-8 CI=1 \
      PATH=/home/jca/.cargo/bin:/home/jca/.local/share/mise/installs/node/26.8.1/bin:/usr/local/bin:/usr/bin:/bin \
      pnpm \"\$@\"
  " sh "$@"
' sh "$@"
