#!/bin/sh
set -eu

log() { printf '[tempmail-tls-sync] %s\n' "$*"; }

umask 077
certificate_matches_host() {
  [ -s "$1" ] && [ -s "$2" ] || return 1
  node -e '
    const fs = require("node:fs");
    const { X509Certificate, createPrivateKey } = require("node:crypto");
    try {
      const [path, keyPath, host] = process.argv.slice(1);
      const cert = new X509Certificate(fs.readFileSync(path));
      if (!host || !cert.checkHost(host) || !cert.checkPrivateKey(createPrivateKey(fs.readFileSync(keyPath)))
          || Date.now() < Date.parse(cert.validFrom) || Date.now() >= Date.parse(cert.validTo)) process.exit(1);
    } catch { process.exit(1); }
  ' "$1" "$2" "$3" >/dev/null 2>&1
}

certificate_ready() {
  certificate_matches_host "$TLS_OUTPUT_DIR/tls.crt" "$TLS_OUTPUT_DIR/tls.key" "$SMTP_HOSTNAME"
}

# Called inside the sync container by both install and domain changes. A
# shared SAN certificate already valid for the new host need not change bytes.
if [ "${1:-}" = --check ]; then
  [ "$SMTP_HOSTNAME" = "$2" ] && certificate_ready || exit 1
  exit 0
fi
mkdir -p "$TLS_OUTPUT_DIR"

publish_once() {
  # Derive the key from the same certificate directory, never mix issuers.
  for name in "$SMTP_HOSTNAME" "$WEB_DOMAIN"; do
    src_crt="$(find "$CADDY_DATA_DIR" -type f -path "*/certificates/*/$name/$name.crt" -print 2>/dev/null |
      while IFS= read -r candidate; do
        if certificate_matches_host "$candidate" "${candidate%.crt}.key" "$SMTP_HOSTNAME"; then
          printf '%s' "$candidate"
          break
        fi
      done)"
    [ -z "$src_crt" ] || break
  done
  [ -n "$src_crt" ] || return 1
  src_key="${src_crt%.crt}.key"
  src_sum="$(cat "$src_crt" "$src_key" | sha256sum | awk '{print $1}')"
  if certificate_ready; then
    current_sum="$(cat "$TLS_OUTPUT_DIR/tls.crt" "$TLS_OUTPUT_DIR/tls.key" | sha256sum | awk '{print $1}')"
    [ "$src_sum" = "$current_sum" ] && return 0
  fi

  tmp_crt="$TLS_OUTPUT_DIR/.tls.crt.$$"
  tmp_key="$TLS_OUTPUT_DIR/.tls.key.$$"
  cp "$src_crt" "$tmp_crt" && cp "$src_key" "$tmp_key" || return 1
  certificate_matches_host "$tmp_crt" "$tmp_key" "$SMTP_HOSTNAME" || return 1
  chmod 0644 "$tmp_crt" && chmod 0600 "$tmp_key" || return 1
  chown "$APP_UID:$APP_GID" "$tmp_crt" "$tmp_key" || return 1
  mv -f "$tmp_crt" "$TLS_OUTPUT_DIR/tls.crt" && mv -f "$tmp_key" "$TLS_OUTPUT_DIR/tls.key" || return 1
  chown "$APP_UID:$APP_GID" "$TLS_OUTPUT_DIR" || return 1
  log "已同步 $SMTP_HOSTNAME 的 TLS 证书"
  return 0
}

if [ "${1:-}" = --once ]; then publish_once; exit $?; fi

while :; do
  if publish_once; then
    if certificate_ready; then
      sleep 300
      continue
    fi
  fi
  sleep 15
done
