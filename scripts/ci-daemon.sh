#!/bin/sh
set -eu

: "${REWINDLY_CI_REAL_BINARY:?CI daemon binary is required}"
: "${REWINDLY_CI_LOG_DIR:?CI daemon log directory is required}"
mkdir -p "$REWINDLY_CI_LOG_DIR"
rewindly_daemon_log=$(mktemp "$REWINDLY_CI_LOG_DIR/daemon-XXXXXXXX")

# Replace the wrapper so Daemon owns the actual binary's PID. Signals, forced
# shutdown and exit status are preserved without an orphaned subprocess.
exec "$REWINDLY_CI_REAL_BINARY" "$@" >"$rewindly_daemon_log" 2>&1
