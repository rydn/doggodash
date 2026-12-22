#!/usr/bin/env bash
# One-time root preparation of a Linux (Ubuntu) DoggoDash host. Everything after it runs as the
# service user without sudo (deploy/linux/install.sh). Safe to run again.
#
# Usage: sudo deploy/linux/bootstrap-root.sh --user USER --data-uuid UUID [options]
#   --user USER          the service user (owns the data mount, runs the systemd user services)
#   --data-uuid UUID     filesystem UUID of the data partition (lsblk -o NAME,UUID); mounted
#                        at --mount by /etc/fstab, nofail
#   --mount DIR          default: /srv/doggodash
#   --lan-cidr CIDR      IPv4 LAN allowed to reach ssh, plus IPv6 link-local and ULA (default:
#                        ssh from anywhere); the tailnet can always reach it
#   --no-tailscale       skip installing Tailscale
#
# It: installs the apt packages; mounts the data partition at boot (the bare mount point is made
# immutable so nothing can write to the root disk while the partition is missing); enables
# lingering for USER so its services start at boot without a login; stops the laptop sleeping
# (lid close ignored, sleep targets masked) and Wi-Fi power saving; turns off the apt ntfy
# service; enables ufw (deny incoming except ssh and the tailnet); installs Tailscale and runs
# `tailscale up --operator=USER` (prints a login URL).
set -euo pipefail

user="" uuid="" mount="/srv/doggodash" lan="" tailscale=1
die() { printf 'bootstrap-root: %s\n' "$*" >&2; exit 1; }
usage() { sed -n '2,19p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; }
while [ $# -gt 0 ]; do
  case "$1" in
    --user) user="${2:?}"; shift 2 ;;
    --data-uuid) uuid="${2:?}"; shift 2 ;;
    --mount) mount="${2:?}"; shift 2 ;;
    --lan-cidr) lan="${2:?}"; shift 2 ;;
    --no-tailscale) tailscale=0; shift ;;
    -h | --help) usage; exit 0 ;;
    *) die "unknown option $1" ;;
  esac
done
[ "$(id -u)" -eq 0 ] || die "run with sudo"
if [ -z "$user" ] || ! id "$user" >/dev/null 2>&1; then die "--user must name an existing user"; fi
case "$uuid" in '' | *[!0-9a-fA-F-]*) die "--data-uuid must be a filesystem UUID" ;; esac
case "$mount" in /*) ;; *) die "--mount must be absolute" ;; esac

echo "== packages"
export DEBIAN_FRONTEND=noninteractive
apt-get update -q
apt-get install -y -q git curl ca-certificates build-essential pkg-config ffmpeg sqlite3 jq \
  vulkan-tools ntfy ufw unattended-upgrades

echo "== data partition"
dev="/dev/disk/by-uuid/$uuid"
[ -e "$dev" ] || die "no partition with UUID $uuid"
fstype="$(blkid -s TYPE -o value "$dev")"
if ! mountpoint -q "$mount"; then
  mkdir -p "$mount"
  # Immutable while unmounted: a missing disk makes writes fail instead of filling the root disk.
  chattr +i "$mount" 2>/dev/null || true
fi
if ! grep -q "UUID=$uuid" /etc/fstab; then
  printf 'UUID=%s %s %s defaults,noatime,nofail,x-systemd.device-timeout=30s 0 2\n' \
    "$uuid" "$mount" "$fstype" >>/etc/fstab
  systemctl daemon-reload
fi
mountpoint -q "$mount" || mount "$mount"
mountpoint -q "$mount" || die "$mount did not mount"
chown "$user:$user" "$mount"
chmod 0750 "$mount"

echo "== services at boot without a login"
loginctl enable-linger "$user"

echo "== no sleep"
mkdir -p /etc/systemd/logind.conf.d
cat >/etc/systemd/logind.conf.d/doggodash-no-sleep.conf <<'EOF'
[Login]
HandleLidSwitch=ignore
HandleLidSwitchExternalPower=ignore
HandleLidSwitchDocked=ignore
HandleSuspendKey=ignore
HandleHibernateKey=ignore
IdleAction=ignore
EOF
systemctl mask sleep.target suspend.target hibernate.target hybrid-sleep.target >/dev/null

echo "== wifi power saving off"
# A server on Wi-Fi (Intel iwlwifi especially) goes silent under load with power saving on:
# NetworkManager stays "connected" while nothing gets through.
if [ -d /etc/NetworkManager/conf.d ]; then
  printf '[connection]\nwifi.powersave = 2\n' >/etc/NetworkManager/conf.d/zz-doggodash-wifi-powersave.conf
  systemctl reload NetworkManager 2>/dev/null || true
fi
if [ -d /sys/module/iwlwifi ]; then
  printf 'options iwlwifi power_save=0\noptions iwlmvm power_scheme=1\n' >/etc/modprobe.d/doggodash-iwlwifi.conf
fi
for dev in /sys/class/net/*/wireless; do
  [ -e "$dev" ] || continue
  iw dev "$(basename "$(dirname "$dev")")" set power_save off 2>/dev/null || true
done

echo "== ntfy system service off (DoggoDash runs its own ntfy as a user service)"
if systemctl list-unit-files ntfy.service >/dev/null 2>&1; then
  systemctl disable --now ntfy.service >/dev/null 2>&1 || true
fi

echo "== firewall"
ufw default deny incoming >/dev/null
ufw default allow outgoing >/dev/null
# ssh must never be locked out: the LAN over IPv4 and IPv6 (ssh to a .local name or a
# dual-stack host often picks IPv6: link-local fe80::/10 and the router's ULA fc00::/7), and
# anything on the tailnet. `allow`, never `limit`: deploys open many ssh connections quickly.
if [ -n "$lan" ]; then
  ufw allow from "$lan" to any port 22 proto tcp >/dev/null
  ufw allow from fe80::/10 to any port 22 proto tcp >/dev/null
  ufw allow from fc00::/7 to any port 22 proto tcp >/dev/null
else
  ufw allow 22/tcp >/dev/null
fi
ufw allow in on tailscale0 >/dev/null
ufw logging low >/dev/null
ufw --force enable >/dev/null
ufw status | sed -n '1,12p'

if [ "$tailscale" -eq 1 ]; then
  echo "== tailscale"
  if ! command -v tailscale >/dev/null; then
    curl -fsSL https://tailscale.com/install.sh | sh
  fi
  systemctl enable --now tailscaled
  if ! tailscale status >/dev/null 2>&1; then
    echo "Open the URL below to add this host to your tailnet:"
    tailscale up --operator="$user"
  else
    tailscale set --operator="$user"
  fi
  tailscale status | head -3
fi

echo "== done. Reboot once so the lid and sleep settings apply: sudo reboot"
