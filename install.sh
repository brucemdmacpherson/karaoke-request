#!/bin/bash
# ============================================================
# KARAOKE REQUEST SYSTEM v3.9.16 - install.sh (Ubuntu)
#
# One script for install, update, rollback, and owner password
# reset. Run it from the extracted v3.9.16 folder:
#
#   sudo ./install.sh                     fresh install, or update
#                                         an existing install
#   sudo ./install.sh rollback            restore the last backup
#   sudo ./install.sh reset-owner-password
#   sudo ./install.sh setup-web           nginx + firewall + HTTPS
#                                         (needs a domain name)
#
# What it does:
#   - Installs Node.js 20 LTS if missing or older than 20
#     (via NodeSource on Ubuntu/Debian; otherwise it tells you
#     to install Node 20+ from https://nodejs.org)
#   - Copies the v3.9.16 files into /opt/karaoke-system
#   - NEVER touches your data: songs.json, accounts.json, and
#     hosts/ (venues, queues, history, settings) are left alone
#   - On update, backs up the current code first, under
#     /opt/karaoke-system/backups/<timestamp>/ ('latest' points
#     at the newest one)
#   - Creates the owner login in /opt/karaoke-system/.env on a
#     fresh install (prompts, or uses OWNER_USERNAME and
#     OWNER_PASSWORD from the environment for automation). If you
#     skip it, the first-run setup wizard creates the owner
#     account in the browser instead.
#   - Installs and starts the systemd service 'karaoke'
#   - Optionally (setup-web, or at the end of an install) sets up
#     nginx as a reverse proxy, the UFW firewall, and a free
#     Let's Encrypt HTTPS certificate for your domain.
#
# Environment overrides (mostly for testing/automation):
#   APP_DIR, SERVICE_USER, SKIP_SYSTEMD=1,
#   OWNER_USERNAME, OWNER_PASSWORD,
#   DOMAIN, ADMIN_EMAIL, SETUP_WEB=yes|no, ENABLE_UFW=yes|no
# ============================================================
set -e

APP_DIR="${APP_DIR:-/opt/karaoke-system}"
SRC_DIR="$(cd "$(dirname "$0")" && pwd)"
BACKUP_ROOT="$APP_DIR/backups"
SERVICE_FILE="/etc/systemd/system/karaoke.service"

# --- helpers ---
die() { echo "❌ $*" >&2; exit 1; }

# The version is single-sourced in package.json (the only
# hand-maintained stamp); read it from there instead of carrying
# a copy in this script, so a release never has to sync the two.
VERSION="$(sed -n 's/^[[:space:]]*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$SRC_DIR/package.json" | head -n 1)"
[ -n "$VERSION" ] || die "Could not read the version from $SRC_DIR/package.json"

require_root() {
    if [ "$EUID" -ne 0 ]; then
        die "Please run as root (use sudo ./install.sh)"
    fi
}

check_files() {
    for f in "server.js" "package.json" "karaoke.service" "public/index.html" "public/venueid.html" "public/admin.html" "public/queue.html" "public/setup.html" "public/player/index.html" "public/vendor/tailwind.js" "public/vendor/qrcode.min.js"; do
        [ -f "$SRC_DIR/$f" ] || die "Missing $SRC_DIR/$f - run this script from the extracted v3.9.16 folder."
    done
}

node_major() {
    node --version 2>/dev/null | sed 's/^v//; s/\..*//' || echo 0
}

ensure_node() {
    if command -v node >/dev/null 2>&1; then
        local major
        major="$(node_major)"
        if [ "$major" -ge 20 ] 2>/dev/null; then
            echo "✅ Node $(node --version) already installed."
            return
        fi
        echo "⚠️  Node $major is too old (need 20+). Upgrading to Node 20 LTS..."
    else
        echo "📥 Node.js not found. Installing Node 20 LTS..."
    fi
    if ! command -v apt-get >/dev/null 2>&1; then
        die "Cannot install Node automatically (no apt). Install Node 20+ from https://nodejs.org, then re-run this script."
    fi
    apt-get update -qq
    apt-get install -y -qq curl ca-certificates gnupg >/dev/null
    curl -fsSL https://deb.nodesource.com/setup_20.x | bash -
    apt-get install -y -qq nodejs
    echo "✅ Node $(node --version) installed."
}

