#!/bin/sh
# looma-node installer. POSIX sh, Alpine/Debian friendly.
#
# Usage:
#   sh install.sh [PREFIX]
#   PREFIX=/opt/looma-node sh install.sh
#
# Run it from the extracted tarball directory (or a git checkout's node/
# directory). It copies the daemon into PREFIX (default /opt/looma-node),
# creates the data directory, generates a config with --init if none
# exists (never overwrites), and prints the next steps. Idempotent:
# re-running upgrades the code and keeps config + data.
set -eu

PREFIX="${1:-${PREFIX:-/opt/looma-node}}"
SRC="$(cd "$(dirname "$0")" && pwd)"

fail() { echo "install.sh: $1" >&2; exit 1; }

# --- Node >= 18 (the daemon uses global fetch) ---
command -v node >/dev/null 2>&1 || fail "node not found. Alpine: apk add nodejs ; Debian: apt install nodejs (>= 18)"
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
case "$NODE_MAJOR" in
  ''|*[!0-9]*) fail "could not parse node version: $(node --version)" ;;
esac
[ "$NODE_MAJOR" -ge 18 ] || fail "node >= 18 required, found $(node --version). Alpine: apk add nodejs"

[ -f "$SRC/looma-node.mjs" ] || fail "looma-node.mjs not found next to install.sh; run from the extracted tarball"

echo "Installing looma-node to $PREFIX (node $(node --version))"
mkdir -p "$PREFIX/lib" "$PREFIX/deploy" "$PREFIX/looma-node-data" \
  || fail "cannot create $PREFIX (need root? try: sudo sh install.sh, or PREFIX=\$HOME/looma-node sh install.sh)"

# Copy code, never config or data: upgrades must not clobber either.
cp "$SRC/looma-node.mjs" "$PREFIX/"
cp "$SRC"/lib/*.mjs "$PREFIX/lib/"
cp "$SRC/README.md" "$SRC/config.example.json" "$PREFIX/"
cp "$SRC"/deploy/* "$PREFIX/deploy/" 2>/dev/null || true
chmod +x "$PREFIX/looma-node.mjs" "$PREFIX"/deploy/*.sh 2>/dev/null || true

CONFIG="$PREFIX/looma-node.json"
if [ -f "$CONFIG" ]; then
  echo "Keeping existing config: $CONFIG"
else
  echo "Generating config (the token prints once — store it like a password):"
  node "$PREFIX/looma-node.mjs" --init --config "$CONFIG" \
    || fail "--init failed"
fi

cat <<EOF

Done. Next steps:
  1. Edit $CONFIG
     - listen.host: set to this machine's LAN/VPN address (default 127.0.0.1)
     - tools: enable files/schedule/ha groups as needed (default: system only)
  2. Start it:
       node $PREFIX/looma-node.mjs --config $CONFIG
     or register a service from $PREFIX/deploy/ (systemd / OpenRC / leinit.d)
  3. Health check (no token must be 401):
       curl -s -o /dev/null -w '%{http_code}\n' -X POST http://127.0.0.1:8765/mcp -d '{}'
  4. In looma, add an HTTP MCP server:
       URL     http://<this-machine>:8765/mcp
       headers {"authorization": "Bearer <token from --init>"}
EOF
