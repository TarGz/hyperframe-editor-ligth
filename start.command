#!/bin/zsh
# Double-click to open the HyperFrames light editor. Starts it if it is not running, then opens the page.
cd "${0:A:h}" || exit 1
PORT=2871
URL="http://localhost:$PORT"
export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin:$PATH"
[ -s "$HOME/.nvm/nvm.sh" ] && source "$HOME/.nvm/nvm.sh" >/dev/null 2>&1
LOG="$HOME/Library/Logs/hyperframe-editor.log"

if ! command -v node >/dev/null; then
  echo "Node.js is missing. Ask Claude: \"install the HyperFrames editor\" again."
  exit 1
fi
if ! curl -s -o /dev/null "$URL"; then
  echo "Starting the editor…"
  nohup node server.js --port "$PORT" >"$LOG" 2>&1 &
  for i in {1..60}; do curl -s -o /dev/null "$URL" && break; sleep 0.25; done
fi
if curl -s -o /dev/null "$URL"; then
  open "$URL"
  echo "The editor is open in your browser: $URL — you can close this window."
else
  echo "The editor did not start. Details: $LOG"
fi