existing_service_user() {
    if [ -f "$SERVICE_FILE" ]; then
        grep -E '^User=' "$SERVICE_FILE" | head -1 | cut -d= -f2 | tr -d ' ' || true
    fi
    return 0
}

# Install (or refresh) the systemd unit. Keeps the User from the
# existing unit if there is one; otherwise runs as a dedicated
# 'karaoke' system user created here.
install_service() {
    if [ "$SKIP_SYSTEMD" = "1" ]; then
        echo "ℹ️  SKIP_SYSTEMD=1: not installing the systemd service."
        return
    fi
    if ! command -v systemctl >/dev/null 2>&1; then
        echo "ℹ️  systemctl not found; skipping service install."
        echo "   Start it manually with: cd $APP_DIR && node server.js"
        return
    fi
    local user="$SERVICE_USER"
    if [ -z "$user" ]; then user="$(existing_service_user)"; fi
    if [ -z "$user" ]; then
        user="karaoke"
        if ! id "$user" >/dev/null 2>&1; then
            useradd --system --home-dir "$APP_DIR" --no-create-home --shell /usr/sbin/nologin "$user"
            echo "✅ Created system user '$user'."
        fi
    fi
    SERVICE_USER="$user"
    local node_bin
    node_bin="$(command -v node)"
    sed -e "s|^User=.*|User=$user|" \
        -e "s|^Group=.*|Group=$user|" \
        -e "s|^WorkingDirectory=.*|WorkingDirectory=$APP_DIR|" \
        -e "s|^ExecStart=.*|ExecStart=$node_bin server.js|" \
        "$SRC_DIR/karaoke.service" > "$SERVICE_FILE"
    chown -R "$user:$user" "$APP_DIR"
    systemctl daemon-reload
    systemctl enable karaoke >/dev/null
    echo "✅ Systemd service installed (runs as $user, enabled at boot)."
}

restart_service() {
    if [ "$SKIP_SYSTEMD" = "1" ]; then
        echo "ℹ️  SKIP_SYSTEMD=1: not restarting any service. Start it with: cd $APP_DIR && node server.js"
        return
    fi
    if command -v systemctl >/dev/null 2>&1 && [ -f "$SERVICE_FILE" ]; then
        systemctl restart karaoke
        echo "✅ Service restarted."
    else
        echo "ℹ️  Start it with: cd $APP_DIR && node server.js"
    fi
}

stop_service() {
    if [ "$SKIP_SYSTEMD" = "1" ]; then return; fi
    if command -v systemctl >/dev/null 2>&1 && [ -f "$SERVICE_FILE" ]; then
        systemctl stop karaoke 2>/dev/null || true
    fi
}

