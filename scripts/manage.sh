#!/usr/bin/env bash
set -Eeuo pipefail
umask 077

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="${TEMPMAIL_DIR:-$SCRIPT_DIR/..}"
ROOT_DIR="$(cd "$ROOT_DIR" && pwd)"
ENV_FILE="$ROOT_DIR/.env"
COMPOSE=(docker compose --project-directory "$ROOT_DIR" --env-file "$ENV_FILE")
REPO_SLUG="${TEMPMAIL_REPO:-J2026-dev/TempMail}"
REPO_REF="${TEMPMAIL_REF:-main}"

log() { printf '\033[1;32m[tempmail]\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m[tempmail]\033[0m %s\n' "$*" >&2; }
die() { printf '\033[1;31m[tempmail]\033[0m %s\n' "$*" >&2; exit 1; }

require_root() {
  [[ ${EUID:-$(id -u)} -eq 0 ]] || die "请使用 root 或 sudo 运行此命令"
}

require_install() {
  [[ -f "$ENV_FILE" && -f "$ROOT_DIR/docker-compose.yml" ]] || die "找不到安装文件：$ROOT_DIR"
  command -v docker >/dev/null 2>&1 || die "Docker 尚未安装"
  docker compose version >/dev/null 2>&1 || die "Docker Compose 插件不可用"
}

env_value() {
  local key="$1"
  [[ -f "$ENV_FILE" ]] || return 0
  awk -v wanted="$key" 'index($0, wanted "=") == 1 { sub(/^[^=]*=/, ""); print; exit }' "$ENV_FILE"
}

set_env() {
  local key="$1" value="$2" tmp
  tmp="$(mktemp)"
  awk -v key="$key" -v value="$value" '
    BEGIN { found=0 }
    index($0, key "=") == 1 { print key "=" value; found=1; next }
    { print }
    END { if (!found) print key "=" value }
  ' "$ENV_FILE" > "$tmp"
  cat "$tmp" > "$ENV_FILE"
  rm -f "$tmp"
  chmod 600 "$ENV_FILE"
}

