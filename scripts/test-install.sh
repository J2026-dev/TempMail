#!/usr/bin/env bash
set -Eeuo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# Sourcing loads only the installer functions, without changing the host.
source "$SCRIPT_DIR/install.sh"
unset MAIL_DOMAIN WEB_DOMAIN SMTP_HOSTNAME PUBLIC_IP ACME_EMAIL ADMIN_EMAIL ADMIN_PASSWORD
env_value() { :; }  # Simulate a fresh install, without reading the host .env.
detect_ip() { printf '192.0.2.10'; }

if [[ "${1:-}" == "--interactive" ]]; then
  open_prompt_terminal
  [[ -t 3 ]]
  SMTP_HOSTNAME=smtp.example.net  # An explicit override must skip the prompt.
  read_install_settings
  [[ "$MAIL_DOMAIN" == example.com && "$WEB_DOMAIN" == inbox.example.net ]]
  [[ "$SMTP_HOSTNAME" == smtp.example.net && "$PUBLIC_IP" == 192.0.2.10 ]]
  [[ "$ACME_EMAIL" == admin@example.com && "$ADMIN_EMAIL" == owner@example.net ]]
  password="$(prompt_secret ADMIN_PASSWORD 'Test password')"
  [[ "$password" == test-only-password ]]
  printf 'Interactive install prompts passed\n'
  exit 0
fi

# Force the non-interactive branch, even if the test runner has a terminal.
exec 3</dev/null 4>&2
if output="$(read_install_settings 2>&1)"; then
  printf 'Expected missing MAIL_DOMAIN to fail\n' >&2
  exit 1
fi
[[ "$output" == *'非交互安装必须提供环境变量 MAIL_DOMAIN'* ]]

MAIL_DOMAIN=example.com
WEB_DOMAIN=inbox.example.net
read_install_settings >/dev/null
[[ "$MAIL_DOMAIN" == example.com && "$WEB_DOMAIN" == inbox.example.net ]]
[[ "$SMTP_HOSTNAME" == mail.example.com && "$PUBLIC_IP" == 192.0.2.10 ]]
[[ "$ACME_EMAIL" == admin@example.com && "$ADMIN_EMAIL" == admin@example.com ]]

# A machine that already has enough RAM should skip swap successfully,
# allowing the installer to continue under set -e.
(
  swapon() { :; }
  awk() { printf '4194304\n'; }
  ensure_swap
)
printf 'Non-interactive install settings passed\n'

# No host changes: check the exact chmod requests against the checked-in mounts.
(
  INSTALL_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
  chmod() {
    [[ $# == 3 && $2 == -- && $3 == "$INSTALL_DIR/docker/"* ]] || return 1
    printf '%s %s\n' "$1" "${3#"$INSTALL_DIR/docker/"}"
  }
  modes="$(prepare_bind_mounts)"
  [[ "$modes" == 'a+rX,go-w postgres-init
a+rX,go-w rspamd/local.d
a+rX,go-w caddy-entrypoint.sh
a+rX,go-w tls-sync.sh
u+x postgres-init/10-tempmail.sh
a+rX,go-w postgres-init/10-tempmail.sh
a+rX,go-w rspamd/local.d/actions.conf
a+rX,go-w rspamd/local.d/worker-controller.inc
a+rX,go-w rspamd/local.d/worker-normal.inc
a+rX,go-w rspamd/local.d/worker-proxy.inc' ]]
  INSTALL_DIR="$SCRIPT_DIR"
  [[ -z "$(prepare_bind_mounts)" ]]
)
printf 'Static mount permission requests passed\n'

# Never invoke the installer, Docker, or an external timeout in this fixture.
(
  INSTALL_DIR="$SCRIPT_DIR"
  COMPOSE=(fake_compose)
  secret='DB_PASSWORD=fixture-only postgres://user:pass@db /private/.env user@example.org Subject: private mail'
  fake_compose() {
    [[ "$*" == 'up -d --build' || "$*" == 'up -d --no-deps --force-recreate tempmail-app' ]] || return 98
    printf '%s %s\n' "$compose_text" "$secret"
    printf '%s %s\n' "$compose_error" "$secret" >&2
    return "$compose_status"
  }
  sleep() { :; }
  timeout() {
    [[ "$1 $2 $3 $4" == '-k 1 5 docker' ]] || return 97
    shift 4
    docker "$@"
  }
  docker() {
    printf '%s\n' "$secret" >&2
    case "$*" in
      'inspect -f {{.State.ExitCode}} {{.State.OOMKilled}} tempmail-app') printf '%s\n' "$inspect_text" ;;
      'inspect -f '*'.State.Health.Status'*' tempmail-app') printf '%s\n' "$health_text"; return 0 ;;
      'logs --tail 80 tempmail-app') printf '%s\n' "$app_logs" >&2 ;;
      *) return 96 ;;
    esac
    return "$probe_status"
  }
  # Exact comparison across both streams rejects extra warnings and any raw data.
  check_result() {
    local expected_status="$1" expected="$2" actual status=0
    shift 2
    if [[ -n "$expected" ]]; then expected="$(warn "$expected" 2>&1)"; fi
    actual="$("$@" 2>&1)" || status=$?
    [[ "$status" == "$expected_status" && "$actual" == "$expected" ]] || die "Unexpected diagnostic or status for $1"
  }

  compose_status=42 compose_text=EACCES compose_error=ERR_MODULE_NOT_FOUND
  probe_status=0 inspect_text='137 true' health_text="$secret"
  app_logs="数据库迁移文件已被修改: /private/001.sql $secret ECONNREFUSED EACCES"
  check_result 42 'COMPOSE_UP_FAILED exit=42 app_exit=137 EACCES MODULE_UNREADABLE MIGRATION_CHECKSUM DB_UNAVAILABLE OOM' compose_up --build
  inspect_text='1 false'
  app_logs="$secret" check_result 42 'COMPOSE_UP_FAILED exit=42 app_exit=1 EACCES MODULE_UNREADABLE' compose_up --build
  check_result 1 'APP_HEALTH_TIMEOUT app_exit=1 EACCES MIGRATION_CHECKSUM DB_UNAVAILABLE' wait_healthy 1 0

  compose_text='' compose_error='' app_logs="$secret exit=123" inspect_text="137 true $secret"
  check_result 42 'COMPOSE_UP_FAILED exit=42 UNKNOWN' compose_up --no-deps --force-recreate tempmail-app
  probe_status=124 inspect_text='137 true'
  check_result 1 'APP_HEALTH_TIMEOUT UNKNOWN' wait_healthy 1 0
  check_result 42 'COMPOSE_UP_FAILED exit=42 UNKNOWN' compose_up --build

  compose_status=0 health_text=healthy
  check_result 0 '' compose_up --build
  check_result 0 '' wait_healthy 1 0
)
printf 'Redacted startup diagnostics and failure statuses passed\n'