# Set up public web access: nginx reverse proxy, UFW firewall, and a
# free Let's Encrypt HTTPS certificate for the domain singers use.
# Needs: a domain name whose DNS already points at this server.
# Can be re-run later (e.g. once DNS is ready).
setup_web() {
    echo "========================================="
    echo " 🌐 Public web access (nginx + HTTPS)"
    echo "========================================="
    require_root
    [ -f "$SRC_DIR/karaoke.nginx" ] || die "Missing $SRC_DIR/karaoke.nginx - run this script from the extracted v3.6 folder."
    if ! command -v apt-get >/dev/null 2>&1; then
        die "setup-web needs apt (Ubuntu/Debian). On another distro, install nginx + certbot yourself and copy karaoke.nginx to your nginx sites."
    fi
    local domain="${DOMAIN:-}"
    local email="${ADMIN_EMAIL:-}"
    if [ -z "$domain" ]; then
        if [ -t 0 ]; then
            read -r -p "Domain singers will use (e.g. karaoke.example.com, blank = skip): " domain
        fi
        if [ -z "$domain" ]; then
            echo "ℹ️  No domain given, skipping web setup. Singers can still use http://<this-server>:12345/ directly."
            return
        fi
    fi
    if [ -z "$email" ] && [ -t 0 ]; then
        read -r -p "Email for the certificate (Let's Encrypt expiry notices, blank = none): " email
    fi
    # Validate the domain before it goes into sed (a '/' or '&' in
    # it would corrupt the nginx config) and into nginx itself.
    if ! [[ "$domain" =~ ^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$ ]] || [[ "$domain" == *..* ]]; then
        die "Not a valid domain name: $domain"
    fi

    echo "📥 Installing nginx and certbot ..."
    apt-get update -qq
    apt-get install -y -qq nginx python3-certbot-nginx curl >/dev/null
    echo "✅ nginx and certbot installed."

    # nginx site: proxy the domain to the app on localhost.
    sed "s/__DOMAIN__/$domain/g" "$SRC_DIR/karaoke.nginx" > /etc/nginx/sites-available/karaoke
    ln -sf /etc/nginx/sites-available/karaoke /etc/nginx/sites-enabled/karaoke
    nginx -t || die "nginx config test failed. Fix /etc/nginx/sites-available/karaoke and re-run."
    systemctl reload nginx
    echo "✅ nginx is proxying $domain to the app."

    # The app only needs to listen on localhost now; nginx is the
    # public front door. (Restarted below.)
    set_env_value BIND_HOST 127.0.0.1

    # Firewall: SSH first (so you cannot lock yourself out), then
    # HTTP/HTTPS. Ask unless ENABLE_UFW is set.
    local enable_ufw="${ENABLE_UFW:-}"
    if [ -z "$enable_ufw" ] && [ -t 0 ]; then
        read -r -p "Enable the UFW firewall (allows SSH 22, HTTP 80, HTTPS 443)? [Y/n]: " answer
        case "$answer" in
            n|N|no|NO) enable_ufw="no";;
            *) enable_ufw="yes";;
        esac
    fi
    if [ "$enable_ufw" = "yes" ]; then
        if ! command -v ufw >/dev/null 2>&1; then
            apt-get install -y -qq ufw >/dev/null
        fi
        # SSH port: if you SSH in on a custom port and we only allow
        # 22, enabling UFW locks you out. Ask (env SSH_PORT wins).
        local ssh_port="${SSH_PORT:-22}"
        if [ -t 0 ] && [ -z "${SSH_PORT:-}" ]; then
            read -r -p "SSH port to allow through the firewall (default 22): " answer
            [ -n "$answer" ] && ssh_port="$answer"
        fi
        if ! [[ "$ssh_port" =~ ^[0-9]+$ ]] || [ "$ssh_port" -lt 1 ] || [ "$ssh_port" -gt 65535 ]; then
            die "SSH port must be a number from 1 to 65535 (got: $ssh_port)."
        fi
        ufw allow "$ssh_port"/tcp >/dev/null
        ufw allow 80/tcp >/dev/null
        ufw allow 443/tcp >/dev/null
        ufw --force enable >/dev/null
        echo "✅ Firewall enabled (SSH $ssh_port, HTTP 80, HTTPS 443 allowed)."
    else
        echo "ℹ️  Firewall left as-is. If you enable UFW later, allow 22, 80, and 443."
    fi

    # HTTPS certificate. Needs the domain's DNS pointing here already.
    echo "🔒 Requesting a Let's Encrypt certificate for $domain ..."
    local cert_args=(--nginx -d "$domain" --non-interactive --agree-tos)
    if [ -n "$email" ]; then
        cert_args+=(-m "$email")
    else
        cert_args+=(--register-unsafely-without-email)
    fi
    if certbot "${cert_args[@]}"; then
        echo "✅ HTTPS is live: https://$domain/"
    else
        # v3.7 (H2): a failed certbot used to print a quiet warning
        # and carry on as if the site was fine. HTTPS is the whole
        # point of setup-web: fail LOUD and stop, so the operator
        # cannot miss it. Usually the domain's DNS does not point
        # at this server yet; fix DNS and re-run setup-web.
        echo "==================================================" >&2
        echo "❌❌❌ CERTBOT FAILED - NO HTTPS CERTIFICATE ❌❌❌" >&2
        echo "==================================================" >&2
        echo "certbot could not issue a certificate for $domain." >&2
        echo "The site is NOT secured. Check DNS for $domain," >&2
        echo "then re-run: sudo ./install.sh setup-web" >&2
        echo "==================================================" >&2
        die "setup-web failed: certbot could not issue a certificate for $domain"
    fi

    restart_service
    echo ""
    echo "🌐 Singers: https://$domain/ (or http://$domain/ until the certificate is issued)"
    echo "   Admin:   https://$domain/admin"
}

