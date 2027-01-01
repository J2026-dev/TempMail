#!/usr/bin/env bash
set -Eeuo pipefail
umask 077
repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
root="$(mktemp -d)"
trap 'rm -rf -- "$root"' EXIT
export TEMPMAIL_DIR="$root" CADDY_DATA_DIR="$root/caddy" TLS_OUTPUT_DIR="$root/tls"
export WEB_DOMAIN=web.example.test SMTP_HOSTNAME=old.example.test
export APP_UID="$(id -u)" APP_GID="$(id -g)"
sync_script="$repo/docker/tls-sync.sh"
cert() {
  local dir="$CADDY_DATA_DIR/certificates/$1/$2"
  mkdir -p "$dir"
  openssl req -newkey rsa:2048 -x509 -nodes -days 1 -subj "/CN=$2" \
    -addext "subjectAltName=$3" -keyout "$dir/$2.key" -out "$dir/$2.crt" 2>/dev/null
}
cert issuer1 "$SMTP_HOSTNAME" "DNS:$SMTP_HOSTNAME"
sh "$sync_script" --once
sh "$sync_script" --check "$SMTP_HOSTNAME"
old="$(sha256sum "$TLS_OUTPUT_DIR/tls.crt")"
SMTP_HOSTNAME=new.example.test
if sh "$sync_script" --check "$SMTP_HOSTNAME"; then exit 1; fi
cert issuer1 "$WEB_DOMAIN" "DNS:$WEB_DOMAIN"
if sh "$sync_script" --once; then exit 1; fi
cert issuer1 "$SMTP_HOSTNAME" "DNS:$SMTP_HOSTNAME"
cp "$TLS_OUTPUT_DIR/tls.key" "$CADDY_DATA_DIR/certificates/issuer1/$SMTP_HOSTNAME/$SMTP_HOSTNAME.key"
if sh "$sync_script" --once; then exit 1; fi
[[ "$(sha256sum "$TLS_OUTPUT_DIR/tls.crt")" == "$old" ]]
# Run the real management wait loop with local certificate checks only.
source "$repo/scripts/manage.sh"
docker() {
  [[ "$*" == "exec tempmail-tls-sync /bin/sh /opt/tempmail/tls-sync.sh --check $SMTP_HOSTNAME" ]] || exit 1
  sh "$sync_script" --check "$6"
}
attempts=0
sleep() {
  attempts=$((attempts+1))
  [[ "$attempts" == 1 ]] || exit 1
  cert issuer1 "$WEB_DOMAIN" "DNS:$WEB_DOMAIN,DNS:$SMTP_HOSTNAME,DNS:sibling.example.test"
  sh "$sync_script" --once
}
wait_smtp_tls "$SMTP_HOSTNAME"
[[ "$attempts" == 1 && "$(stat -c '%a' "$TLS_OUTPUT_DIR/tls.key")" == 600 ]]
SMTP_HOSTNAME=sibling.example.test
sh "$sync_script" --check "$SMTP_HOSTNAME"
if sh "$sync_script" --check unrelated.example.test; then exit 1; fi
printf 'SMTP TLS hostname, key pair, SAN and management wait checks passed\n'
