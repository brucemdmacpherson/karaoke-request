#!/bin/bash
# Snapshot the karaoke data files into a timestamped folder and
# keep the newest 14 snapshots. Does not install a timer. The
# per-write copies in backups/ are a different mechanism.
#
#   scripts/backup-data.sh /opt/karaoke-system /var/backups/karaoke-data
#
# The second argument defaults to <app>/backups/nightly.
set -euo pipefail

SRC="${1:-.}"
DEST_ROOT="${2:-$SRC/backups/nightly}"
STAMP="$(date -u +%Y%m%dT%H%M%S%3NZ)"
DEST="$DEST_ROOT/$STAMP"
if [ -e "$DEST" ]; then
    DEST="$DEST_ROOT/${STAMP}-$$"
fi

if [ ! -d "$SRC" ]; then
    echo "backup-data: app directory not found: $SRC" >&2
    exit 1
fi

mkdir -p "$DEST"
copy_file() {
    if [ -f "$SRC/$1" ]; then
        cp -a "$SRC/$1" "$DEST/$1"
    fi
}

for f in accounts.json songs.json setup.json server-email.json server-settings.json; do
    copy_file "$f"
done
if [ -d "$SRC/hosts" ]; then
    cp -a "$SRC/hosts" "$DEST/hosts"
fi
if [ -d "$SRC/players" ]; then
    cp -a "$SRC/players" "$DEST/players"
fi
if [ -d "$SRC/public/uploads" ]; then
    mkdir -p "$DEST/public"
    cp -a "$SRC/public/uploads" "$DEST/public/uploads"
fi

# Newest 14 snapshot directories, by name (UTC stamps sort in time order).
mapfile -t snaps < <(find "$DEST_ROOT" -mindepth 1 -maxdepth 1 -type d -printf '%f\n' | sort)
if [ "${#snaps[@]}" -gt 14 ]; then
    extra=$((${#snaps[@]} - 14))
    for ((i = 0; i < extra; i++)); do
        rm -rf "$DEST_ROOT/${snaps[$i]}"
    done
fi

echo "$DEST"