gen_password() {
    tr -dc 'A-Za-z0-9' < /dev/urandom | head -c 12
}

# Set up /opt/karaoke-system/.env with the owner login.
# Fresh install: use OWNER_USERNAME/OWNER_PASSWORD from the
# environment when given; otherwise ask, and if the user leaves the
# username blank, skip .env entirely and let the first-run setup
# wizard create the owner account in the browser.
# Update with an .env that has no OWNER_PASSWORD: offer to set one,
# otherwise the v3 server falls back to the existing ADMIN_PASSWORD.
setup_env() {
    local env_file="$APP_DIR/.env"
    if [ -f "$env_file" ] && grep -q '^OWNER_PASSWORD=' "$env_file"; then
        echo "✅ .env already has an owner password; leaving it alone."
        return
    fi
    local username="${OWNER_USERNAME:-}"
    local password="$OWNER_PASSWORD"
    if [ -n "$username" ] && [ -n "$password" ]; then
        echo "✅ Using owner username/password from the environment."
    elif [ -t 0 ]; then
        if [ -f "$env_file" ]; then
            echo ""
            echo "Your .env has no OWNER_PASSWORD, so the owner account would fall"
            echo "back to your old ADMIN_PASSWORD. Recommended: set an owner password now."
            read -r -p "Set an owner password now? [Y/n]: " answer
            case "$answer" in
                n|N|no|NO) echo "ℹ️  Keeping the ADMIN_PASSWORD fallback. If ADMIN_PASSWORD is not set either, no owner account is created and owner login stays disabled until you set OWNER_PASSWORD in the server .env and restart. Change the password later in the dashboard (account menu > Change Password)."; return;;
            esac
            username="admin"
        else
            echo ""
            echo "Owner login: type a username to create it now, or leave it blank"
            echo "and the first-run setup wizard will create it in your browser."
            read -r -p "Owner username (blank = use the web setup wizard): " username
            if [ -z "$username" ]; then
                echo "ℹ️  No .env created. Open http://<this-server>:12345/ after install and follow the setup wizard."
                return
            fi
        fi
        read -r -s -p "Owner password (blank = generate one): " password
        echo ""
        if [ -z "$password" ]; then
            password="$(gen_password)"
            echo "🔑 Generated owner password: $password  (write it down!)"
        fi
    else
        if [ -f "$env_file" ]; then
            echo "ℹ️  Keeping your existing .env. The owner account will use your ADMIN_PASSWORD; if that is not set either, owner login stays disabled until you set OWNER_PASSWORD in the server .env and restart. Change it later in the dashboard (account menu > Change Password)."
            return
        fi
        # Non-interactive fresh install: generate owner credentials
        # instead of leaving the server ownerless. An ownerless server
        # lets anyone who reaches port 12345 claim the owner account
        # through the setup wizard before you do.
        username="admin"
        [ -z "$password" ] && password="$(gen_password)"
        echo ""
        echo "🔑 Generated owner login (no credentials were given):"
        echo "   Username: $username"
        echo "   Password: $password"
        echo "   (Saved to $env_file. Change it later in the dashboard.)"
    fi
    {
        echo "# Owner account for the karaoke system. Used only on FIRST boot to"
        echo "# create the owner account; afterwards, change the password in the"
        echo "# admin dashboard (account menu > Change Password)."
        echo "OWNER_USERNAME=$username"
        echo "OWNER_PASSWORD=$password"
    } >> "$env_file"
    chmod 600 "$env_file" 2>/dev/null || true
    echo "✅ Owner login saved to $env_file (username: $username)."
}

# Set or replace a KEY=value line in .env (adds it if missing).
set_env_value() {
    local env_file="$APP_DIR/.env" key="$1" value="$2"
    touch "$env_file"
    if grep -q "^${key}=" "$env_file"; then
        sed -i "s|^${key}=.*|${key}=${value}|" "$env_file"
    else
        echo "${key}=${value}" >> "$env_file"
    fi
    chmod 600 "$env_file" 2>/dev/null || true
}

