#!/usr/bin/env bash
# Make the npm-style payload's top-level Claude Code SDK match the version the
# workspace override pins (pnpm.overrides "claude-agent-acp@0.73.0>@anthropic-ai/claude-agent-sdk").
# `paperclipai install --ref` runs plain `npm install`, which ignores that override and
# leaves SDK 0.3.257 (Claude Code 2.1.257) at the top level, so Opus 5.5 with no
# agentCommand fails claude_cli_version_incompatible. The server's own bundled copy
# already holds the pinned version; copy it (SDK + platform binary) to the top level.
# Usage: post-install-fix-acp-sdk.sh [payload-dir]   (default: ~/.paperclip/cli/current)
set -euo pipefail

PAYLOAD="$(readlink -f "${1:-/home/jca/.paperclip/cli/current}")"
NM="$PAYLOAD/node_modules"
SRC="$NM/@paperclipai/server/node_modules/@anthropic-ai"
DST="$NM/@anthropic-ai"
BACKUP="${SDK_FIX_BACKUP_DIR:-/home/jca/.paperclip/backups/acp-sdk-fix}/$(basename "$PAYLOAD")-$(date -u +%Y%m%dT%H%M%SZ)"
NODE="${NODE:-/home/jca/.local/share/mise/installs/node/26.8.1/bin/node}"

ver() { "$NODE" -e 'console.log(require(process.argv[1]).version)' "$1/package.json"; }

for pkg in claude-agent-sdk claude-agent-sdk-linux-x64; do
  [ -d "$SRC/$pkg" ] || { echo "missing bundled $SRC/$pkg" >&2; exit 1; }
  [ -d "$DST/$pkg" ] || { echo "missing top-level $DST/$pkg" >&2; exit 1; }
done
WANT="$(ver "$SRC/claude-agent-sdk")"
[ "$(ver "$SRC/claude-agent-sdk-linux-x64")" = "$WANT" ] || { echo "bundled SDK and binary versions differ" >&2; exit 1; }
HAVE="$(ver "$DST/claude-agent-sdk")"
if [ "$HAVE" = "$WANT" ] && [ "$(ver "$DST/claude-agent-sdk-linux-x64")" = "$WANT" ]; then
  echo "already at $WANT; nothing to do"
else
  mkdir -p "$BACKUP"
  for pkg in claude-agent-sdk claude-agent-sdk-linux-x64; do
    cp -a "$DST/$pkg" "$BACKUP/$pkg"
    rm -rf "$DST/$pkg.new"
    cp -a "$SRC/$pkg" "$DST/$pkg.new"
    rm -rf "$DST/$pkg"
    mv "$DST/$pkg.new" "$DST/$pkg"
  done
  echo "replaced SDK $HAVE -> $WANT (backup: $BACKUP)"
fi

echo "top-level claude-agent-sdk: $(ver "$DST/claude-agent-sdk")"
echo "binary: $("$DST/claude-agent-sdk-linux-x64/claude" --version)"
"$NODE" --input-type=module -e '
import { pathToFileURL } from "node:url";
import path from "node:path";
const nm = process.argv[1];
const mod = await import(pathToFileURL(path.join(nm, "@paperclipai/adapter-claude-local/dist/server/cli-capabilities.js")).href);
const bundled = await mod.readBundledClaudeCodeVersion();
const min = mod.minimumClaudeCliVersionForModel("claude-opus-5-5");
console.log("readBundledClaudeCodeVersion:", bundled, "| opus-5-5 minimum:", min, "| ok:", mod.claudeCliVersionAtLeast(bundled, min));
if (!bundled || !mod.claudeCliVersionAtLeast(bundled, min)) process.exit(1);
' "$NM"
