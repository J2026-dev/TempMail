#!/usr/bin/env bash
set -Eeuo pipefail
umask 077

ROOT_DIR="${TEMPMAIL_DIR:-/opt/tempmail}"
REPO_SLUG="${TEMPMAIL_REPO:-J2026-dev/TempMail}"
REPO_REF="${TEMPMAIL_REF:-main}"
WORK_DIR=""
MODE="${1:-update}"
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
  [[ -n "$candidate" && -d "$SNAPSHOT_ROOT/$candidate" ]] || die "找不到回滚快照：$requested"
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
    cd "$snapshot"
    sha256sum source.tar.gz database.dump metadata.env > SHA256SUMS
  )
  chmod 600 "$snapshot"/*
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
      'pg_dump --format=custom --compress=9 --no-owner --no-privileges "$DATABASE_URL"' \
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

restore_snapshot() {
  local snapshot="$1" failed_dir stamp health
  verify_snapshot "$snapshot"
  stamp="$(date -u +%Y%m%dT%H%M%SZ)"
  failed_dir="$SNAPSHOT_ROOT/failed-$stamp-$$"
  mkdir -p "$failed_dir"
  chmod 700 "$failed_dir"

  warn "正在回滚到：$(basename "$snapshot")"
  if [[ "$TEST_MODE" != "1" ]]; then
    "${COMPOSE[@]}" stop tempmail-app tempmail-caddy >/dev/null 2>&1 || true
    "${COMPOSE[@]}" up -d tempmail-db >/dev/null
  fi

  shopt -s dotglob nullglob
  local entry name
  for entry in "$ROOT_DIR"/*; do
    name="$(basename "$entry")"
    case "$name" in
      backups|uploads|.updates) continue ;;
    esac
    mv -- "$entry" "$failed_dir/"
  done
  shopt -u dotglob nullglob
  tar -xzf "$snapshot/source.tar.gz" -C "$ROOT_DIR"
  chmod 600 "$ROOT_DIR/.env" 2>/dev/null || true
  chmod +x "$ROOT_DIR"/scripts/*.sh "$ROOT_DIR"/docker/postgres-init/*.sh 2>/dev/null || true

  if [[ "$TEST_MODE" != "1" ]]; then
    log "恢复更新前数据库"
    docker exec -i tempmail-db pg_restore \
      --username postgres --dbname tempmail \
      --clean --if-exists --no-owner --no-privileges \
      --single-transaction --exit-on-error < "$snapshot/database.dump" \
      || die "数据库回滚失败；源码快照和失败文件仍保留在 $SNAPSHOT_ROOT"
    log "重建并启动回滚后的版本"
    "${COMPOSE[@]}" up -d --build
    for ((health=0; health<90; health++)); do
      local state
      state="$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' tempmail-app 2>/dev/null || true)"
      [[ "$state" == "healthy" ]] && break
      sleep 3
    done
    [[ "${state:-}" == "healthy" ]] || die "源码与数据库已回滚，但应用健康检查失败；失败文件保留在 $failed_dir"
  fi

  printf 'state=rolled_back\nrolled_back_at=%s\n' "$stamp" >> "$snapshot/metadata.env"
  write_checksums "$snapshot"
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
    if [[ "${2:-}" != "--yes" && -t 0 ]]; then
      printf '回滚会覆盖当前源码、配置和数据库。输入 ROLLBACK 继续：' >&2
      read -r answer || die "已取消"
      [[ "$answer" == "ROLLBACK" ]] || die "已取消"
    fi
    snapshot="$(resolve_snapshot "$target")"
    restore_snapshot "$snapshot"
    exit 0
    ;;
  update|--update) ;;
  *)
    die "用法：$0 [update|rollback [快照|latest] [--yes]|list]"
    ;;
esac

WORK_DIR="$(mktemp -d)"
SOURCE_DIR="${TEMPMAIL_SOURCE_DIR:-}"

SNAPSHOT_DIR=""
create_snapshot
export TEMPMAIL_ROLLBACK_DIR="$SNAPSHOT_DIR"

update_source() {
  if [[ -n "$SOURCE_DIR" ]]; then
    SOURCE_DIR="$(cd "$SOURCE_DIR" && pwd)" || return 1
    if [[ ! -f "$SOURCE_DIR/docker-compose.yml" || ! -f "$SOURCE_DIR/scripts/install.sh" ]]; then
      warn "本地更新源不完整：$SOURCE_DIR"
      return 1
    fi
    log "使用本地更新源：$SOURCE_DIR"
    if [[ "$(cd "$SOURCE_DIR" && pwd -P)" != "$(cd "$ROOT_DIR" && pwd -P)" ]]; then
      cp -a "$SOURCE_DIR"/. "$ROOT_DIR"/ || return 1
    fi
  elif [[ -d "$ROOT_DIR/.git" ]] && command -v git >/dev/null 2>&1; then
    log "从 Git 更新 $REPO_SLUG@$REPO_REF"
    retry git -C "$ROOT_DIR" pull --ff-only origin "$REPO_REF" || return 1
  else
    command -v curl >/dev/null 2>&1 || { warn "缺少 curl"; return 1; }
    command -v tar >/dev/null 2>&1 || { warn "缺少 tar"; return 1; }
    log "从 GitHub 下载 $REPO_SLUG@$REPO_REF"
    retry curl -fL --connect-timeout 20 \
      "https://codeload.github.com/$REPO_SLUG/tar.gz/$REPO_REF" -o "$WORK_DIR/repo.tar.gz" \
      || return 1
    mkdir -p "$WORK_DIR/source"
    tar -xzf "$WORK_DIR/repo.tar.gz" -C "$WORK_DIR/source" --strip-components=1 || return 1
    if [[ ! -f "$WORK_DIR/source/docker-compose.yml" || ! -f "$WORK_DIR/source/scripts/install.sh" ]]; then
      warn "更新包结构不完整"
      return 1
    fi
    SOURCE_DIR="$WORK_DIR/source"
    cp -a "$SOURCE_DIR"/. "$ROOT_DIR"/ || return 1
  fi
}

rollback_after_failure() {
  local reason="$1"
  warn "$reason"
  warn "开始自动回滚到更新前状态"
  if restore_snapshot "$SNAPSHOT_DIR"; then
    printf 'state=failed_rolled_back\nfailed_at=%s\n' "$(date -u +%Y%m%dT%H%M%SZ)" >> "$SNAPSHOT_DIR/metadata.env"
    write_checksums "$SNAPSHOT_DIR"
    die "更新失败，已自动回滚。请检查上方日志后再重试。"
  fi
  die "更新失败且自动回滚未完成；请保留服务器现场并检查 $SNAPSHOT_DIR"
}

if ! update_source; then
  rollback_after_failure "源码下载或覆盖失败"
fi

log "运行安装器完成升级"
if TEMPMAIL_DIR="$ROOT_DIR" TEMPMAIL_UPDATE_TEST_MODE="$TEST_MODE" \
  bash "$ROOT_DIR/scripts/install.sh"; then
  printf 'state=applied\napplied_at=%s\n' "$(date -u +%Y%m%dT%H%M%SZ)" >> "$SNAPSHOT_DIR/metadata.env"
  write_checksums "$SNAPSHOT_DIR"
  log "更新完成：$ROOT_DIR"
  log "如需撤销本次更新：tempmail rollback latest"
else
  rollback_after_failure "安装或健康检查失败"
fi