backup_current() {
    local stamp backup_dir
    stamp="$(date +%Y%m%d-%H%M%S)"
    backup_dir="$BACKUP_ROOT/$stamp"
    mkdir -p "$backup_dir/public"
    echo "📦 Backing up current version to $backup_dir ..."
    [ -f "$APP_DIR/server.js" ] && cp "$APP_DIR/server.js" "$backup_dir/server.js"
    [ -f "$APP_DIR/package.json" ] && cp "$APP_DIR/package.json" "$backup_dir/package.json"
    [ -f "$APP_DIR/public/admin.html" ] && cp "$APP_DIR/public/admin.html" "$backup_dir/public/admin.html"
    [ -f "$APP_DIR/public/index.html" ] && cp "$APP_DIR/public/index.html" "$backup_dir/public/index.html"
    [ -f "$APP_DIR/public/venueid.html" ] && cp "$APP_DIR/public/venueid.html" "$backup_dir/public/venueid.html"
    [ -d "$APP_DIR/public/assets" ] && cp -r "$APP_DIR/public/assets" "$backup_dir/public/assets"
    [ -f "$APP_DIR/public/queue.html" ] && cp "$APP_DIR/public/queue.html" "$backup_dir/public/queue.html"
    [ -f "$APP_DIR/public/setup.html" ] && cp "$APP_DIR/public/setup.html" "$backup_dir/public/setup.html"
    [ -d "$APP_DIR/public/player" ] && cp -r "$APP_DIR/public/player" "$backup_dir/public/player"
    [ -d "$APP_DIR/public/vendor" ] && cp -r "$APP_DIR/public/vendor" "$backup_dir/public/vendor"
    [ -f "$APP_DIR/.env" ] && cp "$APP_DIR/.env" "$backup_dir/.env"
    [ -f "$APP_DIR/server-email.json" ] && cp "$APP_DIR/server-email.json" "$backup_dir/server-email.json"
    [ -f "$APP_DIR/server-settings.json" ] && cp "$APP_DIR/server-settings.json" "$backup_dir/server-settings.json"
    [ -f "$APP_DIR/setup.json" ] && cp "$APP_DIR/setup.json" "$backup_dir/setup.json"
    ln -sfn "$backup_dir" "$BACKUP_ROOT/latest"
    echo "✅ Backup done: $backup_dir"
}