valid_domain() {
  [[ ${#1} -le 253 && "$1" =~ ^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$ ]]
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

wait_smtp_tls() {
  local attempt
  for attempt in $(seq 1 40); do
    if docker exec tempmail-app test -s /run/tempmail-tls/tls.crt \
      && docker exec tempmail-app test -s /run/tempmail-tls/tls.key; then
      return 0
    fi
    sleep 3
  done
  return 1
}

show_status() {
  "${COMPOSE[@]}" ps
  local health
  health="$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' tempmail-app 2>/dev/null || true)"
  printf 'tempmail-app: %s\n' "${health:-未运行}"
  docker exec tempmail-app node -e "fetch('http://127.0.0.1:3000/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" \
    && log "容器内应用健康检查通过" || warn "容器内应用健康检查失败"
  local web_domain
  web_domain="$(env_value WEB_DOMAIN)"
  if [[ -n "$web_domain" ]]; then
    curl -fsS --max-time 10 "https://$web_domain/health" >/dev/null 2>&1 \
      && log "HTTPS 健康检查通过：https://$web_domain" \
      || warn "HTTPS 健康检查失败：https://$web_domain"
  fi
}

configure_domain() {
  require_root
  local current_web current_mail current_smtp web mail smtp input
  current_web="$(env_value WEB_DOMAIN)"
  current_mail="$(env_value MAIL_DOMAIN)"
  current_smtp="$(env_value SMTP_HOSTNAME)"
  web="${1:-$current_web}"
  mail="${2:-$current_mail}"
  smtp="${3:-${current_smtp:-mail.$mail}}"
  if [[ -t 0 ]]; then
    log "三个域名用途不同：邮箱域名用于收件地址，网页域名用于浏览器访问，SMTP 主机名用于 MX 目标、TLS 证书和 PTR。"
    [[ -n "$web" ]] || read -r -p "网页域名（浏览器地址，例如 mail.example.com）: " web
    [[ -n "$mail" ]] || read -r -p "邮箱域名（收件地址 @ 后面，例如 example.com）: " mail
    read -r -p "网页域名 [$web]: " input
    web="${input:-$web}"
    read -r -p "邮箱域名 [$mail]: " input
    mail="${input:-$mail}"
    read -r -p "SMTP/MX/证书主机名 [$smtp，通常是 mail.$mail]: " input
    smtp="${input:-$smtp}"
  fi
  web="${web,,}"
  mail="${mail,,}"
  smtp="${smtp,,}"
  valid_domain "$web" || die "网页域名格式无效：$web"
  valid_domain "$mail" || die "邮箱域名格式无效：$mail"
  valid_domain "$smtp" || die "SMTP 主机名格式无效：$smtp"

  log "更新网页域名 $web，邮箱域名 $mail，SMTP 主机名 $smtp"
  set_env WEB_DOMAIN "$web"
  set_env PUBLIC_URL "https://$web"
  set_env DEFAULT_DOMAIN "$mail"
  set_env MAIL_DOMAIN "$mail"
  set_env SMTP_HOSTNAME "$smtp"

  "${COMPOSE[@]}" up -d --no-deps --force-recreate tempmail-caddy tempmail-tls-sync
  if wait_smtp_tls; then
    log "SMTP TLS 证书已同步"
  else
    warn "尚未取得 $smtp 的证书；确认 DNS 生效后运行：$0 https"
  fi
  "${COMPOSE[@]}" up -d --no-deps --force-recreate tempmail-app
  wait_healthy || die "tempmail-app 未通过健康检查，请查看日志"

  docker exec -i tempmail-db psql -X -v ON_ERROR_STOP=1 -U postgres -d tempmail \
    -v web_domain="$web" -v mail_domain="$mail" -v smtp_hostname="$smtp" >/dev/null <<'SQL'
INSERT INTO settings(key,value,updated_at) VALUES
  ('web_domain', to_jsonb(:'web_domain'::text), now()),
  ('default_domain', to_jsonb(:'mail_domain'::text), now()),
  ('mail_domain', to_jsonb(:'mail_domain'::text), now()),
  ('smtp_hostname', to_jsonb(:'smtp_hostname'::text), now())
ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value,updated_at=now();
SQL
  log "域名已切换。DNS 生效后运行：$0 https"
}

show_https() {
  local web_domain
  web_domain="$(env_value WEB_DOMAIN)"
  [[ -n "$web_domain" ]] || die "WEB_DOMAIN 未配置"
  log "检查 https://$web_domain"
  curl -sS -D - -o /dev/null --max-time 20 "https://$web_domain/" || true
  curl -vI --max-time 20 "https://$web_domain/" 2>&1 | sed -n '1,100p' || true
  if command -v openssl >/dev/null 2>&1; then
    timeout 15 openssl s_client -connect "$web_domain:443" -servername "$web_domain" \
      -verify_return_error </dev/null 2>&1 | openssl x509 -noout -subject -issuer -dates 2>/dev/null || true
  fi
  log "Caddy 最近日志"
  docker logs --tail=80 tempmail-caddy 2>&1 || true
}

read_tcp_banner() {
  local host="$1" port="$2" wait_seconds="${3:-8}"
  timeout "$wait_seconds" bash -c '
    exec 3<>"/dev/tcp/$1/$2" || exit 1
    IFS= read -r -t 6 line <&3 || exit 1
    printf "%s\n" "$line"
  ' _ "$host" "$port"
}

diagnose() {
  local web_domain mail_domain smtp_hostname public_ip
  web_domain="$(env_value WEB_DOMAIN)"
  mail_domain="$(env_value MAIL_DOMAIN)"
  smtp_hostname="$(env_value SMTP_HOSTNAME)"
  smtp_hostname="${smtp_hostname:-mail.$mail_domain}"
  public_ip="$(env_value PUBLIC_IP)"
  log "容器状态"
  "${COMPOSE[@]}" ps
  warn "端口监听（80/443/25）"
  if command -v ss >/dev/null 2>&1; then
    ss -lntup | grep -E ':(25|80|443)\b' || true
  else
    warn "缺少 ss，跳过端口检查"
  fi
  log "应用健康检查"
  docker exec tempmail-app node -e "fetch('http://127.0.0.1:3000/health').then(async r=>{console.log(await r.text());process.exit(r.ok?0:1)}).catch(e=>{console.error(e.message);process.exit(1)})" || true
  if command -v dig >/dev/null 2>&1; then
    log "DNS：A/AAAA $web_domain（网页域名）"
    dig +short A "$web_domain" || true
    dig +short AAAA "$web_domain" || true
    log "DNS：MX/TXT $mail_domain"
    echo "  预期 MX：10 $smtp_hostname（MX 主机名是 $mail_domain，在面板中常写 @）"
    dig +short MX "$mail_domain" || true
    dig +short TXT "$mail_domain" | grep -E 'v=spf1|v=DMARC1' || true
    dig +short TXT "_dmarc.$mail_domain" || true
    dig +short TXT "tempmail._domainkey.$mail_domain" || true
    if [[ "$smtp_hostname" == "$mail_domain" ]]; then
      echo "  主域 SPF 为 TXT $mail_domain；SMTP_HOSTNAME 与邮箱域名相同，一条 SPF 同时覆盖 HELO/EHLO，不能添加第二条同名 SPF。"
    else
      log "DNS：TXT $smtp_hostname（SMTP HELO/EHLO SPF，可选）"
      dig +short TXT "$smtp_hostname" || true
      echo "  主域 SPF 是 TXT $mail_domain；HELO SPF 是 TXT $smtp_hostname。后者缺失通常只产生 SPF_HELO_NONE，不等于主域 SPF 失败。"
    fi
    log "DNS：A/AAAA $smtp_hostname（MX 目标和 SMTP 证书名）"
    dig +short A "$smtp_hostname" || true
    dig +short AAAA "$smtp_hostname" || true
    if [[ -n "$public_ip" ]]; then
      log "PTR：$public_ip（预期 $smtp_hostname）"
      dig +short -x "$public_ip" || true
    fi
  else
    warn "未安装 dig；可在系统中安装 dnsutils 后重新运行"
  fi
  log "HTTPS"
  curl -fsS --max-time 15 "https://$web_domain/health" || warn "HTTPS 健康检查失败"
  log "SMTP STARTTLS"
  if docker exec tempmail-app test -s /run/tempmail-tls/tls.key \
    && docker exec tempmail-app test -s /run/tempmail-tls/tls.crt; then
    if timeout 15 openssl s_client -starttls smtp -connect "127.0.0.1:25" \
      -servername "$smtp_hostname" -verify_hostname "$smtp_hostname" \
      -verify_return_error </dev/null >/dev/null 2>&1; then
      log "SMTP STARTTLS 与证书主机名验证通过"
    else
      warn "SMTP STARTTLS 握手失败，请检查证书和 25 端口"
    fi
  else
    warn "SMTP TLS 证书尚未同步，请检查 tempmail-tls-sync 与 Caddy 日志"
  fi
  log "出站 TCP 25"
  local smtp_banner
  smtp_banner="$(read_tcp_banner gmail-smtp-in.l.google.com 25 8 2>/dev/null || true)"
  smtp_banner="${smtp_banner%$'\r'}"
  if [[ "$smtp_banner" == 220* ]]; then
    log "出站 25 可用：$smtp_banner"
  else
    warn "出站 25 可能被 VPS 服务商封锁（未收到有效 SMTP 220 欢迎信息）"
  fi
  log "发件模式"
  echo "  直接连接收件域 MX 投递，不依赖外部发信 API。请确保 VPS 出站 25/TCP 未被封锁。"
  log "最近失败/重试的发件队列"
  docker exec tempmail-db psql -X -v ON_ERROR_STOP=1 -U postgres -d tempmail -P pager=off \
    -c "SELECT sm.from_address,sm.to_addresses,sm.subject,q.status,q.attempts,q.last_error,q.updated_at FROM outbound_queue q JOIN sent_messages sm ON sm.id=q.sent_message_id WHERE q.status IN ('retry','failed') OR q.last_error IS NOT NULL ORDER BY q.updated_at DESC LIMIT 10;" \
    || warn "无法读取发件队列；请确认数据库已启动并完成迁移"
  docker logs --tail=60 tempmail-caddy 2>&1 || true
  docker logs --tail=60 tempmail-app 2>&1 || true
  warn "PTR/rDNS 必须在 VPS 服务商控制台设置，建议指向 $smtp_hostname"
}

run_updater() {
  require_root
  local mode="$1" updater_dir updater
  shift || true
  updater_dir="$(mktemp -d)"
  updater="$updater_dir/update.sh"

  if [[ -f "$ROOT_DIR/scripts/update.sh" ]]; then
    cp -- "$ROOT_DIR/scripts/update.sh" "$updater"
  else
    command -v curl >/dev/null 2>&1 || { rm -rf -- "$updater_dir"; die "缺少 curl"; }
    curl -fL --retry 10 --retry-delay 2 --connect-timeout 20 \
      "https://raw.githubusercontent.com/$REPO_SLUG/$REPO_REF/scripts/update.sh" -o "$updater" \
      || { rm -rf -- "$updater_dir"; die "下载更新器失败"; }
  fi
  chmod 700 "$updater"
  log "切换到独立运维进程，避免覆盖正在运行的脚本"
  TEMPMAIL_DIR="$ROOT_DIR" TEMPMAIL_REPO="$REPO_SLUG" TEMPMAIL_REF="$REPO_REF" \
    TEMPMAIL_UPDATER_TMP="$updater_dir" exec bash "$updater" "$mode" "$@"
}

update_source() {
  run_updater update "$@"
}

rollback_source() {
  run_updater rollback "$@"
}

run_backup() {
  require_root
  local action="${1:-status}" filename remote password
  case "$action" in
    status|list)
      docker exec tempmail-app node server/src/cli/backup.js "$action"
      ;;
    create)
      password=""
      if [[ -t 0 ]]; then
        read -r -s -p "备份密码（后台已保存密码时可留空）: " password
        printf '\n'
      fi
      if [[ -n "$password" ]]; then
        printf '%s\n' "$password" | docker exec -i tempmail-app \
          node server/src/cli/backup.js create "${2:-}" --password-stdin
      else
        docker exec tempmail-app node server/src/cli/backup.js create "${2:-}"
      fi
      ;;
    restore)
      filename="${2:-}"
      [[ -n "$filename" ]] || die "用法：$0 backup restore <文件名> [--remote]"
      remote="${3:-}"
      [[ -z "$remote" || "$remote" == "--remote" ]] || die "第三个参数只支持 --remote"
      read -r -p "恢复会覆盖当前数据库，输入 RESTORE 继续: " password
      [[ "$password" == "RESTORE" ]] || die "已取消"
      password=""
      if [[ -t 0 ]]; then
        read -r -s -p "备份密码（未加密可留空）: " password
        printf '\n'
      fi
      if [[ -n "$password" ]]; then
        local restore_args=(restore "$filename")
        [[ "$remote" == "--remote" ]] && restore_args+=(--remote)
        printf '%s\n' "$password" | docker exec -i tempmail-app \
          node server/src/cli/backup.js "${restore_args[@]}" --password-stdin
      else
        docker exec tempmail-app node server/src/cli/backup.js restore "$filename" $remote
      fi
      docker restart tempmail-app >/dev/null
      wait_healthy || die "恢复后 tempmail-app 未通过健康检查"
      log "恢复完成，应用已重启"
      ;;
    *)
      die "用法：$0 backup [status|list|create [local|webdav]|restore <文件名> [--remote]]"
      ;;
  esac
}

