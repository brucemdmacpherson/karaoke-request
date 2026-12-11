#!/bin/bash
# Copy one snapshot from backup-data.sh back onto an app directory.
# Stop the service first. This overwrites the live data files that
# the snapshot contains and leaves every other file alone.
#
#   scripts/restore-data.sh /opt/karaoke-system /var/backups/karaoke-data/20261211T120000Z
set -euo pipefail

DEST="${1:-}"
SRC="${2:-}"

if [ -z "$DEST" ] || [ -z "$SRC" ] || [ ! -d "$SRC" ]; then
    echo "usage: restore-data.sh <app-directory> <snapshot-directory>" >&2
    exit 1
fi
if [ ! -d "$DEST" ]; then
    echo "restore-data: app directory not found: $DEST" >&2
    exit 1
fi
if [ ! -f "$SRC/accounts.json" ] && [ ! -d "$SRC/hosts" ]; then
    echo "restore-data: $SRC does not look like a data snapshot" >&2
    exit 1
fi

copy_file() {
    if [ -f "$SRC/$1" ]; then
        cp -a "$SRC/$1" "$DEST/$1"
    fi
}

for f in accounts.json songs.json setup.json server-email.json server-settings.json; do
    copy_file "$f"
done
if [ -d "$SRC/hosts" ]; then
    rm -rf "$DEST/hosts"
    cp -a "$SRC/hosts" "$DEST/hosts"
fi
if [ -d "$SRC/players" ]; then
    rm -rf "$DEST/players"
    cp -a "$SRC/players" "$DEST/players"
fi
if [ -d "$SRC/public/uploads" ]; then
    mkdir -p "$DEST/public"
    rm -rf "$DEST/public/uploads"
    cp -a "$SRC/public/uploads" "$DEST/public/uploads"
fi

echo "restored $SRC onto $DEST"