do_install() {
    echo "========================================="
    echo " 🎤 Karaoke System v$VERSION"
    echo "========================================="
    require_root
    check_files
    ensure_node

    local is_update=0
    [ -f "$APP_DIR/server.js" ] && is_update=1
    if [ "$is_update" = "1" ]; then
        echo "🔄 Existing install found at $APP_DIR - updating."
        backup_current
    else
        echo "🆕 Fresh install to $APP_DIR."
    fi

    mkdir -p "$APP_DIR/public/uploads"
    echo "🚀 Installing v$VERSION files ..."
    cp "$SRC_DIR/server.js" "$APP_DIR/server.js"
    cp "$SRC_DIR/package.json" "$APP_DIR/package.json"
    cp "$SRC_DIR/public/index.html" "$APP_DIR/public/index.html"
    cp "$SRC_DIR/public/venueid.html" "$APP_DIR/public/venueid.html"
    rm -rf "$APP_DIR/public/assets"
    cp -r "$SRC_DIR/public/assets" "$APP_DIR/public/assets"
    cp "$SRC_DIR/public/admin.html" "$APP_DIR/public/admin.html"
    cp "$SRC_DIR/public/queue.html" "$APP_DIR/public/queue.html"
    cp "$SRC_DIR/public/setup.html" "$APP_DIR/public/setup.html"
    # v3.9.1: the browser player (public/player/) and the vendored
    # libraries (public/vendor/) are code dirs, replaced wholesale
    # so no stale files survive an update.
    rm -rf "$APP_DIR/public/player" "$APP_DIR/public/vendor"
    cp -r "$SRC_DIR/public/player" "$APP_DIR/public/player"
    cp -r "$SRC_DIR/public/vendor" "$APP_DIR/public/vendor"

    echo "📥 Installing node dependencies ..."
    (cd "$APP_DIR" && npm install --omit=dev --ignore-scripts)

    setup_env
    # v3.7 (H2): the server defaults to localhost-only anyway, but
    # pin it in .env on every install/update so an old .env (or a
    # hand-edited one) can never leave port 12345 open on the LAN.
    set_env_value BIND_HOST 127.0.0.1
    install_service
    restart_service

    local ip
    ip="$(hostname -I 2>/dev/null | awk '{print $1}')"
    [ -z "$ip" ] && ip="<your-server-ip>"
    echo ""
    echo "========================================="
    echo " ✅ Karaoke System v$VERSION is live."
    echo ""
    echo "   Admin:  http://$ip:12345/admin"
    echo "   Singers: http://$ip:12345/ (or scan a venue QR code)"
    echo ""
    if [ "$is_update" = "1" ]; then
        echo "   First v3 boot creates the owner account and migrates"
        echo "   your v2 data automatically. Log in with your owner"
        echo "   username/password, then create host accounts from"
        echo "   the 👥 Hosts button."
    elif [ -f "$APP_DIR/.env" ] && grep -q '^OWNER_PASSWORD=' "$APP_DIR/.env"; then
        echo "   Log in with the owner username/password saved in"
        echo "   $APP_DIR/.env, then create host accounts from"
        echo "   the 👥 Hosts button."
    else
        echo "   No owner account exists yet. Open this address in a"
        echo "   browser and follow the setup wizard to create it:"
        echo "   http://$ip:12345/"
        echo "   Do it right away: until an owner exists, anyone who"
        echo "   can reach that address can create the owner account."
    fi
    echo "   Check status: systemctl status karaoke"
    echo "   Watch logs:   journalctl -u karaoke -f"
    echo "========================================="

    # Offer the public web setup (nginx + firewall + HTTPS).
    local setup_web_answer="${SETUP_WEB:-}"
    if [ -z "$setup_web_answer" ] && [ -t 0 ]; then
        echo ""
        read -r -p "Set up public web access now (nginx + firewall + HTTPS for a domain)? [y/N]: " setup_web_answer
        case "$setup_web_answer" in
            y|Y|yes|YES) setup_web_answer="yes";;
            *) setup_web_answer="no";;
        esac
    fi
    if [ "$setup_web_answer" = "yes" ]; then
        setup_web
    else
        echo ""
        echo "ℹ️  Skipped web setup. Run it anytime with: sudo ./install.sh setup-web"
    fi
}

