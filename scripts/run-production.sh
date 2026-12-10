#!/bin/bash
# The deployment launcher that lets the SIGTERM drain run (VF-19).
#
# The old launcher was
#   bash -c "npx tsx server/index.ts & npx tsx src/server.ts & wait"
# which has no signal trap: bash dies on SIGTERM and does not pass it on, so
# the public server (where the Twilio streams live) never hears that a publish
# is under way and cannot drain (src/runtime/streamDrain.ts). This launcher
# starts the same two servers, forwards SIGTERM and SIGINT to both, and keeps
# waiting until both have exited, so a draining server is not abandoned.
#
# Not wired into .replit by the change that adds it: the deployment run command
# is a Replit deployment setting, which is Wayne's call (and the live .replit
# holds the on-call config, which a merge must not disturb).
#
# LAUNCH_API_CMD / LAUNCH_VOICE_CMD override the two commands for the test.

# The local tsx binary, not `npx tsx`: npx is a wrapper that dies on SIGTERM
# without passing it to the server underneath (measured: the server never ran
# its handler), while tsx itself relays the signal to the server it runs.
TSX=./node_modules/.bin/tsx
if [ -z "$LAUNCH_API_CMD" ] || [ -z "$LAUNCH_VOICE_CMD" ] || [ -n "$LAUNCH_RESOLVE_ONLY" ]; then
  if [ ! -x "$TSX" ]; then
    # No local install (the deployment build may not install the root
    # packages). Fetch the pinned tsx the way npx would, but run its binary
    # directly so the signal still reaches the server.
    TSX=$(npx --yes -p tsx@4.21.0 -c 'command -v tsx' 2>/dev/null | tail -1)
  fi
  if [ -z "$TSX" ] || [ ! -x "$TSX" ]; then
    # Refuse rather than fall back to plain `npx tsx`: that would start fine
    # and silently lose the drain.
    echo "run-production: no tsx binary found; run npm ci first (npx tsx does not relay SIGTERM)" >&2
    exit 1
  fi
  echo "run-production: using $TSX" >&2
  [ -n "$LAUNCH_RESOLVE_ONLY" ] && exit 0
fi
API_CMD=${LAUNCH_API_CMD:-"$TSX server/index.ts"}
VOICE_CMD=${LAUNCH_VOICE_CMD:-"$TSX src/server.ts"}

$API_CMD &
API_PID=$!
$VOICE_CMD &
VOICE_PID=$!

forward() {
  kill -TERM "$API_PID" "$VOICE_PID" 2>/dev/null
}
trap forward TERM INT

# `wait` returns early when a trapped signal arrives; keep waiting until both
# servers are really gone.
while kill -0 "$API_PID" 2>/dev/null || kill -0 "$VOICE_PID" 2>/dev/null; do
  wait "$API_PID" "$VOICE_PID" 2>/dev/null
done
exit 0