pause_menu_updates() {
  local target
  clear 2>/dev/null || true
  echo "---------------- Temp Mail 更新回滚快照 ----------------"
  TEMPMAIL_DIR="$ROOT_DIR" bash "$ROOT_DIR/scripts/update.sh" list
  echo "---------------------------------------------------------"
  read -r -p "输入要回滚的快照 ID（直接回车返回）: " target || return
  [[ -n "$target" ]] || return
  warn "回滚会覆盖源码、配置和数据库，并重建容器"
  read -r -p "确认回滚 $target？输入 ROLLBACK 继续: " answer || return
  [[ "$answer" == "ROLLBACK" ]] || { warn "已取消"; return; }
  rollback_source "$target" --yes
}

pause_menu() {
  [[ -t 0 ]] || return 0
  read -r -p "按 Enter 返回主菜单..." _ || true
}

show_information() {
  local web_domain mail_domain smtp_hostname admin_email version
  web_domain="$(env_value WEB_DOMAIN)"
  mail_domain="$(env_value MAIL_DOMAIN)"
  smtp_hostname="$(env_value SMTP_HOSTNAME)"
  admin_email="$(env_value ADMIN_EMAIL)"
  version="$(docker inspect -f '{{index .Config.Labels "org.opencontainers.image.version"}}' tempmail-app 2>/dev/null || true)"
  [[ -n "$version" && "$version" != "<no value>" ]] || version="1.0.0"
  echo "安装目录 : $ROOT_DIR"
  echo "网页地址 : ${web_domain:+https://$web_domain}"
  echo "邮箱域名 : ${mail_domain:-未配置}（邮箱地址 @ 后面的部分，MX 主机为 @）"
  echo "SMTP 主机: ${smtp_hostname:-未配置}（MX 目标、TLS 证书名和 PTR）"
  echo "管理员   : ${admin_email:-未配置}"
  echo "应用版本 : ${version:-1.0.0}"
  echo "管理后台 : ${web_domain:+https://$web_domain/admin}"
  echo "快捷命令 : tempmail（root 执行可打开交互式运维菜单）"
  echo "Telegram/AI 配置位于管理后台的“Telegram”和“系统设置”页面。"
  echo
  df -h "$ROOT_DIR" 2>/dev/null || true
  free -h 2>/dev/null || true
}

