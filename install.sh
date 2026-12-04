#!/bin/bash
# Installs Surface Fan Control: the top-bar extension for you, and the fan service for the system.
# Run it as your normal user; it asks for your password (sudo) for the system part.
#
#     ./install.sh
#
# Afterwards log out and back in once, so GNOME Shell picks up the new extension.
set -euo pipefail

if [ "$(id -u)" -eq 0 ]; then
    echo "Run this as your normal user, not with sudo: the extension is installed into your home." >&2
    exit 1
fi

here="$(cd "$(dirname "$0")" && pwd)"
uuid="surface-fan-control@hamed"
dest="${XDG_DATA_HOME:-$HOME/.local/share}/gnome-shell/extensions/$uuid"

echo "1/3  Top-bar extension -> $dest"
mkdir -p "$dest"
cp -rT "$here/extension/$uuid" "$dest"
if ! gnome-extensions enable "$uuid" 2>/dev/null; then
    # the running shell does not know the extension yet: put it on the enabled list directly
    python3 - "$uuid" <<'EOF'
import ast, subprocess, sys
uuid = sys.argv[1]
current = subprocess.run(["gsettings", "get", "org.gnome.shell", "enabled-extensions"],
                         capture_output=True, text=True, check=True).stdout.strip()
enabled = ast.literal_eval(current.removeprefix("@as ")) if current else []
if uuid not in enabled:
    subprocess.run(["gsettings", "set", "org.gnome.shell", "enabled-extensions", str(enabled + [uuid])], check=True)
EOF
fi

echo "2/3  Fan service (needs your password)"
sudo install -m 755 "$here/daemon/surface-fan-daemon.py" /usr/local/sbin/surface-fan-daemon
sudo install -m 755 "$here/cli/surface-fanctl" /usr/local/bin/surface-fanctl
sudo install -m 644 "$here/daemon/surface-fan-control.service" /etc/systemd/system/surface-fan-control.service
sudo systemctl daemon-reload
sudo systemctl enable surface-fan-control.service
sudo systemctl restart surface-fan-control.service

echo "3/3  Check"
sleep 2
if surface-fanctl; then
    echo
    echo "The fan service is running. Log out and back in once to see the fan icon in the top bar."
else
    echo
    echo "The fan service did not answer. Look at:  systemctl status surface-fan-control" >&2
    exit 1
fi
