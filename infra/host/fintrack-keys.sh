#!/bin/bash
# FinTrack 2 – host key protection (plan §14.2). Run as root on the server.
#
#   fintrack-keys.sh detect             → prints tpm2 | tpm12 | none
#   fintrack-keys.sh seal  <keys-dir>   → seals the generated key tree into $STATE/keys.sealed and wipes the plain copy
#   fintrack-keys.sh unseal             → unseals into tmpfs $RUN (called at boot by fintrack-keys.service)
#
# TPM 2.0 → systemd-creds (bound to this machine's TPM).
# TPM 1.2 → TrouSerS (tpm_sealdata / tpm_unsealdata; needs packages trousers + tpm-tools and the tcsd service).
# none    → the key tree stays as a root-only file (weaker – the status screen shows it).
# What a TPM gives: copying the disk / volumes / backups to another machine yields nothing.
# What it does NOT give: protection from root on THIS running machine (that is what the watchdog
# alerts and the other layers are for).
set -euo pipefail
STATE=${FINTRACK_KEY_STATE:-/var/lib/fintrack2}
RUN=${FINTRACK_KEY_RUN:-/run/fintrack2-keys}
mkdir -p "$STATE"; chmod 700 "$STATE"

detect() {
  if [ -e /dev/tpmrm0 ] && command -v systemd-creds >/dev/null && systemd-creds has-tpm2 >/dev/null 2>&1; then echo tpm2; return; fi
  if [ -e /dev/tpm0 ] && [ "$(cat /sys/class/tpm/tpm0/tpm_version_major 2>/dev/null || echo 0)" = "1" ] && command -v tpm_sealdata >/dev/null; then echo tpm12; return; fi
  if [ -e /dev/tpm0 ] && [ "$(cat /sys/class/tpm/tpm0/tpm_version_major 2>/dev/null || echo 0)" = "1" ]; then echo "tpm12-missing-tools"; return; fi
  echo none
}

seal() {
  local src=$1 mode tarball
  mode=$(detect)
  tarball=$(mktemp); trap 'shred -u "$tarball" 2>/dev/null || true' EXIT
  tar -C "$src" -cf "$tarball" .
  case "$mode" in
    tpm2)  systemd-creds encrypt --with-key=tpm2 --name=fintrack2-keys "$tarball" "$STATE/keys.sealed" ;;
    tpm12) # SRK with the well-known secret (-z). If ownership was taken with another SRK password,
           # clear the TPM in the BIOS and run: tpm_takeownership -z -y   (see SETUP_GUIDE).
           tpm_sealdata -z -i "$tarball" -o "$STATE/keys.sealed" ;;
    tpm12-missing-tools) echo "TPM 1.2 found but trousers/tpm-tools are not installed: apt install trousers tpm-tools" >&2; exit 2 ;;
    *)     cp "$tarball" "$STATE/keys.tar"; chmod 600 "$STATE/keys.tar"; mode=file ;;
  esac
  echo "$mode" > "$STATE/mode"
  find "$src" -type f -exec shred -u {} + 2>/dev/null || true
  echo "sealed with: $mode"
}

unseal() {
  local mode tarball
  mode=$(cat "$STATE/mode")
  mountpoint -q "$RUN" || { mkdir -p "$RUN"; mount -t tmpfs -o size=4m,mode=0711,noexec,nosuid,nodev tmpfs "$RUN"; }
  tarball=$(mktemp -p "$RUN"); trap 'shred -u "$tarball" 2>/dev/null || true' EXIT
  case "$mode" in
    tpm2)  systemd-creds decrypt --name=fintrack2-keys "$STATE/keys.sealed" "$tarball" ;;
    tpm12) tpm_unsealdata -z -i "$STATE/keys.sealed" -o "$tarball" ;;
    file)  cp "$STATE/keys.tar" "$tarball" ;;
  esac
  tar -C "$RUN" -xpf "$tarball"
  echo "$mode" > "$RUN/.mode"
  echo "unsealed ($mode) into $RUN"
}

case "${1:-}" in
  detect) detect ;;
  seal) seal "${2:?keys dir}" ;;
  unseal) unseal ;;
  *) echo "usage: $0 detect|seal <dir>|unseal" >&2; exit 1 ;;
esac
