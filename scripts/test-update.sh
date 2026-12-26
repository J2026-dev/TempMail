#!/usr/bin/env bash
set -Eeuo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TEST_DIR="$(mktemp -d)"
trap 'rm -rf -- "$TEST_DIR"' EXIT

make_root() {
  local root="$1"
  mkdir -p "$root/scripts"
  printf 'TEMPMAIL_TEST=1\n' > "$root/.env"
  if [[ -n "${2:-}" ]]; then printf 'ADMIN_FORCE_RESET=%s\n' "$2" >> "$root/.env"; fi
  printf 'services: {}\n' > "$root/docker-compose.yml"
  printf '#!/usr/bin/env bash\nexit 0\n' > "$root/scripts/manage.sh"
  chmod +x "$root/scripts/manage.sh"
  printf 'old\n' > "$root/version-marker"
}

make_source() {
  local source="$1"
  mkdir -p "$source/scripts"
  printf 'services: {}\n' > "$source/docker-compose.yml"
  cp "$REPO_DIR/scripts/manage.sh" "$source/scripts/manage.sh"
  cp "$REPO_DIR/scripts/update.sh" "$source/scripts/update.sh"
}

# 成功更新：创建快照、执行安装器并保留可供手动回滚的快照。
ROOT_DIR="$TEST_DIR/root-success"
SOURCE_DIR="$TEST_DIR/source-success"
make_root "$ROOT_DIR" 1
make_source "$SOURCE_DIR"
printf 'test-source-only\n' > "$SOURCE_DIR/.env"
mkdir -p "$SOURCE_DIR/.updates" "$SOURCE_DIR/server/src/.tmp-test"
touch "$SOURCE_DIR/.updates/test" "$SOURCE_DIR/server/src/.tmp-test/sample" "$SOURCE_DIR/server/src/.env.local"
printf 'app\n' > "$SOURCE_DIR/server/src/index.js"
# 运维菜单的分页等待函数不能被主菜单函数覆盖。
grep -q "^pause_menu()" "$SOURCE_DIR/scripts/manage.sh"
cat > "$SOURCE_DIR/scripts/install.sh" <<'EOF'
#!/usr/bin/env bash
set -Eeuo pipefail
bash -n "$TEMPMAIL_DIR/scripts/manage.sh"
[[ "$ADMIN_FORCE_RESET" == 0 ]]
grep -qx ADMIN_FORCE_RESET=0 "$TEMPMAIL_DIR/.env"
printf 'upgraded\n' > "$TEMPMAIL_DIR/update-test-result"
printf 'new\n' > "$TEMPMAIL_DIR/version-marker"
EOF

ADMIN_FORCE_RESET=1 TEMPMAIL_DIR="$ROOT_DIR" TEMPMAIL_SOURCE_DIR="$SOURCE_DIR" TEMPMAIL_UPDATE_TEST_MODE=1 \
  bash "$REPO_DIR/scripts/update.sh"
grep -qx 'upgraded' "$ROOT_DIR/update-test-result"
grep -qx 'new' "$ROOT_DIR/version-marker"
cmp -s "$ROOT_DIR/scripts/manage.sh" "$SOURCE_DIR/scripts/manage.sh"
snapshot="$(find "$ROOT_DIR/.updates" -mindepth 1 -maxdepth 1 -type d -name 'rollback-*' | head -n 1)"
[[ -n "$snapshot" ]]
grep -qx 'state=applied' "$snapshot/metadata.env"
(cd "$snapshot" && sha256sum -c SHA256SUMS >/dev/null)

grep -qx TEMPMAIL_TEST=1 "$ROOT_DIR/.env"
grep -qx ADMIN_FORCE_RESET=0 "$ROOT_DIR/.env"
grep -qx app "$ROOT_DIR/server/src/index.js"
[[ ! -e "$ROOT_DIR/server/src/.tmp-test" && ! -e "$ROOT_DIR/server/src/.env.local" && ! -e "$ROOT_DIR/.updates/test" ]]
if TEMPMAIL_DIR="$ROOT_DIR" TEMPMAIL_UPDATE_TEST_MODE=1 bash "$REPO_DIR/scripts/update.sh" rollback latest </dev/null; then
  echo 'Unattended rollback must require confirmation' >&2
  exit 1
fi
grep -qx 'new' "$ROOT_DIR/version-marker"
# 手动回滚：恢复源码与配置，保留失败现场。
TEMPMAIL_DIR="$ROOT_DIR" TEMPMAIL_UPDATE_TEST_MODE=1 \
  bash "$REPO_DIR/scripts/update.sh" rollback latest --yes
grep -qx 'old' "$ROOT_DIR/version-marker"
[[ ! -e "$ROOT_DIR/update-test-result" ]]
grep -qx 'state=rolled_back' "$snapshot/metadata.env"

# 安装器失败：自动回滚到更新前源码，返回非零并保留失败文件。
ROOT_FAIL="$TEST_DIR/root-fail"
SOURCE_FAIL="$TEST_DIR/source-fail"
make_root "$ROOT_FAIL"
make_source "$SOURCE_FAIL"
cat > "$SOURCE_FAIL/scripts/install.sh" <<'EOF'
#!/usr/bin/env bash
set -Eeuo pipefail
printf 'new\n' > "$TEMPMAIL_DIR/version-marker"
printf 'partial\n' > "$TEMPMAIL_DIR/partial-update-file"
exit 42
EOF

if TEMPMAIL_DIR="$ROOT_FAIL" TEMPMAIL_SOURCE_DIR="$SOURCE_FAIL" TEMPMAIL_UPDATE_TEST_MODE=1 \
  bash "$REPO_DIR/scripts/update.sh"; then
  printf 'expected failed update to return non-zero\n' >&2
  exit 1
fi
grep -qx 'old' "$ROOT_FAIL/version-marker"
grep -qx ADMIN_FORCE_RESET=0 "$ROOT_FAIL/.env"
[[ ! -e "$ROOT_FAIL/partial-update-file" ]]
find "$ROOT_FAIL/.updates" -mindepth 1 -maxdepth 1 -type d -name 'failed-*' | grep -q .
failed_snapshot="$(find "$ROOT_FAIL/.updates" -mindepth 1 -maxdepth 1 -type d -name 'rollback-*' | head -n 1)"
grep -qx 'state=failed_rolled_back' "$failed_snapshot/metadata.env"
(cd "$failed_snapshot" && sha256sum -c SHA256SUMS >/dev/null)

printf 'update worker, snapshot, manual rollback and automatic rollback tests passed\n'