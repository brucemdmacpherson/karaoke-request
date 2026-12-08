#!/usr/bin/env bash
# ============================================================
# auto-update.sh - idle-gated auto-update for the karaoke server
#
# Runs ON THE HOST MACHINE (never inside the app). Once an hour
# (cron or a systemd timer; see the "Automatic updates" section
# of the README) it reads update-status.json from the server's
# data directory. The server rewrites that file every 30 seconds
# with the running version, the latest version its own update
# check found, how many dashboard sessions were active in the
# last 15 minutes, and when a player last synced.
#
# The update runs ONLY when all of these hold:
#   - the status file exists and is fresh (written within the
#     last 5 minutes; a stale or missing file means the server
#     is down or wedged, and this script never updates then),
#   - updateAvailable is true,
#   - no dashboard session was active inside the idle window,
#   - no player synced inside the idle window.
# Anything else: one line in the log and exit. A failed update
# logs clearly and exits nonzero. There is NO retry loop and NO
# automatic rollback; rollback stays a manual ./install.sh
# rollback (native) or a git checkout + compose rebuild (Docker).
#
# Usage:
#   scripts/auto-update.sh [--dry-run]
#     --dry-run   evaluate every gate and log what WOULD happen,
#                 without touching anything.
#
# Configuration (environment, with defaults):
#   CHECKOUT_DIR        the repo checkout this script lives in
#                       (default: the parent of this script)
#   DATA_DIR            where update-status.json lives
#                       (default: CHECKOUT_DIR/data when that
#                       directory exists - the Docker layout -
#                       otherwise CHECKOUT_DIR; native installs
#                       set it to the app dir, e.g.
#                       /opt/karaoke-system)
#   LAYOUT              docker | native (default: auto-detect -
#                       docker when the checkout has a
#                       docker-compose.yaml and a data folder,
#                       native when it has install.sh)
#   IDLE_WINDOW_MINUTES idle window for sessions and the player
#                       (default: 15)
#   APP_URL             where to poll /api/config after updating
#                       (default: http://127.0.0.1:12345)
#   LOG_FILE            log destination
#                       (default: ~/karaoke-auto-update.log)
#   LOCK_FILE           flock file (default: /tmp/karaoke-auto-update.lock)
# ============================================================
set -u

DRY_RUN=0
case "${1:-}" in
    "") ;;
    --dry-run) DRY_RUN=1 ;;
    *) echo "usage: $0 [--dry-run]" >&2; exit 2 ;;
esac

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CHECKOUT_DIR="${CHECKOUT_DIR:-$(cd "$SCRIPT_DIR/.." && pwd)}"
if [ -z "${DATA_DIR:-}" ]; then
    if [ -d "$CHECKOUT_DIR/data" ]; then DATA_DIR="$CHECKOUT_DIR/data"; else DATA_DIR="$CHECKOUT_DIR"; fi
fi
STATUS_FILE="$DATA_DIR/update-status.json"
IDLE_WINDOW_MINUTES="${IDLE_WINDOW_MINUTES:-15}"
APP_URL="${APP_URL:-http://127.0.0.1:12345}"
LOG_FILE="${LOG_FILE:-$HOME/karaoke-auto-update.log}"
LOCK_FILE="${LOCK_FILE:-/tmp/karaoke-auto-update.lock}"
STATUS_STALE_SECONDS=300
POLL_TIMEOUT_SECONDS=240
POLL_INTERVAL_SECONDS=10

mkdir -p "$(dirname "$LOG_FILE")" 2>/dev/null || true
log() {
    local line="[$(date '+%Y-%m-%d %H:%M:%S %Z')] $*"
    echo "$line" >> "$LOG_FILE" 2>/dev/null || true
    echo "$line"
}

# One run at a time: an hourly tick must never stack on a slow
# build from the previous one.
exec 9>"$LOCK_FILE" 2>/dev/null || { log "auto-update: cannot open lock file $LOCK_FILE; not updating."; exit 1; }
if ! flock -n 9; then
    log "auto-update: another run is already in progress; exiting."
    exit 0
fi

# The status file is one line of JSON written by our own server;
# pull fields out with sed so the script needs nothing beyond
# bash, coreutils, git, and curl or wget.
json_string() { sed -n "s/.*\"$1\"[[:space:]]*:[[:space:]]*\"\([^\"]*\)\".*/\1/p" "$STATUS_FILE" 2>/dev/null | head -n 1; }
json_number() { sed -n "s/.*\"$1\"[[:space:]]*:[[:space:]]*\([0-9][0-9]*\).*/\1/p" "$STATUS_FILE" 2>/dev/null | head -n 1; }
iso_to_epoch() { date -d "$1" +%s 2>/dev/null || echo ""; }

now_epoch="$(date +%s)"

# --- Gate 1: the server must be alive and publishing. ---------
if [ ! -f "$STATUS_FILE" ]; then
    log "auto-update: no status file at $STATUS_FILE (server not running?); not updating."
    exit 0
fi
written_at="$(json_string writtenAt)"
written_epoch="$(iso_to_epoch "$written_at")"
if [ -z "$written_epoch" ]; then
    log "auto-update: status file at $STATUS_FILE is unreadable; not updating."
    exit 0
fi
written_age=$(( now_epoch - written_epoch ))
if [ "$written_age" -gt "$STATUS_STALE_SECONDS" ]; then
    log "auto-update: status file is stale (written ${written_age}s ago, limit ${STATUS_STALE_SECONDS}s); server may be down or wedged; not updating."
    exit 0
fi

current_version="$(json_string currentVersion)"
latest_version="$(json_string latestVersion)"

