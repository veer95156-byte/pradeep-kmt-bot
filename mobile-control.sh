#!/data/data/com.termux/files/usr/bin/bash
set -eu
ROOT="$HOME/pradeep-kmt-bot"
PID_FILE="$ROOT/.mobile-controller.pid"
LOG_FILE="$ROOT/mobile-controller.log"
ACTION="${1:-status}"
cd "$ROOT" || { echo "Bot folder not found: $ROOT"; exit 2; }

managed_alive() {
  [ -f "$PID_FILE" ] || return 1
  pid="$(cat "$PID_FILE" 2>/dev/null || true)"
  case "$pid" in ''|*[!0-9]*) return 1;; esac
  kill -0 "$pid" 2>/dev/null
}
find_existing_bot() {
  pgrep -f '[n]ode index.js' 2>/dev/null | head -n 1 || true
}
start_bot() {
  if managed_alive; then echo "RUNNING (managed)"; return 0; fi
  rm -f "$PID_FILE"
  existing="$(find_existing_bot)"
  if [ -n "$existing" ]; then
    echo "ALREADY RUNNING in an existing Termux session (PID $existing). Stop it there once with Ctrl+C before using Start here; no process was changed."
    return 3
  fi
  nohup npm start >>"$LOG_FILE" 2>&1 </dev/null &
  pid=$!
  printf '%s\n' "$pid" > "$PID_FILE"
  sleep 2
  if kill -0 "$pid" 2>/dev/null; then echo "STARTED (PID $pid)"; else rm -f "$PID_FILE"; echo "START FAILED; check Logs"; return 1; fi
}
stop_bot() {
  if ! managed_alive; then
    rm -f "$PID_FILE"
    echo "NOT MANAGED: no controller-started process was stopped. If bot is running in an interactive Termux tab, stop it there with Ctrl+C."
    return 3
  fi
  pid="$(cat "$PID_FILE")"
  kill -TERM "$pid" 2>/dev/null || true
  for n in 1 2 3 4 5; do
    kill -0 "$pid" 2>/dev/null || break
    sleep 1
  done
  if kill -0 "$pid" 2>/dev/null; then kill -KILL "$pid" 2>/dev/null || true; fi
  rm -f "$PID_FILE"
  echo "STOP REQUEST SENT (PID $pid)"
}
case "$ACTION" in
  start) start_bot ;;
  stop) stop_bot ;;
  restart) stop_bot || true; sleep 1; start_bot ;;
  status)
    if managed_alive; then echo "RUNNING (managed PID $(cat "$PID_FILE"))"
    else existing="$(find_existing_bot)"; if [ -n "$existing" ]; then echo "RUNNING (existing Termux session PID $existing; not controller-managed)"
    else echo "STOPPED"; fi; fi ;;
  logs) touch "$LOG_FILE"; tail -n 100 "$LOG_FILE" ;;
  *) echo "Usage: mobile-control.sh {status|start|stop|restart|logs}"; exit 2 ;;
esac
