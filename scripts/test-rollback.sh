#!/usr/bin/env bash
set -Eeuo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TEST_DIR="$(mktemp -d)"
trap 'rm -rf -- "$TEST_DIR"' EXIT
mkdir -p "$TEST_DIR/bin"
export MOCK_REAL_CP="$(command -v cp)"
cat > "$TEST_DIR/bin/docker" <<'MOCK'
#!/usr/bin/env bash
set -Eeuo pipefail
printf '%s\n' "$*" >> "$MOCK_STATE/commands"
if [[ "$1" == inspect ]]; then
  if [[ "$3" == '{{.Image}}' ]]; then printf 'sha256:current\n'
  elif [[ "$3" == '{{.State.Running}}' ]]; then [[ -f "$MOCK_STATE/running" ]] && printf 'true\n' || printf 'false\n'
  elif [[ "$MOCK_CASE" == legacy-proxy && "$4" == tempmail-caddy ]]; then printf 'running\n'
  elif [[ -f "$MOCK_STATE/running" ]]; then
    if [[ "$MOCK_CASE" == unhealthy && "$(cat "$MOCK_STATE/version")" == target ]]; then printf 'unhealthy\n'; else printf 'healthy\n'; fi
  else printf 'exited\n'; fi
elif [[ "$1" == tag || "$1" == image ]]; then
  exit 0
elif [[ "$1" == cp ]]; then
  "$MOCK_REAL_CP" "$2" "$MOCK_STATE/restore.list"
elif [[ "$1" == compose ]]; then
  if [[ " $* " == *' config --quiet '* ]]; then [[ "$MOCK_CASE" != invalid-config ]] || exit 36
  elif [[ " $* " == *' config --format yaml tempmail-app '* ]]; then
    printf '%s\n' 'name: tempmail' 'services:' '  rspamd:' '    image: rspamd/rspamd:latest' \
      '  tempmail-app:' '    image: tempmail-app:1.0.0' '  tempmail-db:' '    image: postgres:15-alpine'
  elif [[ " $* " == *' build tempmail-app '* ]]; then [[ "$MOCK_CASE" != build-fail ]] || exit 31
  elif [[ " $* " == *' stop '* ]]; then rm -f "$MOCK_STATE/running"
  elif [[ " $* " == *' up '* && " $* " != *' up -d tempmail-db '* ]]; then
    if [[ " $* " == *target-image.yml* ]]; then
      [[ "$MOCK_CASE" != start-fail ]] || exit 32
      printf 'target\n' > "$MOCK_STATE/version"
    else printf 'current\n' > "$MOCK_STATE/version"; fi
    touch "$MOCK_STATE/running"
  fi
elif [[ "$1" == exec ]]; then
  if [[ " $* " == *' caddy validate '* ]]; then
    exit 0
  elif [[ " $* " == *' pg_dump '* ]]; then
    [[ "$MOCK_CASE" != backup-fail ]] || exit 33
    printf 'current-database\n'
  elif [[ " $* " == *' pg_restore --list '* ]]; then
    cat >/dev/null
    [[ "$MOCK_CASE" != invalid-dump ]] || exit 34
    printf '%s\n' '1; 3079 1 EXTENSION - pgcrypto' '2; 0 0 COMMENT - EXTENSION pgcrypto' \
      '3; 2615 2200 SCHEMA - public postgres' '4; 1259 9 TABLE public messages tempmail'
  elif [[ " $* " == *' pg_restore '* ]]; then
    cat >/dev/null
    grep -q '^;1;' "$MOCK_STATE/restore.list"
    grep -q '^;3;' "$MOCK_STATE/restore.list"
    printf 'CREATE TABLE public.messages (id integer);\n'
  elif [[ " $* " == *' psql '* ]]; then
    count=0; [[ ! -f "$MOCK_STATE/sql-count" ]] || count="$(cat "$MOCK_STATE/sql-count")"
    count=$((count+1)); printf '%s\n' "$count" > "$MOCK_STATE/sql-count"
    cat > "$MOCK_STATE/sql-$count"
    grep -q '^BEGIN;' "$MOCK_STATE/sql-$count"
    grep -q '^SET ROLE tempmail;' "$MOCK_STATE/sql-$count"
    grep -q 'pg_try_advisory_xact_lock(1731843695, 741291037)' "$MOCK_STATE/sql-$count"
    grep -q 'Pending application restore requires explicit recovery' "$MOCK_STATE/sql-$count"
    grep -q 'DELETE FROM public.sessions' "$MOCK_STATE/sql-$count"
    grep -q 'UPDATE public.api_keys SET revoked_at' "$MOCK_STATE/sql-$count"
    grep -q '^COMMIT;' "$MOCK_STATE/sql-$count"
    if [[ "$MOCK_CASE" == maintenance-denied && "$count" == 1 ]]; then printf '%s\n' 'TEMPMAIL_RESTORE_MAINTENANCE_DENIED: fixture' >&2; exit 35; fi
    [[ "$MOCK_CASE" != sql-fail || "$count" != 1 ]] || exit 35
  fi
