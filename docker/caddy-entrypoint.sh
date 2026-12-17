#!/bin/sh
set -eu

: "${WEB_DOMAIN:?WEB_DOMAIN is required}"
: "${SMTP_HOSTNAME:?SMTP_HOSTNAME is required}"
: "${ACME_EMAIL:?ACME_EMAIL is required}"
MAX_UPLOAD_MB="${MAX_UPLOAD_MB:-30}"
MAX_MIGRATION_MB="${MAX_MIGRATION_MB:-256}"
MAX_RESTORE_MB="${MAX_RESTORE_MB:-2048}"

valid_domain() {
  printf '%s' "$1" | grep -Eq '^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$'
}

valid_email() {
  printf '%s' "$1" | grep -Eq '^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,63}$'
}

valid_domain "$WEB_DOMAIN" || { echo "[tempmail-caddy] WEB_DOMAIN 格式无效" >&2; exit 1; }
valid_domain "$SMTP_HOSTNAME" || { echo "[tempmail-caddy] SMTP_HOSTNAME 格式无效" >&2; exit 1; }
valid_email "$ACME_EMAIL" || { echo "[tempmail-caddy] ACME_EMAIL 格式无效" >&2; exit 1; }
printf '%s' "$MAX_UPLOAD_MB" | grep -Eq '^[0-9]+$' || { echo "[tempmail-caddy] MAX_UPLOAD_MB 格式无效" >&2; exit 1; }
if [ "$MAX_UPLOAD_MB" -lt 1 ] || [ "$MAX_UPLOAD_MB" -gt 1024 ]; then
  echo "[tempmail-caddy] MAX_UPLOAD_MB 必须在 1 到 1024 之间" >&2
  exit 1
fi
if [ "$MAX_UPLOAD_MB" -gt 30 ]; then
  echo "[tempmail-caddy] MAX_UPLOAD_MB=${MAX_UPLOAD_MB} 超过安全上限，自动调整为 30" >&2
  MAX_UPLOAD_MB=30
fi
MAX_REQUEST_BODY_BYTES=$(((MAX_UPLOAD_MB + 2) * 1024 * 1024))
AGENT_UPLOAD_MB=$MAX_UPLOAD_MB
if [ "$AGENT_UPLOAD_MB" -gt 30 ]; then AGENT_UPLOAD_MB=30; fi
MAX_AGENT_BODY_BYTES=$(((AGENT_UPLOAD_MB * 1024 * 1024 * 4 + 2) / 3 + 2 * 1024 * 1024))
printf '%s' "$MAX_MIGRATION_MB" | grep -Eq '^[1-9][0-9]{0,3}$' || { echo "[tempmail-caddy] MAX_MIGRATION_MB 格式无效" >&2; exit 1; }
if [ "$MAX_MIGRATION_MB" -gt 1024 ]; then
  echo "[tempmail-caddy] MAX_MIGRATION_MB 必须在 1 到 1024 之间" >&2
  exit 1
fi
if [ "$MAX_MIGRATION_MB" -gt 256 ]; then
  echo "[tempmail-caddy] MAX_MIGRATION_MB=${MAX_MIGRATION_MB} 超过安全上限，自动调整为 256" >&2
  MAX_MIGRATION_MB=256
fi
MAX_MIGRATION_BODY_BYTES=$(((MAX_MIGRATION_MB + 2) * 1024 * 1024))
printf '%s' "$MAX_RESTORE_MB" | grep -Eq '^[1-9][0-9]{0,4}$' || { echo "[tempmail-caddy] MAX_RESTORE_MB 格式无效" >&2; exit 1; }
if [ "$MAX_RESTORE_MB" -gt 16384 ]; then
  echo "[tempmail-caddy] MAX_RESTORE_MB 必须在 1 到 16384 之间" >&2
  exit 1
fi
MAX_RESTORE_BODY_BYTES=$(((MAX_RESTORE_MB + 2) * 1024 * 1024))

if [ "$WEB_DOMAIN" = "$SMTP_HOSTNAME" ]; then
  site_addresses="$WEB_DOMAIN"
else
  site_addresses="$WEB_DOMAIN, $SMTP_HOSTNAME"
fi

cat > /tmp/Caddyfile <<EOF
{
	email $ACME_EMAIL
	admin off
	servers {
		protocols h1 h2 h3
	}
}

$site_addresses {
	encode zstd gzip
	header {
		-Server
		Strict-Transport-Security "max-age=31536000; includeSubDomains"
		X-Content-Type-Options "nosniff"
		Referrer-Policy "strict-origin-when-cross-origin"
	}
	@backup_upload {
		method POST
		path /api/admin/backups/restore
	}
	handle @backup_upload {
		request_body {
			max_size $MAX_RESTORE_BODY_BYTES
		}
		reverse_proxy tempmail-app:3000
	}
	@migration_upload {
		method POST
		path /api/admin/migration/analyze /api/admin/migration/import
	}
	handle @migration_upload {
		request_body {
			max_size $MAX_MIGRATION_BODY_BYTES
		}
		reverse_proxy tempmail-app:3000
	}
	@agent_send {
		method POST
		path /api/agent/send /api/agent/send/
	}
	handle @agent_send {
		request_body {
			max_size $MAX_AGENT_BODY_BYTES
		}
		reverse_proxy tempmail-app:3000
	}
	handle {
		request_body {
			max_size $MAX_REQUEST_BODY_BYTES
		}
		reverse_proxy tempmail-app:3000
	}
}
EOF

exec caddy run --config /tmp/Caddyfile --adapter caddyfile
