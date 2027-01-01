#!/usr/bin/env bash
set -Eeuo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TEST_DIR="$(mktemp -d)"
trap 'rm -rf -- "$TEST_DIR"' EXIT

# Stub the snapshot health probe and allow only local Git transport.
unset TEMPMAIL_UPDATER_TMP TEMPMAIL_REPO TEMPMAIL_REF TEMPMAIL_SHA256 TEMPMAIL_SOURCE_DIR
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES
export GIT_ALLOW_PROTOCOL=file GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_COUNT=0
FIXTURE_BIN="$TEST_DIR/fixture-bin"
mkdir -p "$FIXTURE_BIN"
printf '#!/usr/bin/env bash\nexit 1\n' > "$FIXTURE_BIN/docker"
chmod +x "$FIXTURE_BIN/docker"
export PATH="$FIXTURE_BIN:$PATH"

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
  cp "$REPO_DIR/scripts/update.sh" "$REPO_DIR/scripts/source.sh" "$source/scripts/"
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

# The real snapshot path uses a Docker stub that fails after writing a partial
# dump. No completed (or temporary) snapshot may leak into rollback selection.
(
  root="$TEST_DIR/root-dump-failure"
  make_root "$root"
  mkdir -p "$TEST_DIR/fail-bin"
  cat > "$TEST_DIR/fail-bin/docker" <<'EOF'
#!/usr/bin/env bash
case "$1" in
  inspect) if [[ "$3" == '{{.Image}}' ]]; then echo fixture; else echo healthy; fi ;;
  tag) [[ "$3" == tempmail-rollback:rollback-* ]] ;;
  exec) [[ "$*" == *pg_dump* ]] || exit 99; echo partial; exit 42 ;;
  *) exit 99 ;;
esac
EOF
  chmod +x "$TEST_DIR/fail-bin/docker"
  if PATH="$TEST_DIR/fail-bin:$PATH" TEMPMAIL_DIR="$root" TEMPMAIL_SOURCE_DIR="$SOURCE_DIR" TEMPMAIL_UPDATE_TEST_MODE=0 \
      bash "$REPO_DIR/scripts/update.sh" > "$TEST_DIR/dump-output" 2>&1; then exit 1; fi
  grep -q '更新前数据库快照失败' "$TEST_DIR/dump-output"
  [[ -z "$(find "$root/.updates" -mindepth 1 -print -quit)" ]]
  grep -qx old "$root/version-marker"
  printf 'Failed dump leaves no snapshot passed\n'
)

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
# Previously interrupted updates must not shadow a completed snapshot.
mkdir -p "$ROOT_DIR/.updates/rollback-99999999T000000Z-1"
printf incomplete > "$ROOT_DIR/.updates/rollback-99999999T000000Z-1/source.tar.gz"
truncated="$ROOT_DIR/.updates/rollback-99999999T000000Z-2"
cp -a "$snapshot" "$truncated"
head -n 1 "$snapshot/SHA256SUMS" > "$truncated/SHA256SUMS"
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

# The GitHub path is exercised with real Git objects from an isolated local fixture.
# A wrapper redirects only the expected URL to that fixture; no test contacts GitHub.
REAL_GIT="$(command -v git)"
FIXTURE_REPO="$TEST_DIR/git-fixture"
GIT_CALLS="$TEST_DIR/git-calls"
make_source "$FIXTURE_REPO"
cat > "$FIXTURE_REPO/scripts/install.sh" <<'EOF'
#!/usr/bin/env bash
set -Eeuo pipefail
printf 'pinned\n' > "$TEMPMAIL_DIR/version-marker"
EOF
"$REAL_GIT" init --quiet --template= --object-format=sha1 -b main "$FIXTURE_REPO"
"$REAL_GIT" -C "$FIXTURE_REPO" add .
"$REAL_GIT" -C "$FIXTURE_REPO" -c user.name=Fixture -c user.email=fixture@example.test commit --quiet -m pinned
PINNED_REF="$("$REAL_GIT" -C "$FIXTURE_REPO" rev-parse HEAD)"
sed -i 's/pinned/other/' "$FIXTURE_REPO/scripts/install.sh"
"$REAL_GIT" -C "$FIXTURE_REPO" -c user.name=Fixture -c user.email=fixture@example.test commit --quiet -am other
OTHER_REF="$("$REAL_GIT" -C "$FIXTURE_REPO" rev-parse HEAD)"
export REAL_GIT FIXTURE_REPO GIT_CALLS PINNED_REF OTHER_REF
cat > "$FIXTURE_BIN/git" <<'EOF'
#!/usr/bin/env bash
set -Eeuo pipefail
printf '%s\n' "$*" >> "$GIT_CALLS"
if [[ " $* " == *' fetch '* ]]; then
  for flag in http.sslVerify=true http.followRedirects=false fetch.fsckObjects=true transfer.fsckObjects=true; do
    [[ " $* " == *" -c $flag "* ]] || exit 99
  done
