#!/usr/bin/env bash
# Shared by the installer and the detached updater. Never copy an entire checkout.
copy_project() {
  local source="$1" destination="$2" name
  local -a files=()
  for name in .dockerignore .env.example Dockerfile docker-compose.yml package.json package-lock.json \
    db docker scripts/install.sh scripts/manage.sh scripts/update.sh scripts/source.sh \
    server/package.json server/src web/package.json web/index.html web/vite.config.js web/src web/public \
    docs/assets/theme-tokens.css; do
    if [[ -e "$source/$name" ]]; then files+=("$name"); fi
  done
  [[ -f "$source/docker-compose.yml" && -f "$source/scripts/install.sh" ]] || return 1
  tar -C "$source" --exclude='.env' --exclude='*/.*' \
    --exclude=node_modules --exclude=tmp --exclude=dist --exclude=backups --exclude=uploads \
    --exclude=audit-screenshots --exclude='*.log' --exclude='*.bak' --exclude='*.tmp' \
    -cf - -- "${files[@]}" | tar -C "$destination" --no-same-owner -xf -
}

# A reset is a one-shot operator action, never an upgrade or rollback setting.
disable_admin_reset() {
  local file="$1" tmp
  export ADMIN_FORCE_RESET=0
  [[ -f "$file" && ! -L "$file" ]] || return 1
  tmp="$(mktemp "$file.XXXXXX")" || return 1
  if ! awk '
    /^[[:space:]]*(export[[:space:]]+)?ADMIN_FORCE_RESET[[:space:]]*=/ { next }
    { print }
    END { print "ADMIN_FORCE_RESET=0" }
  ' "$file" > "$tmp" || ! mv -f -- "$tmp" "$file"; then
    rm -f -- "$tmp"
    return 1
  fi
}

# Do not turn a moving branch or an archive's self-calculated digest into a trust anchor.
# The Git route accepts an independently verified exact commit, checks its object ID,
# and fetches by that ID (never by the displayed branch name).
valid_repo() {
  [[ "$REPO_SLUG" =~ ^[a-zA-Z0-9][a-zA-Z0-9_.-]*/[a-zA-Z0-9][a-zA-Z0-9_.-]*$ ]] \
    || die "GitHub 仓库格式无效，应为 owner/repo"
}

safe_git() {
  timeout 180 env -u GIT_CONFIG -u GIT_CONFIG_PARAMETERS -u GIT_SSL_NO_VERIFY \
    -u GIT_DIR -u GIT_WORK_TREE -u GIT_COMMON_DIR -u GIT_INDEX_FILE \
    -u GIT_OBJECT_DIRECTORY -u GIT_ALTERNATE_OBJECT_DIRECTORIES \
    GIT_CONFIG_COUNT=0 GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_TERMINAL_PROMPT=0 \
    git -c http.sslVerify=true -c http.followRedirects=false -c credential.helper= \
    -c protocol.allow=never -c protocol.https.allow=always -c core.hooksPath=/dev/null \
    -c fetch.fsckObjects=true -c transfer.fsckObjects=true "$@"
}

require_git() {
  command -v git >/dev/null 2>&1 || die "Git 提交更新需要 git，请通过可信系统软件源安装 git，或选择归档/本地源码更新"
}

choose_update_source() {
  local choice candidate advertised_ref answer
  printf '\n更新方式（不信任未经确认的 main 或自算摘要）：\n' >&2
  printf '  1. GitHub 固定提交（推荐，只需可信完整提交号）\n' >&2
  printf '  2. GitHub 固定归档（需可信提交号和 SHA-256）\n' >&2
  printf '  3. 已验证的本地源码目录\n  0. 取消\n' >&2
  read -r -p '请选择 [1]: ' choice || die "输入已结束，更新已中止"
  case "${choice:-1}" in
    1)
      valid_repo
      require_git
      if candidate="$(safe_git ls-remote --exit-code "https://github.com/$REPO_SLUG.git" refs/heads/main 2>/dev/null)"; then
        read -r candidate advertised_ref <<< "$candidate"
        if [[ "$candidate" =~ ^[0-9a-f]{40}$ && "$advertised_ref" == refs/heads/main ]]; then
          log "GitHub main 当前报告的提交：$candidate（仅供查看，不是独立可信证明）"
        fi
      else
        warn "无法查询 main；仍可输入独立核验的指定提交"
      fi
      read -r -p '请输入已从可信渠道核验的完整 40 位提交号（不能直接信任上述查询结果）: ' GIT_REF \
        || die "输入已结束，更新已中止"
      [[ "$GIT_REF" =~ ^[0-9a-f]{40}$ ]] || die "必须指定完整的 40 位提交号"
      log "目标：$REPO_SLUG@$GIT_REF"
      ;;
    2)
      valid_repo
      read -r -p '请输入可信完整 40 位提交号: ' REPO_REF || die "输入已结束，更新已中止"
      read -r -p '请输入从独立可信渠道取得的归档 SHA-256: ' ARCHIVE_SHA256 || die "输入已结束，更新已中止"
      [[ "$REPO_REF" =~ ^[0-9a-f]{40}$ && "$ARCHIVE_SHA256" =~ ^[0-9a-f]{64}$ ]] \
        || die "提交号或归档摘要格式无效"
      log "目标：$REPO_SLUG@$REPO_REF"
      ;;
    3)
      read -r -p '请输入独立、已验证的源码目录: ' SOURCE_DIR || die "输入已结束，更新已中止"
      [[ -n "$SOURCE_DIR" ]] || die "源码目录不能为空"
      ;;
    0) log "已取消更新"; exit 0 ;;
    *) die "无效更新方式" ;;
  esac
  printf '验证源码后将创建数据库快照并升级，升级可能短暂停服。\n' >&2
  read -r -p '确认执行更新请输入 UPDATE: ' answer || die "输入已结束，更新已中止"
  if [[ "$answer" != UPDATE ]]; then
    log "已取消更新"
    exit 0
  fi
}
