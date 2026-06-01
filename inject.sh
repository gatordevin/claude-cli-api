#!/bin/bash
# Inject a message into a Claude tmux session and optionally capture the response
#
# Usage:
#   ./inject.sh "do something"              # fire and forget
#   ./inject.sh --capture "do something"     # wait + capture output
#   echo "do something" | ./inject.sh        # pipe mode

SESSION="claude"
CAPTURE=false
TIMEOUT=120
POLL_INTERVAL=0.5

# Parse flags
while [[ "$1" == --* ]]; do
  case "$1" in
    --capture)   CAPTURE=true; shift ;;
    --session)   SESSION="$2"; shift 2 ;;
    --timeout)   TIMEOUT="$2"; shift 2 ;;
    *)           shift ;;
  esac
done

if [ -n "$1" ]; then
  MSG="$*"
else
  MSG=$(cat)
fi

if [ -z "$MSG" ]; then
  echo "No message to inject" >&2
  exit 1
fi

# Check session exists
tmux has-session -t "$SESSION" 2>/dev/null || { echo "tmux session '$SESSION' not found" >&2; exit 1; }

# Capture pre-injection state
if [ "$CAPTURE" = true ]; then
  PRE_LINES=$(tmux capture-pane -t "$SESSION" -p | wc -l)
fi

# Type the message and hit enter
tmux send-keys -t "$SESSION" "$MSG" Enter

if [ "$CAPTURE" = false ]; then
  echo "Injected into tmux session '$SESSION'"
  exit 0
fi

# ── Capture mode: poll until Claude finishes ──

echo "Waiting for response..." >&2

ELAPSED=0
LAST_CAPTURE=""
STABLE_COUNT=0

while (( $(echo "$ELAPSED < $TIMEOUT" | bc -l) )); do
  sleep "$POLL_INTERVAL"
  ELAPSED=$(echo "$ELAPSED + $POLL_INTERVAL" | bc -l)

  CURRENT=$(tmux capture-pane -t "$SESSION" -p -S -500)

  # Check for prompt indicator (Claude finished)
  LAST_5=$(echo "$CURRENT" | tail -5)
  if echo "$LAST_5" | grep -qE '^[❯>]\s*$'; then
    # Prompt detected — Claude is done
    echo "$CURRENT" | awk -v msg="$MSG" '
      BEGIN { found=0; printing=0 }
      found && /^[❯>][[:space:]]*$/ { printing=0 }
      printing { print }
      $0 ~ substr(msg, 1, 50) { found=1; printing=1; next }
    '
    exit 0
  fi

  # Detect stability (output stopped changing)
  if [ "$CURRENT" = "$LAST_CAPTURE" ]; then
    STABLE_COUNT=$((STABLE_COUNT + 1))
    if [ $STABLE_COUNT -ge 10 ]; then
      echo "[timeout: output stable for 5s]" >&2
      echo "$CURRENT" | tail -n +$((PRE_LINES + 1))
      exit 0
    fi
  else
    STABLE_COUNT=0
  fi

  LAST_CAPTURE="$CURRENT"
done

echo "[timeout: ${TIMEOUT}s exceeded]" >&2
tmux capture-pane -t "$SESSION" -p -S -500 | tail -n +$((PRE_LINES + 1))
exit 1
