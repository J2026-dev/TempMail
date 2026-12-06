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
swapon() { :; }
awk() { printf '4194304\n'; }
ensure_swap
printf 'Non-interactive install settings passed\n'