reset_admin_password() {
  local password confirm backup_file
  require_root
  require_install
  echo "此操作会重置全部 role=admin 账户的密码，并使现有登录会话失效。"
  read -r -s -p "新管理员密码（至少 10 位）: " password || die "已取消"
  printf '\n'
  read -r -s -p "再次输入新密码: " confirm || die "已取消"
  printf '\n'
  [[ ${#password} -ge 10 ]] || die "管理员密码至少需要 10 个字符"
  [[ "$password" == "$confirm" ]] || die "两次输入的密码不一致"
  backup_file="$ENV_FILE.before-admin-reset.$(date -u +%Y%m%dT%H%M%SZ)"
  cp -a "$ENV_FILE" "$backup_file"
  chmod 600 "$backup_file"
  set_env ADMIN_PASSWORD "$password"
  set_env ADMIN_FORCE_RESET 1
  log "正在重置管理员密码并重建应用"
  "${COMPOSE[@]}" up -d --no-deps --force-recreate tempmail-app
  if ! wait_healthy; then
    warn "密码重置后应用健康检查失败；.env 已备份到 $backup_file"
    return 1
  fi
  set_env ADMIN_PASSWORD ""
  set_env ADMIN_FORCE_RESET 0
  "${COMPOSE[@]}" up -d --no-deps --force-recreate tempmail-app
  wait_healthy || { warn "清理临时密码后应用健康检查失败，请运行 tempmail logs"; return 1; }
  rm -f -- "$backup_file"
  log "管理员密码已更新，临时密码已从 .env 清除"
  warn "请在管理后台再次确认管理员邮箱和其他安全设置"
}

menu_backup() {
  local choice filename remote
  while true; do
    clear 2>/dev/null || true
    cat <<'EOF'
---------------- Temp Mail 备份与恢复 ----------------
  1. 查看备份状态与文件列表
  2. 创建本地备份
  3. 创建 WebDAV 异地备份
  4. 恢复备份（危险）
  0. 返回主菜单
------------------------------------------------------
EOF
    read -r -p "请选择: " choice || { log "输入已结束，退出备份菜单"; return; }
    case "$choice" in
      1) run_backup status; pause_menu ;;
      2) run_backup create local; pause_menu ;;
      3) run_backup create webdav; pause_menu ;;
      4)
        run_backup list || true
        read -r -p "备份文件名: " filename || { log "输入已结束，退出备份菜单"; return; }
        [[ -n "$filename" ]] || continue
        read -r -p "从 WebDAV 恢复？[y/N]: " remote || { log "输入已结束，退出备份菜单"; return; }
        if [[ "${remote,,}" == "y" ]]; then
          run_backup restore "$filename" --remote
        else
          run_backup restore "$filename"
        fi
        pause_menu
        ;;
      0) return ;;
      *) warn "无效选项"; pause_menu ;;
    esac
  done
}