fi
if [[ "${FIXTURE_BAD_REF:-}" == "${!#}" ]]; then
  printf '%s\n' "${FIXTURE_RESULT:-invalid}"
  exit 0
fi
args=("$@")
for i in "${!args[@]}"; do
  case "${args[$i]}" in
    https://github.com/J2026-dev/TempMail.git)
      args[$i]="$FIXTURE_REPO"
      ;;
    https://*) echo 'Unexpected remote URL' >&2; exit 99 ;;
  esac
done
if [[ "${FIXTURE_MISMATCH:-0}" == 1 && " ${args[*]} " == *' fetch '* ]]; then
  args[${#args[@]}-1]="$OTHER_REF"
fi
exec "$REAL_GIT" -c protocol.file.allow=always "${args[@]}"
EOF
# The pinned archive is also fetched from a fixture, not the network.
FIXTURE_ARCHIVE="$TEST_DIR/fixture.tar.gz"
"$REAL_GIT" -C "$FIXTURE_REPO" archive --format=tar.gz --prefix=fixture/ --output="$FIXTURE_ARCHIVE" "$PINNED_REF"
FIXTURE_SHA256="$(sha256sum "$FIXTURE_ARCHIVE" | cut -d ' ' -f 1)"
export FIXTURE_ARCHIVE
cat > "$FIXTURE_BIN/curl" <<'EOF'
#!/usr/bin/env bash
set -Eeuo pipefail
[[ "$1" == -q && " $* " == *" --proto =https "* && " $* " == *" --location --max-redirs 0 "* ]]
[[ " $* " == *" https://codeload.github.com/J2026-dev/TempMail/tar.gz/$PINNED_REF "* ]]
while [[ $# -gt 0 ]]; do
  if [[ "$1" == -o ]]; then cp -- "$FIXTURE_ARCHIVE" "$2"; exit 0; fi
  shift
done
exit 99
EOF
chmod +x "$FIXTURE_BIN/git" "$FIXTURE_BIN/curl"
UPDATE_SCRIPT="$REPO_DIR/scripts/update.sh"
export UPDATE_SCRIPT

run_fixture_update() {
  local root="$1"; shift
  TEMPMAIL_DIR="$root" TEMPMAIL_UPDATE_TEST_MODE=1 \
    bash "$UPDATE_SCRIPT" update "$@" </dev/null
}
assert_untouched() {
  grep -qx old "$1/version-marker"
  grep -qx ADMIN_FORCE_RESET=1 "$1/.env"
  [[ ! -e "$1/.updates" ]]
}
# No repository override, pin or digest: fetch only main and detach at its actual tip.
ROOT_MAIN="$TEST_DIR/root-main"
make_root "$ROOT_MAIN" 1
run_fixture_update "$ROOT_MAIN" > "$TEST_DIR/main.log"
grep -Fq 'J2026-dev/TempMail@main' "$TEST_DIR/main.log"
grep -Fq "J2026-dev/TempMail@$OTHER_REF" "$TEST_DIR/main.log"
grep -qx other "$ROOT_MAIN/version-marker"
grep -qx "source_ref=$OTHER_REF" "$ROOT_MAIN"/.updates/rollback-*/metadata.env
[[ "$(grep -c ' fetch ' "$GIT_CALLS")" == 1 ]]
if grep -q ' ls-remote ' "$GIT_CALLS"; then echo 'Unexpected remote lookup' >&2; exit 1; fi
grep -Fq 'https://github.com/J2026-dev/TempMail.git refs/heads/main' "$GIT_CALLS"
grep -Fq " checkout --quiet --detach --no-recurse-submodules $OTHER_REF" "$GIT_CALLS"

ROOT_PIN="$TEST_DIR/root-pin"
make_root "$ROOT_PIN" 1
run_fixture_update "$ROOT_PIN" --git-ref "$PINNED_REF"
grep -qx pinned "$ROOT_PIN/version-marker"
grep -Fq "https://github.com/J2026-dev/TempMail.git $PINNED_REF" "$GIT_CALLS"

ROOT_REJECT="$TEST_DIR/root-reject"
make_root "$ROOT_REJECT" 1
: > "$GIT_CALLS"
if TEMPMAIL_DIR="$ROOT_REJECT" TEMPMAIL_UPDATE_TEST_MODE=1 bash "$UPDATE_SCRIPT" </dev/null; then
  echo 'Implicit noninteractive update accepted' >&2; exit 1
fi
if TEMPMAIL_REPO=https://example.test/repo run_fixture_update "$ROOT_REJECT"; then
  echo 'Repository URL accepted' >&2; exit 1
fi
if TEMPMAIL_REF="$PINNED_REF" run_fixture_update "$ROOT_REJECT" ||
   TEMPMAIL_SHA256="$FIXTURE_SHA256" run_fixture_update "$ROOT_REJECT"; then
  echo 'Incomplete archive settings fell back to main' >&2; exit 1
fi
[[ ! -s "$GIT_CALLS" ]]
assert_untouched "$ROOT_REJECT"
if FIXTURE_BAD_REF='FETCH_HEAD^{commit}' run_fixture_update "$ROOT_REJECT"; then
  echo 'Malformed FETCH_HEAD accepted' >&2; exit 1
fi
assert_untouched "$ROOT_REJECT"
if FIXTURE_BAD_REF=HEAD FIXTURE_RESULT="$PINNED_REF" run_fixture_update "$ROOT_REJECT"; then
  echo 'Mismatched checkout accepted' >&2; exit 1
fi
assert_untouched "$ROOT_REJECT"
if run_fixture_update "$ROOT_REJECT" --git-ref main; then echo 'Moving branch accepted' >&2; exit 1; fi
assert_untouched "$ROOT_REJECT"
if FIXTURE_MISMATCH=1 run_fixture_update "$ROOT_REJECT" --git-ref "$PINNED_REF"; then
  echo 'Wrong fetched commit accepted' >&2; exit 1
fi
assert_untouched "$ROOT_REJECT"

# Legacy archive mode must still verify a separately supplied checksum.
run_fixture_archive() {
  local root="$1" digest="$2"
  TEMPMAIL_DIR="$root" TEMPMAIL_UPDATE_TEST_MODE=1 \
    TEMPMAIL_REPO=J2026-dev/TempMail TEMPMAIL_REF="$PINNED_REF" TEMPMAIL_SHA256="$digest" TEMPMAIL_SOURCE_DIR= \
    bash "$UPDATE_SCRIPT" update </dev/null
}
if run_fixture_archive "$ROOT_REJECT" "$(printf '%064d' 0)"; then echo 'Invalid archive digest accepted' >&2; exit 1; fi
assert_untouched "$ROOT_REJECT"
ROOT_ARCHIVE="$TEST_DIR/root-archive"
make_root "$ROOT_ARCHIVE" 1
run_fixture_archive "$ROOT_ARCHIVE" "$FIXTURE_SHA256"
grep -qx pinned "$ROOT_ARCHIVE/version-marker"

# Exercise the real prompt selection function even on hosts without a PTY tool.
# This tests the selection/confirmation logic separately from terminal detection.
choose_fixture() (
  source "$REPO_DIR/scripts/source.sh"
  REPO_SLUG=J2026-dev/TempMail
  SOURCE_DIR= GIT_REF= REPO_REF= ARCHIVE_SHA256=
  log() { printf '%s\n' "$*" >&2; }
  warn() { printf '%s\n' "$*" >&2; }
  die() { printf '%s\n' "$*" >&2; exit 1; }
  choose_update_source
  printf '%s|%s|%s|%s\n' "$GIT_REF" "$REPO_REF" "$ARCHIVE_SHA256" "$SOURCE_DIR"
)
: > "$GIT_CALLS"
selected="$(printf '\nUPDATE\n' | choose_fixture)"
[[ "$selected" == '|||' ]]
[[ -z "$(printf '\nNO\n' | choose_fixture)" ]]
if printf '\n' | choose_fixture; then echo 'Main accepted EOF without confirmation' >&2; exit 1; fi
[[ ! -s "$GIT_CALLS" ]]
selected="$(printf '1\n%s\nUPDATE\n' "$PINNED_REF" | choose_fixture)"
[[ "$selected" == "$PINNED_REF|||" ]]
selected="$(printf '2\n%s\n%s\nUPDATE\n' "$PINNED_REF" "$FIXTURE_SHA256" | choose_fixture)"
[[ "$selected" == "|$PINNED_REF|$FIXTURE_SHA256|" ]]
selected="$(printf '3\n%s\nUPDATE\n' "$FIXTURE_REPO" | choose_fixture)"
[[ "$selected" == "|||$FIXTURE_REPO" ]]
[[ -z "$(printf '0\n' | choose_fixture)" ]]
[[ -z "$(printf '1\n%s\nNO\n' "$PINNED_REF" | choose_fixture)" ]]
if printf '1\nmain\n' | choose_fixture; then echo 'Prompt accepted a branch' >&2; exit 1; fi
if printf '2\n%s\ninvalid\n' "$PINNED_REF" | choose_fixture; then echo 'Prompt accepted an invalid checksum' >&2; exit 1; fi
if printf '3\n\n' | choose_fixture; then echo 'Prompt accepted an empty source' >&2; exit 1; fi
if printf '1\n%s\n' "$PINNED_REF" | choose_fixture; then echo 'Prompt accepted EOF without confirmation' >&2; exit 1; fi
# Exercise the actual terminal entrypoint used by the menu and bare update.
# util-linux script is available on Linux CI; Windows Git Bash may not ship it.
if command -v script >/dev/null 2>&1; then
  run_fixture_interactive() {
    local root="$1"
    TEMPMAIL_DIR="$root" TEMPMAIL_UPDATE_TEST_MODE=1 \
      TEMPMAIL_REPO=J2026-dev/TempMail TEMPMAIL_REF= TEMPMAIL_SHA256= TEMPMAIL_SOURCE_DIR= \
      script --quiet --return --command 'bash "$UPDATE_SCRIPT" update' /dev/null
  }
  printf '0\n' | run_fixture_interactive "$ROOT_REJECT"
  assert_untouched "$ROOT_REJECT"
  printf '\nNO\n' | run_fixture_interactive "$ROOT_REJECT"
  assert_untouched "$ROOT_REJECT"
  printf '1\n%s\nNO\n' "$PINNED_REF" | run_fixture_interactive "$ROOT_REJECT"
  assert_untouched "$ROOT_REJECT"
  if printf '1\nmain\nUPDATE\n' | run_fixture_interactive "$ROOT_REJECT"; then
    echo 'Interactive branch accepted' >&2; exit 1
  fi
  assert_untouched "$ROOT_REJECT"
  [[ ! -s "$GIT_CALLS" ]]
  ROOT_INTERACTIVE_MAIN="$TEST_DIR/root-interactive-main"
  make_root "$ROOT_INTERACTIVE_MAIN" 1
  printf '\nUPDATE\n' | run_fixture_interactive "$ROOT_INTERACTIVE_MAIN"
  grep -qx other "$ROOT_INTERACTIVE_MAIN/version-marker"
  [[ "$(grep -c ' fetch ' "$GIT_CALLS")" == 1 ]]
  ROOT_INTERACTIVE="$TEST_DIR/root-interactive"
  make_root "$ROOT_INTERACTIVE" 1
  printf '1\n%s\nUPDATE\n' "$PINNED_REF" | run_fixture_interactive "$ROOT_INTERACTIVE"
  grep -qx pinned "$ROOT_INTERACTIVE/version-marker"
else
  printf 'Interactive PTY checks skipped: util-linux script unavailable\n'
fi

printf 'update worker, verified Git/archives, snapshot and rollback tests passed\n'