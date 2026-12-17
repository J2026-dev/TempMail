#!/usr/bin/env bash
set -Eeuo pipefail
umask 077

REPO_SLUG="${TEMPMAIL_REPO:-J2026-dev/TempMail}"
REPO_REF="${TEMPMAIL_REF:-main}"
INSTALL_DIR="${TEMPMAIL_DIR:-/opt/tempmail}"
ENV_FILE="$INSTALL_DIR/.env"
COMPOSE=(docker compose --project-directory "$INSTALL_DIR" --env-file "$ENV_FILE")

log() { printf '\033[1;32m[tempmail]\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m[tempmail]\033[0m %s\n' "$*" >&2; }
die() { printf '\033[1;31m[tempmail]\033[0m %s\n' "$*" >&2; exit 1; }

open_prompt_terminal() {
  # Use the controlling terminal even if stdin is a pipe. Prompts must not go
  # to stdout because callers capture the answers with command substitution.
  if { exec 3<>/dev/tty; } 2>/dev/null; then
    exec 4>&3
  else
    exec 3<&0 4>&2
  fi
}

env_value() {
  local key="$1" file="${2:-$ENV_FILE}"
  [[ -f "$file" ]] || return 0
  awk -v wanted="$key" 'index($0, wanted "=") == 1 { sub(/^[^=]*=/, ""); print; exit }' "$file"
}