menu_updates() {
  local target
  clear 2>/dev/null || true
  echo "---------------- Temp Mail 更新回滚快照 ----------------"
  TEMPMAIL_DIR="$ROOT_DIR" bash "$ROOT_DIR/scripts/update.sh" list
  echo "---------------------------------------------------------"
  read -r -p "输入要回滚的快照 ID（直接回车返回）: " target || return
  [[ -n "$target" ]] || return
  warn "回滚会覆盖源码、配置和数据库，并重建容器"
  read -r -p "确认回滚 $target？输入 ROLLBACK 继续: " answer || return
  [[ "$answer" == "ROLLBACK" ]] || { warn "已取消"; return; }
  rollback_source "$target" --yes
}

run_private_site() {
  local action="${1:-status}" password confirm
  require_root
  require_install
  case "$action" in
    status|enable|disable)
      [[ $# -le 1 ]] || { warn "用法：tempmail private-site status|enable|disable|password"; return 1; }
      "${COMPOSE[@]}" exec -T tempmail-app node server/src/cli/private-site.js "$action"
      ;;
    password)
      [[ $# -eq 1 && -t 0 ]] || { warn "请在交互式终端执行 tempmail private-site password，不要在命令中传入密码。"; return 1; }
      IFS= read -r -s -p "新站点访问密码（8–256 个字符）: " password || { printf '\n'; return 1; }
      printf '\n'
      IFS= read -r -s -p "再次输入新密码: " confirm || { printf '\n'; return 1; }
      printf '\n'
      [[ "$password" == "$confirm" ]] || { warn "两次输入的密码不一致"; return 1; }
      # Feed the shell builtin directly to stdin; never put the password in process arguments or .env.
      printf '%s' "$password" | "${COMPOSE[@]}" exec -T tempmail-app node server/src/cli/private-site.js password
      ;;
    *) warn "用法：tempmail private-site status|enable|disable|password"; return 1 ;;
  esac
}

menu_private_site() {
  local choice confirm
  while true; do
    echo
    run_private_site status || true
    echo "1. 启用保护   2. 关闭保护   3. 设置或更换密码   0. 返回"
    read -r -p "请选择: " choice || return 0
    case "$choice" in
      1) run_private_site enable || true ;;
      2) read -r -p "关闭后网站入口不再要求站点密码，确定？[y/N] " confirm || return 0
         if [[ "$confirm" =~ ^[yY]$ ]]; then run_private_site disable || true; fi ;;
      3) run_private_site password || true ;;
      0) return 0 ;;
      *) warn "无效选项" ;;
    esac
  done
}

