#!/usr/bin/env bash
set -Eeuo pipefail
umask 077
source "$(dirname "${BASH_SOURCE[0]}")/source.sh"

ROOT_DIR="${TEMPMAIL_DIR:-/opt/tempmail}"
REPO_SLUG="${TEMPMAIL_REPO:-J2026-dev/TempMail}"
REPO_REF="${TEMPMAIL_REF:-}"
WORK_DIR=""
MODE="${1:-}"
[[ $# -gt 0 ]] && shift || true

log() { printf '\033[1;32m[tempmail-update]\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m[tempmail-update]\033[0m %s\n' "$*" >&2; }
die() { printf '\033[1;31m[tempmail-update]\033[0m %s\n' "$*" >&2; exit 1; }

cleanup() {
  if [[ -n "$WORK_DIR" ]]; then
    rm -rf -- "$WORK_DIR"
  fi
  if [[ -n "${TEMPMAIL_UPDATER_TMP:-}" ]]; then
    rm -rf -- "$TEMPMAIL_UPDATER_TMP"
  fi
}
trap cleanup EXIT INT TERM

retry() {
  local attempt
  for attempt in $(seq 1 10); do
    if "$@"; then
      return 0
    fi
    warn "第 $attempt/10 次尝试失败，2 秒后重试"
    sleep 2
  done
  return 1
}

[[ -d "$ROOT_DIR" ]] || die "安装目录不存在：$ROOT_DIR"
ROOT_DIR="$(cd "$ROOT_DIR" && pwd)"
[[ -f "$ROOT_DIR/.env" && -f "$ROOT_DIR/docker-compose.yml" ]] || die "找不到 Temp Mail 安装文件：$ROOT_DIR"

SNAPSHOT_ROOT="$ROOT_DIR/.updates"
COMPOSE=(docker compose --project-directory "$ROOT_DIR" --env-file "$ROOT_DIR/.env")
TEST_MODE="${TEMPMAIL_UPDATE_TEST_MODE:-0}"

if [[ $EUID -ne 0 && "$TEST_MODE" != "1" && -z "${TEMPMAIL_SOURCE_DIR:-}" && "$MODE" != "list" ]]; then
  die "请使用 root 或 sudo 运行更新与回滚"
fi

snapshot_dirs() {
  [[ -d "$SNAPSHOT_ROOT" ]] || return 0
  find "$SNAPSHOT_ROOT" -mindepth 1 -maxdepth 1 -type d -name 'rollback-*' -printf '%f\n' 2>/dev/null | sort -r
}

resolve_snapshot() {
  local requested="${1:-latest}" candidate
  [[ -d "$SNAPSHOT_ROOT" ]] || die "没有可用的更新回滚快照"
  case "$requested" in
    latest)
      candidate="$(find "$SNAPSHOT_ROOT" -mindepth 1 -maxdepth 1 -type d -name 'rollback-*' -printf '%f\n' 2>/dev/null | sort -r | head -n 1)"
      ;;
    rollback-*)
      candidate="$requested"
      ;;
    *)
      candidate="rollback-$requested"
      ;;
  esac
  [[ "$candidate" != */* && "$candidate" != *..* && -n "$candidate" && -d "$SNAPSHOT_ROOT/$candidate" ]] || die "找不到回滚快照：$requested"
  printf '%s' "$SNAPSHOT_ROOT/$candidate"
}

verify_snapshot() {
  local snapshot="$1"
  [[ -s "$snapshot/source.tar.gz" ]] || die "快照缺少源码归档：$snapshot"
  [[ -f "$snapshot/SHA256SUMS" ]] || die "快照缺少校验文件：$snapshot"
  (cd "$snapshot" && sha256sum -c SHA256SUMS >/dev/null) || die "回滚快照校验失败：$snapshot"
  tar -tzf "$snapshot/source.tar.gz" >/dev/null || die "回滚源码归档损坏：$snapshot"
}

write_checksums() {
  local snapshot="$1"
  (
    cd "$snapshot" || exit 1
    sha256sum source.tar.gz database.dump metadata.env > SHA256SUMS || exit 1
    if [[ -f app-image ]]; then sha256sum app-image >> SHA256SUMS || exit 1; fi
  ) || return 1
  chmod 600 "$snapshot"/* || return 1
}

create_snapshot() {
  local stamp app_version health
  stamp="$(date -u +%Y%m%dT%H%M%SZ)"
  SNAPSHOT_DIR="$SNAPSHOT_ROOT/rollback-$stamp-$$"
  local snapshot="$SNAPSHOT_DIR"
  mkdir -p "$snapshot"
  chmod 700 "$SNAPSHOT_ROOT" "$snapshot"

  health="$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' tempmail-app 2>/dev/null || true)"
  [[ "$health" == "healthy" || "$TEST_MODE" == "1" ]] \
    || die "更新前 tempmail-app 未处于 healthy 状态（当前：${health:-未运行}），已中止"

  if [[ "$TEST_MODE" != "1" ]]; then
    # Retain the running image before the installer replaces its shared tag.
    local image image_tag
    image="$(docker inspect -f '{{.Image}}' tempmail-app)" || die "无法读取当前应用镜像，已中止更新"
    image_tag="tempmail-rollback:$(basename "$snapshot")"
    docker tag "$image" "$image_tag" || die "无法保留更新前应用镜像，已中止更新"
    printf '%s\n' "$image_tag" > "$snapshot/app-image"
  fi

  log "创建源码与配置快照"
  tar -C "$ROOT_DIR" \
    --exclude='./.updates' --exclude='./backups' --exclude='./uploads' \
    --exclude='./node_modules' --exclude='./.git' \
    -czf "$snapshot/source.tar.gz" .

  if [[ "$TEST_MODE" == "1" ]]; then
    printf 'test-only database snapshot\n' > "$snapshot/database.dump"
  else
    command -v docker >/dev/null 2>&1 || die "缺少 docker"
    log "创建更新前数据库快照"
    if ! docker exec tempmail-app sh -ec \
      'pg_dump --exclude-schema=tempmail_runtime --format=custom --compress=9 --no-owner --no-privileges "$DATABASE_URL"' \
      > "$snapshot/database.dump"; then
      die "更新前数据库快照失败，已中止更新"
    fi
    [[ -s "$snapshot/database.dump" ]] || die "更新前数据库快照为空，已中止更新"
  fi

  app_version="$(sed -n 's/^[[:space:]]*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$ROOT_DIR/package.json" 2>/dev/null | head -n 1 || true)"
  cat > "$snapshot/metadata.env" <<META
created_at=$stamp
state=ready
source_ref=$REPO_REF
app_version=${app_version:-unknown}
root_dir=$ROOT_DIR
META
  write_checksums "$snapshot"

  local old keep=5
  mapfile -t old < <(snapshot_dirs)
  for ((keep=5; keep<${#old[@]}; keep++)); do
    rm -rf -- "$SNAPSHOT_ROOT/${old[$keep]}"
  done
}

move_source() {
  local source="$1" destination="$2" entry name
  mkdir -p "$destination" || return 1
  shopt -s dotglob nullglob
  for entry in "$source"/*; do
    name="$(basename "$entry")"
    case "$name" in
      backups|uploads|.updates) continue ;;
    esac
    if ! mv -- "$entry" "$destination/"; then
      shopt -u dotglob nullglob
      return 1
    fi
  done
  shopt -u dotglob nullglob
}

wait_for_app() {
  local attempt state
  for ((attempt=0; attempt<90; attempt++)); do
    state="$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' tempmail-app 2>/dev/null || true)"
    [[ "$state" != "healthy" ]] || return 0
    if [[ "$state" == unhealthy || "$state" == exited || "$state" == dead ]]; then
      warn "应用启动失败，当前状态：$state"
      return 1
    fi
    sleep 3
  done
  warn "应用未恢复健康，当前状态：${state:-未运行}"
  return 1
}

wait_for_caddy() {
  local attempt state
  for ((attempt=0; attempt<60; attempt++)); do
    state="$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' tempmail-caddy 2>/dev/null || true)"
    [[ "$state" == "healthy" ]] && return 0
    # Older rollback snapshots predate the Caddy healthcheck. Keep those
    # versions usable by validating their generated config while the proxy
    # process is running.
    if [[ "$state" == "running" ]] && docker exec tempmail-caddy \
      caddy validate --config /tmp/Caddyfile --adapter caddyfile >/dev/null 2>&1; then
      return 0
    fi
    if [[ "$state" == unhealthy || "$state" == exited || "$state" == dead ]]; then
      warn "Caddy 启动失败，当前状态：$state"
      return 1
    fi
    sleep 3
  done
  warn "Caddy 未恢复就绪，当前状态：${state:-未运行}"
  return 1
}

prepare_restore_list() {
  local dump="$1" list="$2"
  docker exec -i tempmail-db pg_restore --list < "$dump" > "$list.raw" || return 1
  # pgcrypto belongs to postgres-init; do not drop it under the app role.
  awk '
    /^[0-9]+;[[:space:]]+[0-9]+[[:space:]]+[0-9]+[[:space:]]+EXTENSION[[:space:]]+-[[:space:]]+pgcrypto([[:space:]]|$)/ { print ";" $0; next }
    /^[0-9]+;[[:space:]]+[0-9]+[[:space:]]+[0-9]+[[:space:]]+COMMENT[[:space:]]+-[[:space:]]+EXTENSION[[:space:]]+pgcrypto([[:space:]]|$)/ { print ";" $0; next }
    /^[0-9]+;[[:space:]]+[0-9]+[[:space:]]+[0-9]+[[:space:]]+SCHEMA[[:space:]]+-[[:space:]]+public([[:space:]]|$)/ { print ";" $0; next }
    /^[0-9]+;[[:space:]]+[0-9]+[[:space:]]+[0-9]+[[:space:]]+COMMENT[[:space:]]+-[[:space:]]+SCHEMA[[:space:]]+public([[:space:]]|$)/ { print ";" $0; next }
    /tempmail_runtime/ { print ";" $0; next }
    { print }
  ' "$list.raw" > "$list" || return 1
}

restore_database() {
  local dump="$1" list="$2" remote_list="/tmp/tempmail-rollback-$$.list" status=0 sql="$2.sql"
  docker cp "$list" "tempmail-db:$remote_list" || return 1
  # Generate before opening the transaction. --clean alone cannot remove tables
  # introduced by newer versions, whose foreign keys can block old-table drops.
  docker exec -i tempmail-db pg_restore \
    --no-owner --no-privileges --use-list "$remote_list" --file - < "$dump" > "$sql" || status=$?
  docker exec tempmail-db rm -f "$remote_list" >/dev/null 2>&1 || true
  [[ "$status" == "0" && -s "$sql" ]] || return 1
  # Reset only the application's public schema. DROP, extension recreation and
  # all restored data share one transaction, so an error leaves the DB intact.
  # --no-owner plus SET ROLE ensures restored objects belong to the app role.
  {
    printf '%s\n' 'BEGIN;'
    cat <<'SQL'
DO $maintenance$
BEGIN
  IF NOT pg_try_advisory_xact_lock(1731843695, 741291037) OR NOT pg_try_advisory_xact_lock(1731843695, 741291038) THEN
    RAISE EXCEPTION 'TEMPMAIL_RESTORE_MAINTENANCE_DENIED: database busy';
  END IF;
  IF to_regclass('tempmail_runtime.restore_guard') IS NOT NULL THEN
    IF EXISTS (SELECT 1 FROM tempmail_runtime.restore_guard WHERE pending) THEN
      RAISE EXCEPTION 'TEMPMAIL_RESTORE_MAINTENANCE_DENIED: Pending application restore requires explicit recovery';
    END IF;
    UPDATE tempmail_runtime.restore_guard SET generation=generation+1 WHERE id=1;
  END IF;
END;
$maintenance$;
SQL
    printf '%s\n' 'DROP SCHEMA public CASCADE;' 'CREATE SCHEMA public AUTHORIZATION postgres;' \
      'CREATE EXTENSION pgcrypto WITH SCHEMA public;' \
      'REVOKE CREATE ON SCHEMA public FROM PUBLIC;' 'GRANT USAGE, CREATE ON SCHEMA public TO tempmail;' 'SET ROLE tempmail;'
    # A truncated/unreadable stream must never commit just the schema reset.
    cat "$sql" || return 1
    cat <<'SQL'
DO $revoke$
BEGIN
  IF to_regclass('public.sessions') IS NOT NULL THEN DELETE FROM public.sessions; END IF;
  IF to_regclass('public.site_access_sessions') IS NOT NULL THEN DELETE FROM public.site_access_sessions; END IF;
  IF to_regclass('public.api_keys') IS NOT NULL THEN UPDATE public.api_keys SET revoked_at=now() WHERE revoked_at IS NULL; END IF;
  IF to_regclass('public.telegram_bind_codes') IS NOT NULL THEN DELETE FROM public.telegram_bind_codes; END IF;
  IF to_regclass('public.telegram_links') IS NOT NULL THEN DELETE FROM public.telegram_links; END IF;
  IF to_regclass('public.telegram_link_trash') IS NOT NULL THEN DELETE FROM public.telegram_link_trash; END IF;
  IF to_regclass('public.outbound_queue') IS NOT NULL THEN
    UPDATE public.outbound_queue SET status='failed',locked_at=NULL,last_error='Restore: pending delivery cancelled' WHERE status IN ('queued','retry','sending');
  END IF;
  IF to_regclass('public.sent_messages') IS NOT NULL THEN
    UPDATE public.sent_messages SET status='failed',error='Restore: pending delivery cancelled' WHERE status IN ('queued','sending');
  END IF;
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='mailboxes' AND column_name='deleted_by_type') THEN
    UPDATE public.mailboxes SET deleted_by_id='' WHERE deleted_by_type='telegram';
  END IF;
END;
$revoke$;
COMMIT;
SQL
  } | docker exec -i tempmail-db psql --username postgres --dbname tempmail \
    -X --set ON_ERROR_STOP=1 2>"$sql.error" || {
      if grep -q 'TEMPMAIL_RESTORE_MAINTENANCE_DENIED:' "$sql.error"; then return 75; fi
      return 1
    }
}

image_override() {
  printf 'services:\n  tempmail-app:\n    image: %s\n' "$2" > "$1"
}

start_saved_version() {
  local image="$1" override="$2" configured_image
  # Service-filtered config also includes dependencies. Read only the app's
  # image from canonical YAML; --images would return database/scanner images too.
  configured_image="$("${COMPOSE[@]}" -f "$ROOT_DIR/docker-compose.yml" config --format yaml tempmail-app | awk '
    /^  tempmail-app:$/ { app=1; next }
    app && /^  [^ ]/ { app=0 }
    app && /^    image: / { sub(/^    image: /, ""); print }
  ')" || return 1
  [[ -n "$configured_image" && "$configured_image" != *$'\n'* ]] || return 1
  # Future plain `compose up` must also select the restored application image.
  docker tag "$image" "$configured_image" || return 1
  image_override "$override" "$image" || return 1
  "${COMPOSE[@]}" -f "$ROOT_DIR/docker-compose.yml" -f "$override" up -d --no-build --pull never || return 1
  wait_for_app || return 1
  wait_for_caddy || return 1
}

perform_restore() {
  # Bash suppresses errexit in if-call trees. Check each required command.
  if [[ "$TEST_MODE" != "1" ]]; then
    services_stopped=1
    "${COMPOSE[@]}" stop tempmail-app tempmail-caddy || return 1
    docker exec tempmail-db pg_dump --username postgres --dbname tempmail \
      --exclude-schema=tempmail_runtime --format=custom --no-owner --no-privileges > "$failed_dir/database.dump" || return 1
    [[ -s "$failed_dir/database.dump" ]] || return 1
    prepare_restore_list "$failed_dir/database.dump" "$failed_dir/recovery.list" || return 1
  fi
  source_changed=1
  move_source "$ROOT_DIR" "$failed_dir/source" || return 1
  source_cleared=1
  cp -a "$staged"/. "$ROOT_DIR"/ || return 1
  chmod 600 "$ROOT_DIR/.env" || return 1
  chmod +x "$ROOT_DIR"/scripts/*.sh 2>/dev/null || true
  chmod +x "$ROOT_DIR"/docker/postgres-init/*.sh 2>/dev/null || true
  if [[ "$TEST_MODE" != "1" ]]; then
    log "恢复快照数据库（应用角色 tempmail）"
    database_attempted=1
    local restore_status=0
    restore_database "$snapshot/database.dump" "$failed_dir/target.list" || restore_status=$?
    if [[ "$restore_status" == 75 ]]; then
      maintenance_denied=1; database_attempted=0; return 1
    fi
    [[ "$restore_status" == 0 ]] || return 1
    log "使用保留的镜像启动回滚版本"
    start_saved_version "$target_image" "$failed_dir/target-image.yml" || return 1
  fi
}

recover_failed_rollback() {
  warn "回滚未完成，正在恢复回滚操作前的源码、数据库与服务"
  if [[ "$TEST_MODE" != "1" && "$services_stopped" == "1" ]]; then
    "${COMPOSE[@]}" stop tempmail-app tempmail-caddy || return 1
  fi
  if [[ "$source_changed" == "1" ]]; then
    if [[ "$source_cleared" == "1" ]]; then
      move_source "$ROOT_DIR" "$failed_dir/rollback-attempt" || return 1
    fi
    move_source "$failed_dir/source" "$ROOT_DIR" || return 1
  fi
  if [[ "$TEST_MODE" != "1" && "$services_stopped" == "1" ]]; then
    if [[ "$maintenance_denied" == "1" ]]; then
      warn '数据库维护拒绝回滚，保留停止状态；不得自动恢复旧数据或重启服务。'
      return 1
    fi
    if [[ "$database_attempted" == "1" ]]; then
      restore_database "$failed_dir/database.dump" "$failed_dir/recovery.list" || return 1
    fi
    start_saved_version "$current_image" "$failed_dir/recovery-image.yml" || return 1
  fi
}

restore_snapshot() {
  local snapshot="$1" failed_dir stamp staged target_image="" current_image=""
  local source_changed=0 source_cleared=0 services_stopped=0 database_attempted=0 maintenance_denied=0
  verify_snapshot "$snapshot"
  stamp="$(date -u +%Y%m%dT%H%M%SZ)"
  failed_dir="$SNAPSHOT_ROOT/failed-$stamp-$$"
  # Keep the current recovery plus four previous attempts, including early failures.
  local -a prior=()
  local old
  mapfile -t prior < <(find "$SNAPSHOT_ROOT" -mindepth 1 -maxdepth 1 -type d -name 'failed-*' -printf '%f\n' | sort -r)
  for old in "${prior[@]:4}"; do
    [[ "$old" =~ ^failed-[0-9]{8}T[0-9]{6}Z-[0-9]+$ ]] || continue
    rm -rf -- "$SNAPSHOT_ROOT/$old" || return 1
  done
  mkdir -p "$failed_dir/staged" || return 1
  chmod 700 "$failed_dir" || return 1
  staged="$failed_dir/staged"
  # Validate and unpack before stopping mail or changing live source files.
  tar -xzf "$snapshot/source.tar.gz" -C "$staged" || return 1
  [[ -f "$staged/.env" && -f "$staged/docker-compose.yml" ]] || { warn "回滚源码缺少配置文件"; return 1; }
  disable_admin_reset "$staged/.env" || return 1
  warn "正在回滚到：$(basename "$snapshot")"
  if [[ "$TEST_MODE" != "1" ]]; then
    local image
    local stage_compose=(docker compose --project-directory "$staged" --env-file "$staged/.env")
    "${stage_compose[@]}" -f "$staged/docker-compose.yml" config --quiet || return 1
    image="$(docker inspect -f '{{.Image}}' tempmail-app)" || return 1
    current_image="tempmail-rollback:recovery-$stamp-$$"
    docker tag "$image" "$current_image" || return 1
    printf '%s\n' "$current_image" > "$failed_dir/app-image" || return 1
    "${COMPOSE[@]}" up -d tempmail-db || return 1
    prepare_restore_list "$snapshot/database.dump" "$failed_dir/target.list" || return 1
    if [[ -f "$snapshot/app-image" ]]; then
      IFS= read -r target_image < "$snapshot/app-image" || return 1
      [[ "$target_image" == tempmail-rollback:rollback-* ]] || return 1
      docker image inspect "$target_image" >/dev/null || return 1
    else
      # Legacy snapshots have no pinned image: build before the outage starts.
      target_image="tempmail-rollback:legacy-$stamp-$$"
      image_override "$failed_dir/build-image.yml" "$target_image" || return 1
      "${stage_compose[@]}" -f "$staged/docker-compose.yml" -f "$failed_dir/build-image.yml" build tempmail-app || return 1
    fi
  fi
  if ! perform_restore; then
    if recover_failed_rollback; then
      warn "回滚失败，已恢复操作前服务。失败现场：$failed_dir"
      return 2
    else
      warn "回滚与补偿恢复均未完成；为避免使用不匹配的数据继续写入，请检查 $failed_dir 并运行 tempmail diagnose"
    fi
    return 1
  fi

  printf 'state=rolled_back\nrolled_back_at=%s\n' "$stamp" >> "$snapshot/metadata.env" || return 1
  write_checksums "$snapshot" || return 1
  log "回滚完成。更新失败时的文件保存在：$failed_dir"
}

list_snapshots() {
  local snapshot state
  if [[ -z "$(snapshot_dirs)" ]]; then
    log "当前没有更新回滚快照"
    return
  fi
  printf '%-42s %-12s %s\n' "快照" "状态" "创建时间"
  while IFS= read -r snapshot; do
    [[ -n "$snapshot" ]] || continue
    state="$(sed -n 's/^state=//p' "$SNAPSHOT_ROOT/$snapshot/metadata.env" 2>/dev/null | tail -n 1)"
    printf '%-42s %-12s %s\n' "$snapshot" "${state:-unknown}" "${snapshot#rollback-}"
  done < <(snapshot_dirs)
}

case "$MODE" in
  list|--list)
    list_snapshots
    exit 0
    ;;
  rollback|--rollback)
    target="${1:-latest}"
    if [[ "${2:-}" != "--yes" ]]; then
      [[ -t 0 ]] || die "非交互回滚必须显式传入 --yes"
      printf '回滚会覆盖当前源码、配置和数据库。输入 ROLLBACK 继续：' >&2
      read -r answer || die "已取消"
      [[ "$answer" == "ROLLBACK" ]] || die "已取消"
    fi
    snapshot="$(resolve_snapshot "$target")"
    if restore_snapshot "$snapshot"; then
      exit 0
    else
      restore_status=$?
      if [[ "$restore_status" == 2 ]]; then
        die "目标版本回滚失败，但已恢复操作前服务；请检查失败现场：$SNAPSHOT_ROOT"
      fi
      die "回滚未完成，请检查上方恢复状态"
    fi
    ;;
  ""|update|--update) ;;
  *)
    die "用法：$0 [update|rollback [快照|latest] [--yes]|list]"
    ;;
esac

SOURCE_DIR="${TEMPMAIL_SOURCE_DIR:-}"
ARCHIVE_SHA256="${TEMPMAIL_SHA256:-}"
GIT_REF=""
if [[ $# -ne 0 ]]; then
  [[ $# -eq 2 && "$1" == --git-ref ]] || die "用法：tempmail update [--git-ref <可信完整提交>]"
  [[ -z "$SOURCE_DIR" && -z "$REPO_REF" && -z "$ARCHIVE_SHA256" ]] \
    || die "--git-ref 不能与其他更新来源参数同时使用"
  GIT_REF="$2"
  [[ "$GIT_REF" =~ ^[0-9a-f]{40}$ ]] || die "必须指定完整的 40 位提交号"
elif [[ -z "$SOURCE_DIR" && -z "$REPO_REF" && -z "$ARCHIVE_SHA256" ]]; then
  if [[ -t 0 ]]; then
    choose_update_source
  elif [[ -z "$MODE" ]]; then
    die "非交互更新 main 请显式运行 tempmail update"
  fi
fi

if [[ -z "$SOURCE_DIR" ]]; then
  valid_repo
  if [[ -z "$REPO_REF" && -z "$ARCHIVE_SHA256" ]]; then
    require_git
    WORK_DIR="$(mktemp -d)"
    SOURCE_DIR="$WORK_DIR/source"
    log "获取 GitHub 仓库 $REPO_SLUG@${GIT_REF:-main}"
    safe_git init --quiet --template= --object-format=sha1 "$SOURCE_DIR" || die "无法初始化独立 Git 目录"
    # Resolve main only once. Checkout and record the exact commit from this fetch.
    safe_git -C "$SOURCE_DIR" fetch --quiet --no-tags --depth=1 --no-recurse-submodules \
      "https://github.com/$REPO_SLUG.git" "${GIT_REF:-refs/heads/main}" || die "Git 下载或对象校验失败"
    REPO_REF="$(safe_git -C "$SOURCE_DIR" rev-parse --verify 'FETCH_HEAD^{commit}')" \
      || die "无法解析下载的 Git 提交"
    [[ "$REPO_REF" =~ ^[0-9a-f]{40}$ ]] || die "下载的 Git 提交号无效"
    [[ -z "$GIT_REF" || "$REPO_REF" == "$GIT_REF" ]] \
      || die "下载的 Git 提交与可信提交号不匹配，更新已中止"
    log "检出 $REPO_SLUG@$REPO_REF"
    safe_git -C "$SOURCE_DIR" checkout --quiet --detach --no-recurse-submodules "$REPO_REF" \
      || die "检出 Git 提交失败"
    [[ "$(safe_git -C "$SOURCE_DIR" rev-parse --verify HEAD)" == "$REPO_REF" ]] \
      || die "检出版本不匹配，更新已中止"
  else
    [[ "$REPO_REF" =~ ^[0-9a-f]{40}$ && "$ARCHIVE_SHA256" =~ ^[0-9a-f]{64}$ ]] \
      || die "归档更新必须同时指定可信的 TEMPMAIL_REF（40 位提交号）和 TEMPMAIL_SHA256（64 位摘要）"
    WORK_DIR="$(mktemp -d)"
    log "下载固定版本 $REPO_SLUG@$REPO_REF"
    # Treat a redirect as a download error rather than following it or saving its body.
    retry curl -q --proto '=https' --fail --location --max-redirs 0 --connect-timeout 20 --max-time 180 \
      "https://codeload.github.com/$REPO_SLUG/tar.gz/$REPO_REF" -o "$WORK_DIR/repo.tar.gz" || die "下载失败"
    (cd "$WORK_DIR" && printf '%s  repo.tar.gz\n' "$ARCHIVE_SHA256" | sha256sum -c -) || die "归档摘要不匹配，更新已中止"
    SOURCE_DIR="$WORK_DIR/source"
    mkdir -p "$SOURCE_DIR"
    tar -xzf "$WORK_DIR/repo.tar.gz" -C "$SOURCE_DIR" --no-same-owner --strip-components=1
  fi
fi
SOURCE_DIR="$(cd "$SOURCE_DIR" && pwd -P)" || die "更新目录无效"
[[ -f "$SOURCE_DIR/docker-compose.yml" && -f "$SOURCE_DIR/scripts/install.sh" ]] || die "更新源不完整"
[[ "$SOURCE_DIR" != "$(cd "$ROOT_DIR" && pwd -P)" ]] || die "更新源必须独立于安装目录"
SNAPSHOT_DIR=""
disable_admin_reset "$ROOT_DIR/.env" || die "无法清除旧的管理员重置标记"
create_snapshot
export TEMPMAIL_ROLLBACK_DIR="$SNAPSHOT_DIR"

rollback_after_failure() {
  local reason="$1"
  local restore_status=0
  warn "$reason"
  warn "开始自动回滚到更新前状态"
  if restore_snapshot "$SNAPSHOT_DIR"; then
    printf 'state=failed_rolled_back\nfailed_at=%s\n' "$(date -u +%Y%m%dT%H%M%SZ)" >> "$SNAPSHOT_DIR/metadata.env"
    write_checksums "$SNAPSHOT_DIR"
    die "更新失败，已自动回滚。请检查上方日志后再重试。"
  else
    restore_status=$?
    if [[ "$restore_status" == 2 ]]; then
      printf 'state=failed_rolled_back\nfailed_at=%s\n' "$(date -u +%Y%m%dT%H%M%SZ)" >> "$SNAPSHOT_DIR/metadata.env"
      write_checksums "$SNAPSHOT_DIR" || true
      die "更新失败，目标版本未能启动，已恢复更新前服务。失败现场：$SNAPSHOT_DIR"
    fi
  fi
  die "更新失败且自动回滚未完成；请保留服务器现场并检查 $SNAPSHOT_DIR"
}

if ! copy_project "$SOURCE_DIR" "$ROOT_DIR"; then
  rollback_after_failure "源码下载或覆盖失败"
fi

log "运行安装器完成升级"
  if TEMPMAIL_DIR="$ROOT_DIR" TEMPMAIL_UPGRADE=1 TEMPMAIL_UPDATE_TEST_MODE="$TEST_MODE" \
  bash "$ROOT_DIR/scripts/install.sh"; then
  printf 'state=applied\napplied_at=%s\n' "$(date -u +%Y%m%dT%H%M%SZ)" >> "$SNAPSHOT_DIR/metadata.env"
  write_checksums "$SNAPSHOT_DIR"
  log "更新完成：$ROOT_DIR"
  log "如需撤销本次更新：tempmail rollback latest"
else
  rollback_after_failure "安装或健康检查失败"
fi