valid_domain() {
  [[ ${#1} -le 253 && "$1" =~ ^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$ ]]
}

valid_email() {
  [[ ${#1} -le 320 && "$1" =~ ^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,63}$ ]]
}

prompt() {
  local key="$1" label="$2" default="${3:-}" value
  if [[ -n ${!key:-} ]]; then printf '%s' "${!key}"; return; fi
  if [[ ! -t 3 ]]; then
    [[ -n "$default" ]] || die "非交互安装必须提供环境变量 $key"
    printf '%s' "$default"
    return
  fi
  if [[ -n "$default" ]]; then
    printf '%s [%s]: ' "$label" "$default" >&4
  else
    printf '%s: ' "$label" >&4
  fi
  IFS= read -r -u 3 value || die "读取终端输入失败"
  printf '%s' "${value:-$default}"
}

prompt_secret() {
  local key="$1" label="$2" allow_empty="${3:-0}" value
  if [[ -n ${!key:-} ]]; then printf '%s' "${!key}"; return; fi
  if [[ ! -t 3 ]]; then die "非交互安装必须提供环境变量 $key"; fi
  printf '%s: ' "$label" >&4
  IFS= read -r -s -u 3 value || die "读取终端输入失败"
  printf '\n' >&4
  [[ -n "$value" || "$allow_empty" == "1" ]] || die "$key 不能为空"
  printf '%s' "$value"
}

install_docker() {
  [[ -r /etc/os-release ]] || die "无法识别操作系统"
  # shellcheck disable=SC1091
  . /etc/os-release
  case "${ID:-}" in
    ubuntu|debian) ;;
    *) die "当前一键脚本仅支持 Ubuntu/Debian；检测到 ${ID:-unknown}" ;;
  esac
  log "安装系统依赖与 Docker Engine"
  apt-get update
  DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
    ca-certificates curl tar gzip openssl dnsutils iproute2
  if command -v docker >/dev/null 2>&1 && docker compose version >/dev/null 2>&1; then
    return
  fi
  if ! command -v docker >/dev/null 2>&1 || ! docker compose version >/dev/null 2>&1; then
    curl -fsSL --retry 3 --connect-timeout 15 https://get.docker.com | sh
  fi
  systemctl enable --now docker >/dev/null 2>&1 || true
  docker compose version >/dev/null 2>&1 || die "Docker Compose 插件安装失败"
}

prepare_source() {
  local script_dir="" source_dir="" temp_dir="" launcher_tmp=""
  if [[ -n ${BASH_SOURCE[0]:-} && -f ${BASH_SOURCE[0]} ]]; then
    script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  fi
  if [[ -n "$script_dir" && -f "$script_dir/../docker-compose.yml" ]]; then
    source_dir="$(cd "$script_dir/.." && pwd)"
  else
    command -v curl >/dev/null 2>&1 || die "缺少 curl"
    command -v tar >/dev/null 2>&1 || die "缺少 tar"
    temp_dir="$(mktemp -d)"
    log "从 GitHub 下载 ${REPO_SLUG}@${REPO_REF}"
    curl -fL --retry 3 --connect-timeout 20 "https://codeload.github.com/${REPO_SLUG}/tar.gz/${REPO_REF}" -o "$temp_dir/repo.tar.gz"
    mkdir -p "$temp_dir/source"
    tar -xzf "$temp_dir/repo.tar.gz" -C "$temp_dir/source" --strip-components=1
    source_dir="$temp_dir/source"
  fi
  mkdir -p "$INSTALL_DIR"
  if [[ "$(cd "$source_dir" && pwd -P)" != "$(cd "$INSTALL_DIR" && pwd -P)" ]]; then
    cp -a "$source_dir"/. "$INSTALL_DIR"/
  fi
  chmod +x "$INSTALL_DIR"/scripts/*.sh "$INSTALL_DIR"/docker/postgres-init/*.sh 2>/dev/null || true
  launcher_tmp="$(mktemp)"
  printf '#!/usr/bin/env bash\nexec env TEMPMAIL_DIR=%q bash %q "$@"\n' \
    "$INSTALL_DIR" "$INSTALL_DIR/scripts/manage.sh" > "$launcher_tmp"
  install -m 0755 "$launcher_tmp" /usr/local/sbin/tempmail
  rm -f "$launcher_tmp"
  if [[ -n "$temp_dir" ]]; then rm -rf "$temp_dir"; fi
}

detect_ip() {
  local detected=""
  detected="$(curl -4 -fsS --max-time 8 https://api.ipify.org 2>/dev/null || true)"
  [[ "$detected" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]] || detected=""
  printf '%s' "$detected"
}

wait_healthy() {
  local attempt state
  for attempt in $(seq 1 40); do
    state="$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' tempmail-app 2>/dev/null || true)"
    [[ "$state" == "healthy" ]] && return 0
    sleep 3
  done
  warn "tempmail-app 当前状态：${state:-未知}"
  return 1
}

ensure_swap() {
  local mem_kb
  mem_kb="$(awk '/^MemTotal:/ { print $2 }' /proc/meminfo 2>/dev/null || printf '0')"
  if swapon --show=NAME --noheadings 2>/dev/null | grep -qx '/swapfile'; then
    grep -qE '^[[:space:]]*/swapfile[[:space:]]' /etc/fstab 2>/dev/null \
      || printf '/swapfile none swap sw 0 0\n' >> /etc/fstab
    log "已启用 /swapfile 交换空间"
    return
  fi
  if swapon --show --noheadings 2>/dev/null | grep -q .; then
    return
  fi
  [[ "${mem_kb:-0}" -lt 2097152 ]] || return 0
  [[ ! -e /swapfile ]] || die "/swapfile 已存在但未启用，请手动检查后再运行安装"
  log "内存小于 2 GB，创建 2 GB /swapfile 以避免 Docker 构建时内存不足"
  if ! fallocate -l 2G /swapfile 2>/dev/null; then
    dd if=/dev/zero of=/swapfile bs=1M count=2048 status=none
  fi
  chmod 600 /swapfile
  mkswap /swapfile >/dev/null
  swapon /swapfile
  grep -qE '^[[:space:]]*/swapfile[[:space:]]' /etc/fstab 2>/dev/null \
    || printf '/swapfile none swap sw 0 0\n' >> /etc/fstab
}

port_owner() {
  local port="$1" protocol="${2:-tcp}"
  command -v ss >/dev/null 2>&1 || return 0
  if [[ "$protocol" == "udp" ]]; then
    ss -lunp "sport = :$port" 2>/dev/null | tail -n +2 || true
  else
    ss -ltnp "sport = :$port" 2>/dev/null | tail -n +2 || true
  fi
}

owned_by_tempmail() {
  local port="$1"
  docker ps --format '{{.Names}} {{.Ports}}' 2>/dev/null \
    | grep -Eq "^tempmail-[^ ]+ .*:${port}->"
}

check_ports() {
  local spec port protocol owner
  for spec in 25/tcp 80/tcp 443/tcp 443/udp; do
    port="${spec%/*}"
    protocol="${spec#*/}"
    owner="$(port_owner "$port" "$protocol")"
    if [[ -n "$owner" ]]; then
      if owned_by_tempmail "$port"; then
        log "端口 $port/$protocol 由现有 tempmail 容器使用，将保留并升级"
      else
        warn "端口 $port/$protocol 已被其他程序占用：$owner"
        [[ "$port" == 25 ]] && warn "已有 SMTP 服务与 Temp Mail 冲突，请先停止它或改用其他入站端口并相应调整 MX。"
        die "请释放端口 $port/$protocol 后重试"
      fi
    fi
  done
}

load_existing() {
  [[ -f "$ENV_FILE" ]] || return 0
  # Updates reuse the existing installation settings. Loading these values
  # before prompt() prevents a non-interactive upgrade from consuming terminal
  # input as a new domain (for example, turning a stray '+' into WEB_DOMAIN).
  WEB_DOMAIN="$(env_value WEB_DOMAIN)"
  MAIL_DOMAIN="$(env_value MAIL_DOMAIN)"
  SMTP_HOSTNAME="$(env_value SMTP_HOSTNAME)"
  PUBLIC_IP="$(env_value PUBLIC_IP)"
  ACME_EMAIL="$(env_value ACME_EMAIL)"
  ADMIN_EMAIL="$(env_value ADMIN_EMAIL)"
  MASTER_KEY="$(env_value MASTER_KEY)"
  DB_PASSWORD="$(env_value DB_PASSWORD)"
  POSTGRES_ADMIN_PASSWORD="$(env_value POSTGRES_ADMIN_PASSWORD)"
  ADMIN_PASSWORD="$(env_value ADMIN_PASSWORD)"
}

read_install_settings() {
  local current_mail_domain current_web_domain current_smtp_hostname current_acme current_admin_email current_ip
  if [[ "${TEMPMAIL_UPGRADE:-0}" == "1" ]]; then
    # An upgrade must preserve the installed configuration. In particular,
    # ignore inherited shell values such as WEB_DOMAIN=+ and validate the
    # values stored in .env before rewriting the file with new defaults.
    MAIL_DOMAIN="$(env_value MAIL_DOMAIN)"
    WEB_DOMAIN="$(env_value WEB_DOMAIN)"
    SMTP_HOSTNAME="$(env_value SMTP_HOSTNAME)"
    PUBLIC_IP="$(env_value PUBLIC_IP)"
    ACME_EMAIL="$(env_value ACME_EMAIL)"
    ADMIN_EMAIL="$(env_value ADMIN_EMAIL)"
    valid_domain "$MAIL_DOMAIN" || die "现有 .env 的邮箱域名格式无效：$MAIL_DOMAIN"
    valid_domain "$WEB_DOMAIN" || die "现有 .env 的网页域名格式无效：$WEB_DOMAIN"
    valid_domain "$SMTP_HOSTNAME" || die "现有 .env 的 SMTP 主机名格式无效：$SMTP_HOSTNAME"
    [[ "$PUBLIC_IP" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]] || die "现有 .env 的公网 IPv4 格式无效：$PUBLIC_IP"
    valid_email "$ACME_EMAIL" || die "现有 .env 的证书通知邮箱格式无效"
    valid_email "$ADMIN_EMAIL" || die "现有 .env 的管理员邮箱格式无效"
    return
  fi
  current_mail_domain="$(env_value MAIL_DOMAIN)"
  current_web_domain="$(env_value WEB_DOMAIN)"
  current_smtp_hostname="$(env_value SMTP_HOSTNAME)"
  current_acme="$(env_value ACME_EMAIL)"
  current_admin_email="$(env_value ADMIN_EMAIL)"
  current_ip="$(env_value PUBLIC_IP)"
  [[ -n "$current_ip" ]] || current_ip="$(detect_ip)"

  log '提示：邮箱域名用于生成收件地址；网页域名用于浏览器访问；SMTP 主机名用于 MX 目标和 TLS 证书，三者可以不同。'
  MAIL_DOMAIN="$(prompt MAIL_DOMAIN '邮箱域名（收信地址 @ 后面的部分，例如 example.com）' "$current_mail_domain")"
  MAIL_DOMAIN="${MAIL_DOMAIN,,}"
  valid_domain "$MAIL_DOMAIN" || die "邮箱域名格式无效：$MAIL_DOMAIN"

  WEB_DOMAIN="$(prompt WEB_DOMAIN '网页访问域名（浏览器地址，可与邮箱域名不同，例如 mail.example.com）' "${current_web_domain:-mail.$MAIL_DOMAIN}")"
  WEB_DOMAIN="${WEB_DOMAIN,,}"
  valid_domain "$WEB_DOMAIN" || die "网页域名格式无效：$WEB_DOMAIN"

  SMTP_HOSTNAME="$(prompt SMTP_HOSTNAME 'SMTP/MX/证书主机名（通常是 mail.邮箱域名，例如 mail.example.com）' "${current_smtp_hostname:-mail.$MAIL_DOMAIN}")"
  SMTP_HOSTNAME="${SMTP_HOSTNAME,,}"
  valid_domain "$SMTP_HOSTNAME" || die "SMTP 主机名格式无效：$SMTP_HOSTNAME"

  PUBLIC_IP="$(prompt PUBLIC_IP 'VPS 公网 IPv4' "$current_ip")"
  [[ "$PUBLIC_IP" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]] || die "公网 IPv4 格式无效：$PUBLIC_IP"

  ACME_EMAIL="$(prompt ACME_EMAIL 'HTTPS 证书通知邮箱' "${current_acme:-admin@$MAIL_DOMAIN}")"
  valid_email "$ACME_EMAIL" || die "证书通知邮箱格式无效"

  ADMIN_EMAIL="$(prompt ADMIN_EMAIL '管理员登录邮箱' "${current_admin_email:-admin@$MAIL_DOMAIN}")"
  valid_email "$ADMIN_EMAIL" || die "管理员邮箱格式无效"
}

main() {
  trap 'warn "安装失败。修复问题后可重新运行同一脚本，已有密钥会保留。"' ERR
  [[ ${EUID:-$(id -u)} -eq 0 ]] || die "请使用 root 或 sudo bash scripts/install.sh 运行"
  open_prompt_terminal
  install_docker
  ensure_swap
  prepare_source
  load_existing

  local reinstall=0 admin_password_to_show=""
  [[ -n "${DB_PASSWORD:-}" && -n "${POSTGRES_ADMIN_PASSWORD:-}" && -n "${MASTER_KEY:-}" ]] && reinstall=1

  read_install_settings

  if [[ $reinstall -eq 0 ]]; then
    MASTER_KEY="$(openssl rand -base64 32 | tr -d '\n')"
    DB_PASSWORD="$(openssl rand -hex 24)"
    POSTGRES_ADMIN_PASSWORD="$(openssl rand -hex 24)"
    ADMIN_PASSWORD="${ADMIN_PASSWORD:-}"
    if [[ -z "$ADMIN_PASSWORD" ]]; then
      if [[ -t 3 ]]; then
        ADMIN_PASSWORD="$(prompt_secret ADMIN_PASSWORD '管理员初始密码（留空则自动生成，至少 10 位）' 1)"
        [[ -n "$ADMIN_PASSWORD" ]] || ADMIN_PASSWORD="$(openssl rand -hex 12)"
      else
        ADMIN_PASSWORD="$(openssl rand -hex 12)"
      fi
    fi
    [[ ${#ADMIN_PASSWORD} -ge 10 ]] || die "管理员密码至少需要 10 个字符"
    admin_password_to_show="$ADMIN_PASSWORD"
  elif [[ -n "${ADMIN_PASSWORD:-}" ]]; then
    # 上一次安装可能已创建管理员但在收尾阶段中断。保留并明确显示 .env
    # 中的密码，避免重跑安装后用户反而拿不到初始凭据。
    admin_password_to_show="$ADMIN_PASSWORD"
  fi

  [[ -n "$MASTER_KEY" && -n "$DB_PASSWORD" && -n "$POSTGRES_ADMIN_PASSWORD" ]] || die "现有 .env 密钥不完整，请先备份并手动修复"

  check_ports

  log "写入 $ENV_FILE"
  cat > "$ENV_FILE" <<ENV
NODE_ENV=production
APP_NAME=Temp Mail
PUBLIC_URL=https://$WEB_DOMAIN
WEB_DOMAIN=$WEB_DOMAIN
DEFAULT_DOMAIN=$MAIL_DOMAIN
MAIL_DOMAIN=$MAIL_DOMAIN
SMTP_HOSTNAME=$SMTP_HOSTNAME
PUBLIC_IP=$PUBLIC_IP
ACME_EMAIL=$ACME_EMAIL
MASTER_KEY=$MASTER_KEY
DB_PASSWORD=$DB_PASSWORD
POSTGRES_ADMIN_PASSWORD=$POSTGRES_ADMIN_PASSWORD
DATABASE_URL=postgres://tempmail:$DB_PASSWORD@tempmail-db:5432/tempmail
ADMIN_EMAIL=$ADMIN_EMAIL
ADMIN_PASSWORD=$ADMIN_PASSWORD
ADMIN_FORCE_RESET=0
PORT=3000
SMTP_PORT=2525
SMTP_HOST_PORT=25
WEB_ROOT=/app/web/dist
BACKUP_DIR=/app/backups
MIGRATION_DIR=/app/backups/.migration
UPLOAD_DIR=/app/uploads
TRUST_PROXY=1
TRUSTED_PROXY_IPS=
ADMIN_IP_ALLOWLIST=
SESSION_TTL_HOURS=168
MAX_UPLOAD_MB=30
MAX_RESTORE_MB=2048
MAX_MIGRATION_MB=256
SMTP_MAX_MESSAGE_MB=25
SMTP_TLS_REJECT_UNAUTHORIZED=true
SMTP_TLS_KEY_PATH=/run/tempmail-tls/tls.key
SMTP_TLS_CERT_PATH=/run/tempmail-tls/tls.crt
LOG_LEVEL=info
ENV
  chmod 600 "$ENV_FILE"

  if command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -q '^Status: active'; then
    ufw allow 25/tcp >/dev/null
    ufw allow 80/tcp >/dev/null
    ufw allow 443/tcp >/dev/null
    ufw allow 443/udp >/dev/null
    log "已放行 UFW 端口 25/80/443"
  fi

  log "构建并启动 tempmail-db / tempmail-app / tempmail-caddy"
  (cd "$INSTALL_DIR" && "${COMPOSE[@]}" up -d --build)

  local attempt health admin_count
  for attempt in $(seq 1 60); do
    health="$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' tempmail-app 2>/dev/null || true)"
    [[ "$health" == "healthy" ]] && break
    sleep 5
  done
  [[ "$health" == "healthy" ]] || die "tempmail-app 未通过健康检查，请运行 cd $INSTALL_DIR && docker compose logs tempmail-app"

  admin_count="$(docker exec tempmail-db psql -U postgres -d tempmail -Atc "SELECT count(*) FROM users WHERE role='admin'" 2>/dev/null || printf '0')"
  if [[ "${admin_count:-0}" == "0" && -z "${ADMIN_PASSWORD:-}" ]]; then
    ADMIN_PASSWORD="$(openssl rand -hex 12)"
    admin_password_to_show="$ADMIN_PASSWORD"
    set_env_line() {
      local key="$1" value="$2" tmp
      tmp="$(mktemp)"
      awk -v key="$key" -v value="$value" '
        BEGIN { found=0 }
        index($0,key "=")==1 { print key "=" value; found=1; next }
        { print }
        END { if (!found) print key "=" value }
      ' "$ENV_FILE" > "$tmp"
      cat "$tmp" > "$ENV_FILE"
      rm -f "$tmp"
      chmod 600 "$ENV_FILE"
    }
    set_env_line ADMIN_PASSWORD "$ADMIN_PASSWORD"
    warn "数据库中没有管理员，已生成新的管理员密码并重启应用"
    (cd "$INSTALL_DIR" && "${COMPOSE[@]}" up -d --no-deps --force-recreate tempmail-app)
    for attempt in $(seq 1 40); do
      health="$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' tempmail-app 2>/dev/null || true)"
      [[ "$health" == "healthy" ]] && break
      sleep 3
    done
    [[ "$health" == "healthy" ]] || die "重建 tempmail-app 后健康检查失败"
    admin_count="$(docker exec tempmail-db psql -U postgres -d tempmail -Atc "SELECT count(*) FROM users WHERE role='admin'" 2>/dev/null || printf '0')"
  fi
  if [[ "${admin_count:-0}" == "0" ]]; then
    die "管理员创建失败，请检查 ADMIN_EMAIL、ADMIN_PASSWORD 和应用日志"
  fi

  # 管理员已确认存在后再清空密码，避免容器启动失败时丢失唯一初始密码。
  if [[ -n "${ADMIN_PASSWORD:-}" ]]; then
    sed -i 's/^ADMIN_PASSWORD=.*/ADMIN_PASSWORD=/' "$ENV_FILE"
    (cd "$INSTALL_DIR" && "${COMPOSE[@]}" up -d --no-deps --force-recreate tempmail-app)
    for attempt in $(seq 1 30); do
      health="$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' tempmail-app 2>/dev/null || true)"
      [[ "$health" == "healthy" ]] && break
      sleep 3
    done
  fi

  local dkim_selector="" dkim_key="" cert_state="待 DNS 生效" tls_state="待 DNS 生效"
  for attempt in $(seq 1 20); do
    dkim_selector="$(docker exec tempmail-db psql -U postgres -d tempmail -Atc "SELECT dkim_selector FROM domains WHERE name='$MAIL_DOMAIN' LIMIT 1" 2>/dev/null || true)"
    dkim_key="$(docker exec tempmail-db psql -U postgres -d tempmail -Atc "SELECT dkim_public_key FROM domains WHERE name='$MAIL_DOMAIN' LIMIT 1" 2>/dev/null || true)"
    [[ -n "$dkim_selector" && -n "$dkim_key" ]] && break
    sleep 2
  done
  [[ -n "$dkim_selector" ]] || dkim_selector="tempmail"

  for attempt in $(seq 1 18); do
    if curl -fsS --max-time 5 "https://$WEB_DOMAIN/health" >/dev/null 2>&1; then
      cert_state="HTTPS 已验证"; break
    fi
    sleep 5
  done

  if [[ "$cert_state" == "HTTPS 已验证" ]]; then
    for attempt in $(seq 1 24); do
      if docker exec tempmail-app test -s /run/tempmail-tls/tls.crt \
        && docker exec tempmail-app test -s /run/tempmail-tls/tls.key; then
        docker restart tempmail-app >/dev/null
        wait_healthy || die "重载 SMTP TLS 证书后应用健康检查失败"
        if timeout 15 openssl s_client -starttls smtp -connect "127.0.0.1:25" \
          -servername "$SMTP_HOSTNAME" -verify_hostname "$SMTP_HOSTNAME" \
          -verify_return_error </dev/null >/dev/null 2>&1; then
          tls_state="STARTTLS 已验证"
        else
          tls_state="证书已加载，STARTTLS 检查失败"
        fi
        break
      fi
      sleep 5
    done
    if [[ "$tls_state" == "待 DNS 生效" ]]; then
      tls_state="证书同步超时，请运行 ./scripts/manage.sh diagnose"
    fi
  fi

  cat <<SUMMARY

==================================================================
Temp Mail 安装完成
==================================================================
网页：https://$WEB_DOMAIN
管理员：$ADMIN_EMAIL
$(if [[ -n "$admin_password_to_show" ]]; then printf '管理员密码：%s\n' "$admin_password_to_show"; else printf '密码：沿用现有管理员密码\n'; fi)
证书：$cert_state（Caddy 会自动续期）
SMTP STARTTLS：$tls_state
安装目录：$INSTALL_DIR
快捷运维：tempmail（root 执行可打开交互式菜单）
管理命令：tempmail status

请到 DNS 服务商添加以下记录（@ 代表邮箱域名 $MAIL_DOMAIN）：
1. MX    @                   10 $SMTP_HOSTNAME
2. A/AAAA $SMTP_HOSTNAME     $PUBLIC_IP
3. TXT   @                   v=spf1 a mx ~all
4. TXT   ${dkim_selector}._domainkey
         v=DKIM1; k=rsa; p=$dkim_key
5. TXT   _dmarc              v=DMARC1; p=quarantine; rua=mailto:postmaster@$MAIL_DOMAIN; adkim=s; aspf=s
6. PTR/rDNS  $PUBLIC_IP      $SMTP_HOSTNAME

域名对应关系：
- 邮箱域名：$MAIL_DOMAIN（邮箱地址形如 name@$MAIL_DOMAIN；MX 主机填 @）
- 网页域名：$WEB_DOMAIN（浏览器访问 https://$WEB_DOMAIN）
- SMTP 主机名：$SMTP_HOSTNAME（MX 的目标值、STARTTLS 证书名和 PTR）
- 如果网页域名与 SMTP 主机名不同，请额外为 $WEB_DOMAIN 添加 A/AAAA -> $PUBLIC_IP
- MX 的“值”是 10 $SMTP_HOSTNAME，不要填 VPS IP；MX 的“主机”才是 $MAIL_DOMAIN（面板中常写 @）
- 如果 DNS 面板要求完整域名，MX 主机写 $MAIL_DOMAIN，A 记录写 $SMTP_HOSTNAME
- Cloudflare 用户：网页域名可代理；$SMTP_HOSTNAME 与 MX 目标必须 DNS only，并关闭 Email Routing

安全组/防火墙需开放：入站 25/TCP、80/TCP、443/TCP、443/UDP；出站 25/TCP。
没有公网 IPv4 时，请把上面的 A 记录替换为你实际使用的 AAAA 记录。
检查 HTTPS：tempmail https
查看日志：tempmail logs
诊断：tempmail diagnose
==================================================================
SUMMARY
}

# Also run when the installer is supplied on stdin (`curl … | bash`).
if [[ -z ${BASH_SOURCE[0]:-} || ${BASH_SOURCE[0]} == "$0" ]]; then main "$@"; fi