menu() {
  local choice web_domain health
  require_root
  require_install
  while true; do
    clear 2>/dev/null || true
    web_domain="$(env_value WEB_DOMAIN)"
    health="$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' tempmail-app 2>/dev/null || true)"
    cat <<EOF
==================================================================
 Temp Mail 运维控制台
------------------------------------------------------------------
 网页      https://${web_domain:-未配置}
 安装目录  $ROOT_DIR
 应用状态  ${health:-未运行}
------------------------------------------------------------------
  1. 查看状态与系统信息       2. 启动服务
  3. 停止服务                 4. 重启服务
  5. 实时日志                 6. 检查 HTTPS 证书
  7. DNS/端口/邮件诊断        8. 从 GitHub 更新
  9. 修改网页/邮箱域名       10. 备份与恢复
 11. 重置管理员密码         12. 数据库命令行
 13. 查看管理后台地址       14. 显示常用命令
 15. 更新回滚管理           16. 私密站点访问保护
  0. 退出
==================================================================
EOF
    read -r -p "请选择: " choice || { log "输入已结束，退出控制台"; return; }
    case "$choice" in
      1) show_status; pause_menu ;;
      2) "${COMPOSE[@]}" up -d; wait_healthy || warn "应用健康检查未通过"; pause_menu ;;
      3) "${COMPOSE[@]}" down; pause_menu ;;
      4) "${COMPOSE[@]}" restart; wait_healthy || warn "应用健康检查未通过"; pause_menu ;;
      5) "${COMPOSE[@]}" logs --tail=200 -f ;;
      6) show_https; pause_menu ;;
      7) diagnose; pause_menu ;;
      8) update_source; pause_menu ;;
      9) configure_domain; pause_menu ;;
      10) menu_backup ;;
      11) reset_admin_password; pause_menu ;;
      12) warn "高级操作：输入 \\q 退出数据库"; docker exec -it tempmail-db psql -U postgres -d tempmail; pause_menu ;;
      13) show_information; pause_menu ;;
      14) usage; pause_menu ;;
      15) menu_updates ;;
      16) menu_private_site ;;
      0) log "已退出运维控制台"; return ;;
      *) warn "无效选项"; pause_menu ;;
    esac
  done
}

