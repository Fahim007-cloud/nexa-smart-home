#!/bin/sh
# NEXA backend container entrypoint.
# 1. Start the compiled Node backend immediately so /health is available.
# 2. Start Tailscale in a separate background worker with bounded retries.
# 3. Keep the SOCKS5 proxy on 127.0.0.1:1055 for Home Assistant traffic.
# 4. Stop Node and Tailscale cleanly on SIGTERM/SIGINT.
set -eu

TS_STATE_DIR="${TS_STATE_DIR:-/var/lib/tailscale}"
TS_RUN_DIR="${TS_RUN_DIR:-/var/run/tailscale}"
TS_SOCKET="$TS_RUN_DIR/tailscaled.sock"
TS_STATE="$TS_STATE_DIR/tailscaled.state"
TS_SOCKS5="127.0.0.1:1055"
NEXA_TAILSCALE_READY_FILE="${NEXA_TAILSCALE_READY_FILE:-$TS_RUN_DIR/nexa-tailscale-ready}"
export NEXA_TAILSCALE_READY_FILE
TS_DEFAULT_HOSTNAME="nexa-smart-home-render"
TS_SOCKET_TIMEOUT_SECONDS="${TS_SOCKET_TIMEOUT_SECONDS:-20}"
TS_UP_TIMEOUT_SECONDS="${TS_UP_TIMEOUT_SECONDS:-30}"
TS_RETRY_DELAY_SECONDS="${TS_RETRY_DELAY_SECONDS:-5}"

APP_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
HOSTNAME_VALUE="${TS_HOSTNAME:-$TS_DEFAULT_HOSTNAME}"

APP_PID=""
TS_SETUP_PID=""

log() {
  printf '[start.sh] %s\n' "$*"
}

rm_ready_marker() {
  rm -f "$NEXA_TAILSCALE_READY_FILE" "$NEXA_TAILSCALE_READY_FILE.tmp" 2>/dev/null || true
}

mark_ready() {
  if printf 'connected\n' > "$NEXA_TAILSCALE_READY_FILE.tmp" 2>/dev/null && mv -f "$NEXA_TAILSCALE_READY_FILE.tmp" "$NEXA_TAILSCALE_READY_FILE" 2>/dev/null; then
    return 0
  fi
  rm_ready_marker
  return 1
}

positive_int() {
  value="$1"
  fallback="$2"
  case "$value" in
    ''|*[!0-9]*) printf '%s' "$fallback"; return 0;;
  esac
  if [ "$value" -le 0 ]; then
    printf '%s' "$fallback"
  else
    printf '%s' "$value"
  fi
}

TS_SOCKET_TIMEOUT_SECONDS="$(positive_int "$TS_SOCKET_TIMEOUT_SECONDS" 20)"
TS_UP_TIMEOUT_SECONDS="$(positive_int "$TS_UP_TIMEOUT_SECONDS" 30)"
TS_RETRY_DELAY_SECONDS="$(positive_int "$TS_RETRY_DELAY_SECONDS" 5)"

stop_pid() {
  pid="$1"
  [ -n "$pid" ] || return 0
  if kill -0 "$pid" 2>/dev/null; then
    kill -TERM "$pid" 2>/dev/null || true
    i=0
    while kill -0 "$pid" 2>/dev/null && [ "$i" -lt 50 ]; do
      sleep 0.1
      i=$((i + 1))
    done
    if kill -0 "$pid" 2>/dev/null; then
      kill -KILL "$pid" 2>/dev/null || true
    fi
    wait "$pid" 2>/dev/null || true
  fi
}

cleanup() {
  status=$?
  trap - EXIT INT TERM
  log "Shutting down..."
  rm_ready_marker
  stop_pid "$APP_PID"
  stop_pid "$TS_SETUP_PID"
  exit "$status"
}

# Turn SIGTERM and SIGINT into an exit so the EXIT trap runs once.
trap cleanup EXIT
trap 'exit 143' TERM
trap 'exit 130' INT

# Start the backend first. Tailscale setup must never delay or stop Node.
# The marker is absent until the worker completes a successful tailscale up.
rm_ready_marker
cd "$APP_DIR"
log "Starting NEXA backend (node dist/server.js) on port ${PORT:-3001}"
node dist/server.js &
APP_PID=$!
log "NEXA backend started (pid $APP_PID)"

