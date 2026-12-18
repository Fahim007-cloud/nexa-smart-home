#!/bin/sh
# NEXA backend container entrypoint.
# 1. Start tailscaled in userspace networking mode (no /dev/net/tun, no privileges).
# 2. Expose a local SOCKS5 proxy on 127.0.0.1:1055 for Tailscale-bound traffic.
# 3. Join the tailnet with TS_AUTHKEY and device name TS_HOSTNAME.
# 4. Run the compiled backend with `node dist/server.js`.
set -eu

TS_STATE_DIR="${TS_STATE_DIR:-/var/lib/tailscale}"
TS_RUN_DIR="${TS_RUN_DIR:-/var/run/tailscale}"
TS_SOCKET="$TS_RUN_DIR/tailscaled.sock"
TS_STATE="$TS_STATE_DIR/tailscaled.state"
TS_SOCKS5="127.0.0.1:1055"
TS_DEFAULT_HOSTNAME="nexa-smart-home-render"

TS_PID=""
APP_PID=""

log() {
  printf '[start.sh] %s\n' "$*"
}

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
  stop_pid "$APP_PID"
  stop_pid "$TS_PID"
  exit "$status"
}

# Turn SIGTERM and SIGINT into an exit so the EXIT trap runs once.
trap cleanup EXIT
trap 'exit 143' TERM
trap 'exit 130' INT

if [ -z "${TS_AUTHKEY:-}" ]; then
  log "ERROR: TS_AUTHKEY is not set. Add a Tailscale auth key to the environment."
  exit 1
fi

HOSTNAME_VALUE="${TS_HOSTNAME:-$TS_DEFAULT_HOSTNAME}"

# tailscaled must be able to write its state and socket.
mkdir -p "$TS_STATE_DIR" "$TS_RUN_DIR"

log "Starting tailscaled (userspace networking, SOCKS5 on $TS_SOCKS5)"
tailscaled \
  --tun=userspace-networking \
  --socks5-server="$TS_SOCKS5" \
  --state="$TS_STATE" \
  --socket="$TS_SOCKET" &
TS_PID=$!

# Wait until the tailscaled control socket is ready.
i=0
while [ ! -S "$TS_SOCKET" ]; do
  if ! kill -0 "$TS_PID" 2>/dev/null; then
    log "ERROR: tailscaled exited before it was ready."
    exit 1
  fi
  i=$((i + 1))
  if [ "$i" -ge 100 ]; then
    log "ERROR: timed out waiting for tailscaled ($TS_SOCKET)."
    exit 1
  fi
  sleep 0.2
done

log "Connecting to tailnet as $HOSTNAME_VALUE"
if ! tailscale --socket="$TS_SOCKET" up --auth-key="$TS_AUTHKEY" --hostname="$HOSTNAME_VALUE"; then
  log "ERROR: tailscale up failed. Check TS_AUTHKEY and the tailnet."
  exit 1
fi
log "Tailscale is connected."

# Start the compiled backend directly; no package manager or tsx in runtime.
cd /app
log "Starting NEXA backend (node dist/server.js)"
node dist/server.js &
APP_PID=$!

# Wait for the backend. A trap handles SIGTERM/SIGINT; a backend exit ends the script.
wait "$APP_PID"
