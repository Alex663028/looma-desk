#!/bin/sh
# looma-node leinit.d hook example (Le Max2-style Alpine, no init system).
# Install:
#   cp deploy/50-looma-node.sh /etc/leinit.d/50-looma-node.sh
#   chmod +x /etc/leinit.d/50-looma-node.sh
# Boot hooks run once; this starts the daemon in the background, guards
# against double-start, and logs to a file next to the data directory.

PREFIX="${LOOMA_NODE_PREFIX:-/opt/looma-node}"
CONFIG="$PREFIX/looma-node.json"
LOG="$PREFIX/looma-node.log"
PIDFILE="$PREFIX/looma-node.pid"

if [ -f "$PIDFILE" ] && kill -0 "$(cat "$PIDFILE")" 2>/dev/null; then
  echo "looma-node already running (pid $(cat "$PIDFILE"))"
  exit 0
fi

if ! command -v node >/dev/null 2>&1; then
  echo "looma-node: node not found (apk add nodejs), not starting" >&2
  exit 1
fi

nohup node "$PREFIX/looma-node.mjs" --config "$CONFIG" >>"$LOG" 2>&1 &
echo $! >"$PIDFILE"
echo "looma-node started (pid $(cat "$PIDFILE"), log $LOG)"