tailscale_setup() {
  set +e
  ts_daemon_pid=""
  ts_up_pid=""

  cleanup_tailscale() {
    trap - EXIT INT TERM
    rm_ready_marker
    if [ -n "${ts_up_pid:-}" ]; then
      stop_pid "$ts_up_pid"
    fi
    if [ -n "${ts_daemon_pid:-}" ]; then
      stop_pid "$ts_daemon_pid"
    fi
    exit 0
  }

  trap cleanup_tailscale EXIT INT TERM
  rm_ready_marker

  if [ -z "${TS_AUTHKEY:-}" ]; then
    log "WARNING: TS_AUTHKEY is not set. Tailscale setup is disabled. The backend will keep running."
    exit 0
  fi

  if ! command -v tailscaled >/dev/null 2>&1 || ! command -v tailscale >/dev/null 2>&1; then
    log "WARNING: Tailscale binaries are not available. Tailscale setup is disabled. The backend will keep running."
    exit 0
  fi

  if ! command -v timeout >/dev/null 2>&1; then
    log "WARNING: timeout command is not available. Tailscale setup is disabled. The backend will keep running."
    exit 0
  fi

  if ! mkdir -p "$TS_STATE_DIR" "$TS_RUN_DIR"; then
    log "WARNING: Cannot prepare Tailscale directories. Tailscale setup is disabled. The backend will keep running."
    exit 0
  fi

  while :; do
    rm_ready_marker
    if [ -z "$ts_daemon_pid" ] || ! kill -0 "$ts_daemon_pid" 2>/dev/null; then
      if [ -n "$ts_daemon_pid" ]; then
        wait "$ts_daemon_pid" 2>/dev/null
        ts_daemon_pid=""
      fi
      log "Starting tailscaled (userspace networking, SOCKS5 on $TS_SOCKS5)"
      tailscaled \
        --tun=userspace-networking \
        --socks5-server="$TS_SOCKS5" \
        --state="$TS_STATE" \
        --socket="$TS_SOCKET" &
      ts_daemon_pid=$!
    fi

    attempts=0
    max_attempts=$((TS_SOCKET_TIMEOUT_SECONDS * 5))
    socket_ready=0
    while [ "$attempts" -lt "$max_attempts" ]; do
      if [ -S "$TS_SOCKET" ]; then
        socket_ready=1
        break
      fi
      if ! kill -0 "$ts_daemon_pid" 2>/dev/null; then
        log "WARNING: tailscaled exited before its control socket was ready."
        break
      fi
      attempts=$((attempts + 1))
      sleep 0.2
    done

    if [ "$socket_ready" -ne 1 ]; then
      if [ "$attempts" -ge "$max_attempts" ]; then
        log "WARNING: Timed out after ${TS_SOCKET_TIMEOUT_SECONDS}s waiting for tailscaled ($TS_SOCKET)."
      fi
      stop_pid "$ts_daemon_pid"
      ts_daemon_pid=""
      log "Retrying Tailscale setup in ${TS_RETRY_DELAY_SECONDS}s..."
      i=0
      while [ "$i" -lt "$TS_RETRY_DELAY_SECONDS" ]; do
        sleep 1
        i=$((i + 1))
      done
      continue
    fi

    rm_ready_marker
    log "Connecting to tailnet as $HOSTNAME_VALUE"
    timeout -k 5 "$TS_UP_TIMEOUT_SECONDS" \
      tailscale --socket="$TS_SOCKET" up --auth-key="$TS_AUTHKEY" --hostname="$HOSTNAME_VALUE" &
    ts_up_pid=$!
    wait "$ts_up_pid"
    up_status=$?
    ts_up_pid=""

    if [ "$up_status" -eq 0 ]; then
      if mark_ready; then
        log "Tailscale is connected."
      else
        log "WARNING: Tailscale connected but its readiness marker could not be written; /ready will stay unavailable."
      fi
      # Keep the worker alive to supervise the single tailscaled process and
      # stop it during shutdown. If it exits, restart setup without touching Node.
      wait "$ts_daemon_pid"
      daemon_status=$?
      ts_daemon_pid=""
      rm_ready_marker
      log "WARNING: tailscaled exited (status $daemon_status). Retrying Tailscale setup..."
    elif [ "$up_status" -eq 124 ] || [ "$up_status" -eq 137 ]; then
      rm_ready_marker
      log "WARNING: tailscale up timed out after ${TS_UP_TIMEOUT_SECONDS}s."
    else
      rm_ready_marker
      log "WARNING: tailscale up failed (status $up_status). Check TS_AUTHKEY and the tailnet."
    fi

    log "Retrying Tailscale setup in ${TS_RETRY_DELAY_SECONDS}s..."
    i=0
    while [ "$i" -lt "$TS_RETRY_DELAY_SECONDS" ]; do
      sleep 1
      i=$((i + 1))
    done
  done
}

# One background worker owns the single tailscaled process and retry loop.
tailscale_setup &
TS_SETUP_PID=$!

# Wait for the backend. A trap handles SIGTERM/SIGINT; a backend exit ends the script.
wait "$APP_PID"