usage() {
  cat <<EOF
用法：$0 <命令>

  up                         启动或更新容器
  down                       停止容器（保留数据库和证书卷）
  restart                    重启所有容器
  update                     拉取代码并执行安装/升级（带数据库快照和自动回滚）
  rollback [快照|latest]     回滚源码、配置和数据库；普通执行会要求确认
  updates                    列出可用的更新回滚快照
  logs [服务名]              查看日志
  status                     查看容器和 HTTPS 状态
  domain [网页域名] [邮箱域名] [SMTP主机名] 修改网页、邮箱与 SMTP 域名
  https                      检查 HTTPS 证书和 Caddy 日志
  diagnose                   检查 DNS、端口、邮件与 HTTPS
  backup status|list         查看备份
  backup create [local|webdav]
  backup restore <文件名> [--remote]
  private-site status|enable|disable|password  管理私密站点（密码交互输入）
  menu                       打开交互式运维菜单（root 快捷命令 tempmail）
EOF
}

main() {
  local command="${1:-}"
  [[ $# -gt 0 ]] && shift || true
  if [[ -z "$command" ]]; then
    if [[ -t 0 && -t 1 ]]; then
      menu
    else
      usage
    fi
    return
  fi
  case "$command" in
    up)
      require_install
      "${COMPOSE[@]}" up -d
      wait_healthy || warn "应用健康检查未通过"
      ;;
    down)
      require_install
      "${COMPOSE[@]}" down
      ;;
    restart)
      require_install
      "${COMPOSE[@]}" restart
      wait_healthy || warn "应用健康检查未通过"
      ;;
    update)
      require_install
      update_source "$@"
      ;;
    rollback)
      require_install
      rollback_source "$@"
      ;;
    updates)
      require_root
      require_install
      TEMPMAIL_DIR="$ROOT_DIR" bash "$ROOT_DIR/scripts/update.sh" list
      ;;
    logs)
      require_install
      if [[ -n "${1:-}" ]]; then
        docker logs --tail=200 -f "tempmail-$1"
      else
        "${COMPOSE[@]}" logs --tail=200 -f
      fi
      ;;
    status)
      require_install
      show_status
      ;;
    domain)
      require_install
      configure_domain "$@"
      ;;
    https)
      require_install
      show_https
      ;;
    diagnose)
      require_install
      diagnose
      ;;
    backup)
      require_install
      run_backup "$@"
      ;;
    private-site)
      run_private_site "$@"
      ;;
    menu)
      menu
      ;;
    help|-h|--help)
      usage
      ;;
    *)
      usage
      die "未知命令：$command"
      ;;
  esac
}

main "$@"
