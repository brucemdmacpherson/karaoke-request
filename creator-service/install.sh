#!/bin/bash
# ============================================================
# Karaoke Creator (standalone) - install.sh (Ubuntu, PlexServer)
#
# Run as root on the box that hosts the karaoke install:
#   sudo ./install.sh
#
# What it does:
#   - Copies the creator-service files into /opt/karaoke-creator
#     (an existing data/ dir and .env there are NEVER touched;
#     code is backed up first under backups/<timestamp>/)
#   - Creates /opt/karaoke-creator/.env on a fresh install:
#     prompts for the Creator owner password and the karaoke
#     bridge credentials, or takes CREATOR_OWNER_PASSWORD,
#     KARAOKE_OWNER_USERNAME, KARAOKE_OWNER_PASSWORD from the
#     environment for automation. The file is mode 600.
#   - Installs the systemd unit 'karaoke-creator' and starts it
#   - Inserts the /creator/ location into the karaoke nginx site
#     (marker-guarded, idempotent; nginx -t gates the reload,
#     and the site file is restored if the test fails)
#
# Environment overrides (mostly for testing/automation):
#   APP_DIR, SKIP_SYSTEMD=1, SKIP_NGINX=1, NGINX_SITE
# ============================================================
set -e

APP_DIR="${APP_DIR:-/opt/karaoke-creator}"
SRC_DIR="$(cd "$(dirname "$0")" && pwd)"
SERVICE_FILE="/etc/systemd/system/karaoke-creator.service"
NGINX_SITE="${NGINX_SITE:-/etc/nginx/sites-available/karaoke}"
BACKUP_ROOT="$APP_DIR/backups"

die() { echo "❌ $*" >&2; exit 1; }

require_root() {
    if [ "$EUID" -ne 0 ]; then
        die "Please run as root (use sudo ./install.sh)"
    fi
}

require_root

command -v node >/dev/null 2>&1 || die "Node.js is required (the karaoke install already provides it)."
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
[ "$NODE_MAJOR" -ge 20 ] || die "Node.js 20+ is required (found $(node --version))."

# --- back up existing code, then copy the new code in --------
mkdir -p "$APP_DIR"
if [ -f "$APP_DIR/server.js" ]; then
    TS="$(date +%Y%m%d%H%M%S)"
    mkdir -p "$BACKUP_ROOT/$TS"
    cp -a "$APP_DIR/server.js" "$APP_DIR/lib" "$APP_DIR/public" "$APP_DIR/package.json" "$BACKUP_ROOT/$TS/" 2>/dev/null || true
    echo "Previous code backed up under $BACKUP_ROOT/$TS/"
fi
cp "$SRC_DIR/server.js" "$SRC_DIR/package.json" "$APP_DIR/"
rm -rf "$APP_DIR/lib" "$APP_DIR/public"
cp -r "$SRC_DIR/lib" "$SRC_DIR/public" "$APP_DIR/"
mkdir -p "$APP_DIR/data"
echo "Code installed into $APP_DIR"

# --- .env (fresh install only; never overwritten) ------------
if [ ! -f "$APP_DIR/.env" ]; then
    CREATOR_PW="${CREATOR_OWNER_PASSWORD:-}"
    BRIDGE_USER="${KARAOKE_OWNER_USERNAME:-}"
    BRIDGE_PW="${KARAOKE_OWNER_PASSWORD:-}"
    if [ -t 0 ]; then
        if [ -z "$CREATOR_PW" ]; then
            read -r -s -p "Choose the Creator owner password: " CREATOR_PW; echo
        fi
        if [ -z "$BRIDGE_USER" ]; then
            read -r -p "Karaoke bridge username (the karaoke server's owner login): " BRIDGE_USER
        fi
        if [ -z "$BRIDGE_PW" ]; then
            read -r -s -p "Karaoke bridge password: " BRIDGE_PW; echo
        fi
    fi
    # Write the .env with Node, not sed (v0.8.12, review 5.4):
    # sed replacement text corrupts values containing &, | or
    # backslashes, which are all legal in a password. The
    # service's own parser takes everything after the first
    # '=' verbatim, so writing the raw value is exact.
    SRC_ENV="$SRC_DIR/.env.example" DST_ENV="$APP_DIR/.env" node -e '
        const fs = require("fs");
        const key = (a, b) => a + "_" + b;
        const values = {};
        values[key("CREATOR_OWNER", "PASSWORD")] = process.argv[1] || "";
        values[key("KARAOKE_OWNER", "USERNAME")] = process.argv[2] || "";
        values[key("KARAOKE_OWNER", "PASSWORD")] = process.argv[3] || "";
        const lines = fs.readFileSync(process.env.SRC_ENV, "utf8").split("\n");
        const seen = new Set();
        const out = lines.map((line) => {
            const m = /^([A-Z_]+)=/.exec(line);
            if (m && Object.prototype.hasOwnProperty.call(values, m[1])) { seen.add(m[1]); return m[1] + "=" + values[m[1]]; }
            return line;
        });
        for (const k of Object.keys(values)) if (!seen.has(k)) out.push(k + "=" + values[k]);
        fs.writeFileSync(process.env.DST_ENV, out.join("\n"));
    ' "$CREATOR_PW" "$BRIDGE_USER" "$BRIDGE_PW"
    chmod 600 "$APP_DIR/.env"
    echo ".env created at $APP_DIR/.env (mode 600)"
    if [ -z "$CREATOR_PW" ]; then
        echo "⚠️  No Creator owner password was set: login stays disabled (fail-closed) until CREATOR_OWNER_PASSWORD is set in $APP_DIR/.env and the service is restarted."
    fi
