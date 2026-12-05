#!/bin/sh
set -eu

log() { printf '[tempmail-tls-sync] %s\n' "$*"; }

umask 077
mkdir -p "$TLS_OUTPUT_DIR"

certificate_ready() {
  [ -s "$TLS_OUTPUT_DIR/tls.crt" ] && [ -s "$TLS_OUTPUT_DIR/tls.key" ]
}

publish_once() {
  web_crt="$(find "$CADDY_DATA_DIR" -type f -path "*/certificates/*/${WEB_DOMAIN}/${WEB_DOMAIN}.crt" -print -quit 2>/dev/null || true)"
  web_key="$(find "$CADDY_DATA_DIR" -type f -path "*/certificates/*/${WEB_DOMAIN}/${WEB_DOMAIN}.key" -print -quit 2>/dev/null || true)"
  smtp_crt="$(find "$CADDY_DATA_DIR" -type f -path "*/certificates/*/${SMTP_HOSTNAME}/${SMTP_HOSTNAME}.crt" -print -quit 2>/dev/null || true)"
  smtp_key="$(find "$CADDY_DATA_DIR" -type f -path "*/certificates/*/${SMTP_HOSTNAME}/${SMTP_HOSTNAME}.key" -print -quit 2>/dev/null || true)"

  # A single Caddy site can use one certificate containing both SANs or keep
  # separate managed certificates. Prefer the SMTP certificate for STARTTLS.
  src_crt="${smtp_crt:-$web_crt}"
  src_key="${smtp_key:-$web_key}"
  [ -n "$src_crt" ] && [ -n "$src_key" ] || return 1
  src_sum="$(cat "$src_crt" "$src_key" | sha256sum | awk '{print $1}')"
  if certificate_ready; then
    current_sum="$(cat "$TLS_OUTPUT_DIR/tls.crt" "$TLS_OUTPUT_DIR/tls.key" | sha256sum | awk '{print $1}')"
    [ "$src_sum" = "$current_sum" ] && return 0
  fi

  tmp_crt="$TLS_OUTPUT_DIR/.tls.crt.$$"
  tmp_key="$TLS_OUTPUT_DIR/.tls.key.$$"
  cp "$src_crt" "$tmp_crt"
  cp "$src_key" "$tmp_key"
  chmod 0644 "$tmp_crt"
  chmod 0600 "$tmp_key"
  chown "$APP_UID:$APP_GID" "$tmp_crt" "$tmp_key"
  mv -f "$tmp_crt" "$TLS_OUTPUT_DIR/tls.crt"
  mv -f "$tmp_key" "$TLS_OUTPUT_DIR/tls.key"
  chmod 0755 "$TLS_OUTPUT_DIR"
  chown "$APP_UID:$APP_GID" "$TLS_OUTPUT_DIR"
  log "已同步 $SMTP_HOSTNAME 的 TLS 证书"
  return 0
}

while :; do
  if publish_once; then
    if certificate_ready; then
      sleep 300
      continue
    fi
  fi
  sleep 15
done