do_rollback() {
    echo "🔄 Rolling back to the last backup ..."
    require_root
    if [ ! -d "$BACKUP_ROOT/latest" ]; then
        die "No backup found at $BACKUP_ROOT/latest! Cannot revert."
    fi
    [ -f "$BACKUP_ROOT/latest/server.js" ] && cp "$BACKUP_ROOT/latest/server.js" "$APP_DIR/server.js"
    [ -f "$BACKUP_ROOT/latest/package.json" ] && cp "$BACKUP_ROOT/latest/package.json" "$APP_DIR/package.json"
    [ -f "$BACKUP_ROOT/latest/public/admin.html" ] && cp "$BACKUP_ROOT/latest/public/admin.html" "$APP_DIR/public/admin.html"
    [ -f "$BACKUP_ROOT/latest/public/index.html" ] && cp "$BACKUP_ROOT/latest/public/index.html" "$APP_DIR/public/index.html"
    [ -f "$BACKUP_ROOT/latest/public/venueid.html" ] && cp "$BACKUP_ROOT/latest/public/venueid.html" "$APP_DIR/public/venueid.html"
    [ -d "$BACKUP_ROOT/latest/public/assets" ] && { rm -rf "$APP_DIR/public/assets"; cp -r "$BACKUP_ROOT/latest/public/assets" "$APP_DIR/public/assets"; }
    [ -d "$BACKUP_ROOT/latest/public/assets" ] || rm -rf "$APP_DIR/public/assets"
    [ -f "$BACKUP_ROOT/latest/public/queue.html" ] && cp "$BACKUP_ROOT/latest/public/queue.html" "$APP_DIR/public/queue.html"
    [ -f "$BACKUP_ROOT/latest/public/setup.html" ] && cp "$BACKUP_ROOT/latest/public/setup.html" "$APP_DIR/public/setup.html"
    [ -d "$BACKUP_ROOT/latest/public/player" ] && { rm -rf "$APP_DIR/public/player"; cp -r "$BACKUP_ROOT/latest/public/player" "$APP_DIR/public/player"; }
    [ -d "$BACKUP_ROOT/latest/public/vendor" ] && { rm -rf "$APP_DIR/public/vendor"; cp -r "$BACKUP_ROOT/latest/public/vendor" "$APP_DIR/public/vendor"; }
    # If the backup predates the player/vendor dirs, remove them so
    # the rollback restores the previous state instead of leaving
    # orphaned files behind.
    [ -d "$BACKUP_ROOT/latest/public/player" ] || rm -rf "$APP_DIR/public/player"
    [ -d "$BACKUP_ROOT/latest/public/vendor" ] || rm -rf "$APP_DIR/public/vendor"
    [ -f "$BACKUP_ROOT/latest/.env" ] && cp "$BACKUP_ROOT/latest/.env" "$APP_DIR/.env"
    [ -f "$BACKUP_ROOT/latest/server-email.json" ] && cp "$BACKUP_ROOT/latest/server-email.json" "$APP_DIR/server-email.json"
    [ -f "$BACKUP_ROOT/latest/server-settings.json" ] && cp "$BACKUP_ROOT/latest/server-settings.json" "$APP_DIR/server-settings.json"
    [ -f "$BACKUP_ROOT/latest/setup.json" ] && cp "$BACKUP_ROOT/latest/setup.json" "$APP_DIR/setup.json"
    (cd "$APP_DIR" && npm install --omit=dev --ignore-scripts)
    restart_service
    echo "✅ Reverted to the backup. (songs.json, accounts.json, hosts/ were left alone on purpose.)"
}

do_reset_owner() {
    echo "🔑 Resetting the owner password ..."
    require_root
    local accounts_file="$APP_DIR/accounts.json"
    [ -f "$accounts_file" ] || die "No accounts file at $accounts_file. Is v3 installed? (The owner account is created on first v3 boot.)"
    local password="$OWNER_PASSWORD"
    if [ -z "$password" ]; then
        if [ -t 0 ]; then
            read -r -s -p "New owner password: " password
            echo ""
            [ -n "$password" ] || die "Password cannot be empty."
        else
            die "Set OWNER_PASSWORD in the environment, e.g. OWNER_PASSWORD='newpass' sudo ./install.sh reset-owner-password"
        fi
    fi
    stop_service
    APP_DIR="$APP_DIR" NEW_OWNER_PASSWORD="$password" node -e '
const fs = require("fs"), crypto = require("crypto");
const file = process.env.APP_DIR + "/accounts.json";
const accounts = JSON.parse(fs.readFileSync(file));
const owner = accounts.find(a => a.role === "owner");
if (!owner) { console.error("No owner account found."); process.exit(1); }
const salt = crypto.randomBytes(16).toString("hex");
const hash = crypto.scryptSync(process.env.NEW_OWNER_PASSWORD, salt, 64).toString("hex");
owner.passwordHash = "scrypt:" + salt + ":" + hash;
// Atomic write + owner-only permissions, like saveJson in server.js.
fs.writeFileSync(file + ".tmp", JSON.stringify(accounts));
fs.renameSync(file + ".tmp", file);
try { fs.chmodSync(file, 0o600); } catch (e) {}
console.log("Owner password reset for @" + owner.username);
'
    restart_service
    echo "✅ Done. Log in with the new password."
}

usage() {
    echo "Usage: sudo ./install.sh [install|rollback|reset-owner-password|setup-web]"
    echo "  (no argument)          fresh install or update"
    echo "  rollback               restore the last backup"
    echo "  reset-owner-password   set a new owner password"
    echo "  setup-web              nginx + firewall + HTTPS for a domain"
}

case "${1:-install}" in
    install|update|"") do_install ;;
    rollback) do_rollback ;;
    reset-owner-password) do_reset_owner ;;
    setup-web) setup_web ;;
    -h|--help|help) usage ;;
    *) usage; exit 1 ;;
esac
