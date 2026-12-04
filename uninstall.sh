#!/bin/bash
# Removes Surface Fan Control. Run as your normal user; it asks for your password for the system part.
# The fan goes back to the EC's own curve when the service stops.
set -euo pipefail

if [ "$(id -u)" -eq 0 ]; then
    echo "Run this as your normal user, not with sudo." >&2
    exit 1
fi

uuid="surface-fan-control@hamed"
dest="${XDG_DATA_HOME:-$HOME/.local/share}/gnome-shell/extensions/$uuid"

gnome-extensions disable "$uuid" 2>/dev/null || true
if [ -d "$dest" ]; then
    rm -r -- "$dest"
fi

sudo systemctl disable --now surface-fan-control.service 2>/dev/null || true
sudo rm -f /etc/systemd/system/surface-fan-control.service /usr/local/sbin/surface-fan-daemon /usr/local/bin/surface-fanctl
sudo systemctl daemon-reload
echo "Removed. Saved curves are kept in /var/lib/surface-fan-control (delete that folder to forget them)."