# --- Gate 2: an update must actually be available. ------------
if ! grep -q '"updateAvailable"[[:space:]]*:[[:space:]]*true' "$STATUS_FILE"; then
    log "auto-update: no update available (running ${current_version:-unknown}, latest ${latest_version:-unknown})."
    exit 0
fi

# --- Gate 3: nobody logged in, no player live. ----------------
active_sessions="$(json_number activeSessions)"
active_sessions="${active_sessions:-0}"
if [ "$active_sessions" -gt 0 ]; then
    log "auto-update: update ${latest_version} is available but ${active_sessions} dashboard session(s) were active in the last ${IDLE_WINDOW_MINUTES} minutes; not updating."
    exit 0
fi
player_seen="$(json_string playerLastSeenAt)"
if [ -n "$player_seen" ]; then
    player_epoch="$(iso_to_epoch "$player_seen")"
    if [ -n "$player_epoch" ]; then
        player_age=$(( now_epoch - player_epoch ))
        if [ "$player_age" -lt 0 ]; then player_age=0; fi
        if [ "$player_age" -lt $(( IDLE_WINDOW_MINUTES * 60 )) ]; then
            log "auto-update: update ${latest_version} is available but a player synced ${player_age}s ago (inside the ${IDLE_WINDOW_MINUTES}-minute idle window); not updating."
            exit 0
        fi
    fi
fi

# --- Layout: how this host updates. ---------------------------
layout="${LAYOUT:-}"
if [ -z "$layout" ]; then
    if [ -f "$CHECKOUT_DIR/docker-compose.yaml" ] && [ -d "$CHECKOUT_DIR/data" ]; then
        layout="docker"
    elif [ -f "$CHECKOUT_DIR/install.sh" ]; then
        layout="native"
    else
        log "auto-update: cannot tell the install layout of $CHECKOUT_DIR (no docker-compose.yaml + data folder, no install.sh); not updating."
        exit 1
    fi
fi

if [ "$DRY_RUN" = "1" ]; then
    log "auto-update: DRY RUN: platform is idle and update ${current_version} -> ${latest_version} is available; would update now via the ${layout} path in $CHECKOUT_DIR. Nothing was changed."
    exit 0
fi

# git pull as the checkout's owner when running as root (a root
# systemd timer updating a checkout owned by the service user):
# pulling as the owner keeps file ownership and git's own
# safe-directory rules happy.
git_pull() {
    local owner=""
    owner="$(stat -c '%U' "$CHECKOUT_DIR" 2>/dev/null || echo "")"
    if [ "$(id -u)" = "0" ] && [ -n "$owner" ] && [ "$owner" != "root" ] && command -v runuser >/dev/null 2>&1; then
        runuser -u "$owner" -- git -C "$CHECKOUT_DIR" pull --ff-only
    else
        git -C "$CHECKOUT_DIR" pull --ff-only
    fi
}

log "auto-update: platform is idle; updating ${current_version} -> ${latest_version} via the ${layout} path in $CHECKOUT_DIR."
if ! git_pull >> "$LOG_FILE" 2>&1; then
    log "auto-update: git pull failed; update aborted, still running ${current_version}. See the log lines above."
    exit 1
fi

case "$layout" in
    docker)
        # Rootless Docker needs the user's runtime dir when the
        # script runs from cron or a timer without a session.
        export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
        compose=""
        if docker compose version >/dev/null 2>&1; then compose="docker compose";
        elif command -v docker-compose >/dev/null 2>&1; then compose="docker-compose"; fi
        if [ -z "$compose" ]; then
            log "auto-update: no docker compose found on this machine; update aborted, still running ${current_version}."
            exit 1
        fi
        if ! ( cd "$CHECKOUT_DIR" && $compose up -d --build ) >> "$LOG_FILE" 2>&1; then
            log "auto-update: docker compose up --build failed; update aborted. See the log lines above."
            exit 1
        fi
        ;;
    native)
        if [ "$(id -u)" = "0" ]; then
            if ! ( cd "$CHECKOUT_DIR" && ./install.sh ) >> "$LOG_FILE" 2>&1; then
                log "auto-update: install.sh failed; update aborted. See the log lines above."
                exit 1
            fi
        else
            if ! ( cd "$CHECKOUT_DIR" && sudo ./install.sh ) >> "$LOG_FILE" 2>&1; then
                log "auto-update: sudo ./install.sh failed; update aborted. See the log lines above."
                exit 1
            fi
        fi
        ;;
    *)
        log "auto-update: unknown LAYOUT '$layout' (want docker or native); not updating."
        exit 1
        ;;
esac

# --- Verify: /api/config must report the new version. ---------
config_version() {
    local body=""
    if command -v curl >/dev/null 2>&1; then
        body="$(curl -fsS --max-time 10 "$APP_URL/api/config" 2>/dev/null)" || return 1
    elif command -v wget >/dev/null 2>&1; then
        body="$(wget -qO- --timeout=10 "$APP_URL/api/config" 2>/dev/null)" || return 1
    else
        return 1
    fi
    printf '%s' "$body" | sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -n 1
}

deadline=$(( $(date +%s) + POLL_TIMEOUT_SECONDS ))
seen_version=""
while [ "$(date +%s)" -lt "$deadline" ]; do
    seen_version="$(config_version || echo "")"
    if [ "$seen_version" = "$latest_version" ]; then
        log "auto-update: update complete: ${current_version} -> ${latest_version} (verified at $APP_URL/api/config)."
        exit 0
    fi
    sleep "$POLL_INTERVAL_SECONDS"
done
log "auto-update: update ran but $APP_URL/api/config still reports '${seen_version:-nothing}' after ${POLL_TIMEOUT_SECONDS}s, not ${latest_version}; treating the update as FAILED. Check the server and the log lines above."
exit 1
