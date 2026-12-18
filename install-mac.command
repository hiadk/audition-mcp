#!/bin/bash
# Audition MCP - installer for macOS.
# Double-click this file, or run it in Terminal:   bash install-mac.command
#
# What it does:
#   1. copies the server to ~/.audition-mcp/app
#   2. copies the small bridge panel into your Adobe extensions folder and allows
#      unsigned Adobe extensions for your user (Adobe's "PlayerDebugMode" flag)
#   3. asks whether to add the server to Claude Desktop and to the ChatGPT desktop app

cd "$(dirname "$0")" || exit 1
EXT_ID="com.auditionmcp.bridge"

node_ok() { [ -n "$1" ] && [ -x "$1" ] && "$1" -e 'process.exit(parseInt(process.versions.node, 10) >= 18 ? 0 : 1)' 2>/dev/null; }

find_node() {
  local candidate
  for candidate in "$(command -v node 2>/dev/null)" /opt/homebrew/bin/node /usr/local/bin/node "$HOME/.volta/bin/node" \
    "$HOME/.local/share/fnm/aliases/default/bin/node" "$HOME"/.nvm/versions/node/*/bin/node; do
    if node_ok "$candidate"; then echo "$candidate"; return 0; fi
  done
  return 1
}

echo
echo "Audition MCP - install"
echo

if NODE="$(find_node)"; then
  # so that the registrations use the same, stable path to node
  export PATH="$(dirname "$NODE"):$PATH"
  "$NODE" server/audition-mcp.mjs install --ask
  STATUS=$?
else
  echo "Node.js (18 or newer) was not found, so only the Audition panel is installed now."
  echo
  DEST="$HOME/Library/Application Support/Adobe/CEP/extensions"
  mkdir -p "$DEST" && rm -rf "$DEST/$EXT_ID" && cp -R "cep/$EXT_ID" "$DEST/$EXT_ID"
  STATUS=$?
  for v in 9 10 11 12 13 14 15 16; do defaults write "com.adobe.CSXS.$v" PlayerDebugMode 1; done
  killall -u "$USER" cfprefsd 2>/dev/null
  echo "1. Copied the bridge panel to $DEST/$EXT_ID"
  echo "2. Allowed unsigned Adobe extensions for this user"
  echo
  echo "Claude Desktop: open the file audition-mcp.mcpb in this folder - Claude brings its own Node.js."
  echo "ChatGPT desktop app: install Node.js from https://nodejs.org and run this installer again."
  echo
  echo "Then quit and reopen Adobe Audition."
fi

echo
if [ -t 0 ]; then read -n 1 -s -r -p "Press any key to close this window."; echo; fi
exit $STATUS