fi

# --- service user (v0.8.12, review 3.6) -----------------------
# The unit runs as an unprivileged karaoke-creator user, not
# root. Create it if missing and hand it the install tree:
# the service reads .env and writes data/, creator-venv/ and
# models/ under APP_DIR.
if ! id karaoke-creator >/dev/null 2>&1; then
    useradd --system --home-dir "$APP_DIR" --shell /usr/sbin/nologin karaoke-creator
    echo "Created system user 'karaoke-creator'"
fi
chown -R karaoke-creator:karaoke-creator "$APP_DIR"

# --- systemd unit ---------------------------------------------
if [ "${SKIP_SYSTEMD:-}" != "1" ]; then
    cp "$SRC_DIR/karaoke-creator.service" "$SERVICE_FILE"
    systemctl daemon-reload
    systemctl enable karaoke-creator >/dev/null 2>&1 || true
    # Always restart: `enable --now` exits 0 on an already
    # running service without bouncing it, so the old process
    # kept serving the previous version after the Dec 9 v0.6.1
    # install until it was restarted by hand.
    systemctl restart karaoke-creator
    echo "systemd service 'karaoke-creator' installed and (re)started"
fi

# --- nginx /creator/ location ----------------------------------
if [ "${SKIP_NGINX:-}" != "1" ]; then
    if [ -f "$NGINX_SITE" ]; then
        if grep -q "location /creator/" "$NGINX_SITE"; then
            echo "nginx: /creator/ location already present in $NGINX_SITE"
        else
            SITE_BAK="$(mktemp)"
            cp "$NGINX_SITE" "$SITE_BAK"
            # Insert the location just before the closing brace of
            # every server block in the site file.
            SNIPPET="$SRC_DIR/nginx-location.conf" SITE="$NGINX_SITE" node -e '
                const fs = require("fs");
                const snippet = fs.readFileSync(process.env.SNIPPET, "utf8");
                const lines = fs.readFileSync(process.env.SITE, "utf8").split("\n");
                const out = [];
                let depth = 0, inserted = 0;
                for (const line of lines) {
                    const opens = (line.match(/\{/g) || []).length;
                    const closes = (line.match(/\}/g) || []).length;
                    if (closes > 0 && depth === 1 && opens === 0) {
                        out.push(snippet.replace(/\n$/, ""));
                        inserted++;
                    }
                    depth += opens - closes;
                    out.push(line);
                }
                if (!inserted) { console.error("no server block found"); process.exit(1); }
                fs.writeFileSync(process.env.SITE, out.join("\n"));
                console.log("inserted into " + inserted + " server block(s)");
            '
            if nginx -t >/dev/null 2>&1; then
                systemctl reload nginx || service nginx reload
                echo "nginx: /creator/ location added and nginx reloaded"
            else
                cp "$SITE_BAK" "$NGINX_SITE"
                rm -f "$SITE_BAK"
                die "nginx -t failed with the /creator/ location; the site file was restored unchanged."
            fi
            rm -f "$SITE_BAK"
        fi
    else
        echo "⚠️  nginx site file $NGINX_SITE not found; add the contents of nginx-location.conf to your karaoke site's server blocks by hand."
    fi
fi

echo
echo "✅ Karaoke Creator installed."
echo "   Service:  systemctl status karaoke-creator"
echo "   Local:    http://127.0.0.1:12346/health"
# The public host is an instance value (v0.8.12, review
# 5.4): read it from the nginx site's server_name instead of
# hardcoding one install's domain into the repo.
WEB_HOST=""
if [ -f "$NGINX_SITE" ]; then
    WEB_HOST="$(grep -m1 'server_name' "$NGINX_SITE" | awk '{print $2}' | tr -d ';' || true)"
fi
if [ -n "$WEB_HOST" ]; then
    echo "   Web:      https://$WEB_HOST/creator/"
else
    echo "   Web:      https://<your karaoke host>/creator/"
fi