else
  printf 'Unhandled mock command: %s\n' "$*" >&2
  exit 99
fi
MOCK
printf '#!/usr/bin/env bash\nexit 0\n' > "$TEST_DIR/bin/sleep"
chmod +x "$TEST_DIR/bin/"*

run_case() {
  export MOCK_CASE="$1" MOCK_STATE="$TEST_DIR/$1-state"
  local root="$TEST_DIR/$1" snapshot="$TEST_DIR/$1/.updates/rollback-test"
  mkdir -p "$MOCK_STATE" "$root/scripts" "$root/backups" "$root/uploads" "$snapshot"
  printf 'DB_PASSWORD=test\n' > "$root/.env"
  printf 'services: {}\n' > "$root/docker-compose.yml"
  printf 'old\n' > "$root/version-marker"
  printf 'keep\n' > "$root/backups/keep"
  tar -C "$root" --exclude='./.updates' -czf "$snapshot/source.tar.gz" .
  printf 'target-database\n' > "$snapshot/database.dump"
  printf 'state=ready\n' > "$snapshot/metadata.env"
  if [[ "$1" != legacy && "$1" != build-fail ]]; then printf 'tempmail-rollback:rollback-test\n' > "$snapshot/app-image"; fi
  (cd "$snapshot"; sha256sum source.tar.gz database.dump metadata.env > SHA256SUMS; [[ ! -f app-image ]] || sha256sum app-image >> SHA256SUMS)
  printf 'new\n' > "$root/version-marker"
  touch "$MOCK_STATE/running"
  printf 'current\n' > "$MOCK_STATE/version"
  local status=0
  PATH="$TEST_DIR/bin:$PATH" TEMPMAIL_DIR="$root" TEMPMAIL_SOURCE_DIR="$root" TEMPMAIL_UPDATE_TEST_MODE=0 \
    bash "$REPO_DIR/scripts/update.sh" rollback latest --yes > "$MOCK_STATE/output" 2>&1 || status=$?
  if [[ "$1" == success || "$1" == legacy || "$1" == legacy-proxy ]]; then
    [[ "$status" == 0 ]] || { cat "$MOCK_STATE/output"; return 1; }
    grep -qx old "$root/version-marker"
    grep -qx target "$MOCK_STATE/version"
  else
    [[ "$status" != 0 ]]
    grep -qx new "$root/version-marker"
    grep -qx current "$MOCK_STATE/version"
  fi
  if [[ "$1" == maintenance-denied ]]; then
    [[ ! -f "$MOCK_STATE/running" && "$(cat "$MOCK_STATE/sql-count")" == 1 ]]
    grep -q '数据库维护拒绝回滚' "$MOCK_STATE/output"
  else [[ -f "$MOCK_STATE/running" ]]; fi
  grep -qx keep "$root/backups/keep"
  if [[ "$1" == invalid-dump || "$1" == build-fail || "$1" == invalid-config ]]; then
    ! grep -q ' stop ' "$MOCK_STATE/commands"
  elif [[ "$1" != success && "$1" != legacy && "$1" != legacy-proxy && "$1" != maintenance-denied ]]; then
    grep -q 'recovery-image.yml.*up -d --no-build --pull never' "$MOCK_STATE/commands"
    grep -q '回滚失败，已恢复操作前服务' "$MOCK_STATE/output"
  fi
  if [[ "$1" == success ]]; then ! grep -q ' build ' "$MOCK_STATE/commands"; fi
  if [[ "$1" == success || "$1" == legacy || "$1" == legacy-proxy ]]; then
    grep -q '^tag tempmail-rollback:.* tempmail-app:1.0.0$' "$MOCK_STATE/commands"
  fi
  if [[ "$1" == sql-fail || "$1" == start-fail || "$1" == unhealthy ]]; then
    [[ "$(cat "$MOCK_STATE/sql-count")" == 2 ]]
  fi
  printf 'PASS rollback %s\n' "$1"
}

run_automatic_case() {
  export MOCK_CASE=automatic MOCK_STATE="$TEST_DIR/automatic-state"
  local root="$TEST_DIR/automatic-root" source="$TEST_DIR/automatic-source" status=0 snapshot
  mkdir -p "$MOCK_STATE" "$root/scripts" "$source/scripts"
  printf 'DB_PASSWORD=test\n' > "$root/.env"
  printf 'services: {}\n' > "$root/docker-compose.yml"
  printf 'old\n' > "$root/version-marker"
  printf 'services: {}\n' > "$source/docker-compose.yml"
  cat > "$source/scripts/install.sh" <<'INSTALL'
#!/usr/bin/env bash
printf 'new\n' > "$TEMPMAIL_DIR/version-marker"
docker compose stop tempmail-app tempmail-caddy
exit 42
INSTALL
  touch "$MOCK_STATE/running"
  printf 'current\n' > "$MOCK_STATE/version"
  PATH="$TEST_DIR/bin:$PATH" TEMPMAIL_DIR="$root" TEMPMAIL_SOURCE_DIR="$source" TEMPMAIL_UPDATE_TEST_MODE=0 \
    bash "$REPO_DIR/scripts/update.sh" > "$MOCK_STATE/output" 2>&1 || status=$?
  [[ "$status" != 0 ]]
  grep -qx old "$root/version-marker"
  [[ -f "$MOCK_STATE/running" ]]
  grep -qx target "$MOCK_STATE/version"
  snapshot="$(find "$root/.updates" -mindepth 1 -maxdepth 1 -type d -name 'rollback-*' | head -n 1)"
  [[ -s "$snapshot/app-image" ]]
  grep -qx 'state=failed_rolled_back' "$snapshot/metadata.env"
  (cd "$snapshot"; sha256sum -c SHA256SUMS >/dev/null)
  grep -q 'tag sha256:current tempmail-rollback:rollback-' "$MOCK_STATE/commands"
  grep -q 'target-image.yml.*up -d --no-build --pull never' "$MOCK_STATE/commands"
  ! grep -q ' build ' "$MOCK_STATE/commands"
  grep -q '更新失败，已自动回滚' "$MOCK_STATE/output"
  printf 'PASS automatic update failure restores saved image and service\n'
}

if [[ $# == 0 ]]; then set -- success legacy legacy-proxy invalid-config invalid-dump build-fail backup-fail sql-fail start-fail unhealthy maintenance-denied automatic; fi
for scenario in "$@"; do
  if [[ "$scenario" == automatic ]]; then run_automatic_case; else run_case "$scenario"; fi
done
printf 'Rollback failure compensation tests passed (mock Docker; no live services touched).\n'
