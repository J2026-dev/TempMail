#!/usr/bin/env bash
# GitHub-hosted Linux CI only. Both images must already be local.
set +x
set -euo pipefail
[[ ${GITHUB_ACTIONS:-} == true && ${CI:-} == true && ${RUNNER_ENVIRONMENT:-} == github-hosted ]] || {
  echo 'Container smoke test requires GitHub-hosted Actions CI.' >&2
  exit 1
}

# Never forward runner credentials, Docker contexts/proxies, logs or response bodies.
exec 3>&2 >/dev/null 2>&1
d() { env -i PATH=/usr/local/bin:/usr/bin:/bin HOME=/nonexistent timeout -k 5s 30s docker --host unix:///var/run/docker.sock "$@"; }
stage=setup
label="tempmail.ci=$(cat /proc/sys/kernel/random/uuid)"
cleanup() {
  local rc=$? ids nets
  trap '' INT TERM HUP
  ids=$(d container ls -aq --no-trunc --filter "label=$label") || rc=1
  for id in $ids; do d rm -fv "$id" || rc=1; done
  nets=$(d network ls -q --no-trunc --filter "label=$label") || rc=1
  for id in $nets; do d network rm "$id" || rc=1; done
  if (( rc )); then echo "Container smoke test failed: $stage" >&3
  else echo 'Container smoke test passed (005 -> 007).' >&3; fi
  exit "$rc"
}
trap cleanup EXIT
trap 'exit 1' INT TERM HUP
cd "$(dirname "${BASH_SOURCE[0]}")/.."
pg_image=$(awk '$1=="image:" && $2 ~ /^postgres:15-alpine@sha256:/ {print $2}' docker-compose.yml)
[[ $pg_image =~ ^postgres:15-alpine@sha256:[0-9a-f]{64}$ ]]
net=$(d network create --internal --label "$label" "tempmail-ci-${label#*=}")
opts=(--pull=never --network "$net" --label "$label" --log-driver none)

wait_for() {
  local end=$((SECONDS + 60))
  until "$@"; do
    (( SECONDS < end )) || return 1
    sleep 1
  done
}

stage=postgres
db=$(d run -d "${opts[@]}" --network-alias db --tmpfs /var/lib/postgresql/data \
  -e POSTGRES_USER=postgres -e POSTGRES_DB=postgres -e POSTGRES_PASSWORD=ci-only-postgres "$pg_image")
# Wait for TCP, not the temporary socket-only init server.
wait_for d exec "$db" pg_isready -h 127.0.0.1 -U postgres -d postgres
d exec -i -e TEMPMAIL_DB_PASSWORD=ci-only-app "$db" sh -s < docker/postgres-init/10-tempmail.sh
sql() { d exec -i "$db" psql -XqAt -v ON_ERROR_STOP=1 -U tempmail -d tempmail "$@"; }

stage=fixture-005
# Match db.js checksums so startup skips 001-005 and applies subsequent migrations.
for file in db/00[1-5]_*.sql; do
  version=${file##*/}
  hash=$(sed 's/\r$//' "$file" | sha256sum)
  sql < "$file"
  sql -v version="${version%.sql}" -v hash="${hash%% *}" <<'SQL'
ALTER TABLE schema_migrations ADD COLUMN IF NOT EXISTS checksum text;
INSERT INTO schema_migrations(version,checksum) VALUES (:'version', :'hash')
ON CONFLICT (version) DO UPDATE SET checksum=EXCLUDED.checksum;
SQL
done
sql <<'SQL'
WITH domain AS (INSERT INTO domains(name) VALUES ('ci.invalid') RETURNING id),
box AS (INSERT INTO mailboxes(address,local_part,domain_id,password_hash)
        SELECT 'test@ci.invalid','test',id,'unused' FROM domain RETURNING id)
INSERT INTO outbound_usage(mailbox_id,day,sent_count)
SELECT id,CURRENT_DATE+offset_days,7 FROM box CROSS JOIN generate_series(0,1) AS offset_days;
SQL
[[ $(sql -c "SELECT count(*)=5 AND bool_or(version='005_telegram_provenance')
  AND to_regclass('public.outbound_site_usage') IS NULL FROM schema_migrations") == t ]]

stage=app-start
# No user, command or entrypoint override, and no mounts over image files.
app=$(d run -d "${opts[@]}" --read-only --cap-drop ALL --security-opt no-new-privileges \
  --tmpfs /tmp:size=128m,mode=1777 \
  --tmpfs /app/backups:size=32m,uid=10001,gid=10001,mode=0700 \
  --tmpfs /app/uploads:size=32m,uid=10001,gid=10001,mode=0700 \
  -e DATABASE_URL=postgres://tempmail:ci-only-app@db:5432/tempmail \
  -e MASTER_KEY="$(openssl rand -base64 32)" -e PUBLIC_URL=https://ci.invalid \
  -e DEFAULT_DOMAIN=ci.invalid -e ADMIN_EMAIL=admin@ci.invalid -e ADMIN_PASSWORD=ci-only-admin tempmail-app:ci)
stage=health
wait_for d exec "$app" node --input-type=module -e '
  const r = await fetch("http://127.0.0.1:3000/health", {redirect:"error", signal:AbortSignal.timeout(3000)});
  const body = await r.json();
  if (r.status !== 200 || body.ok !== true || body.status !== "healthy") process.exit(1);'

stage=docker-health
app_healthy() { [[ $(d inspect -f '{{.State.Health.Status}}' "$app") == healthy ]]; }
wait_for app_healthy

stage=migration-006
[[ $(sql -c "SELECT EXISTS (SELECT FROM schema_migrations WHERE version='006_outbound_controls'
    AND checksum ~ '^[0-9a-f]{64}$')
  AND EXISTS (SELECT FROM outbound_site_usage WHERE day=CURRENT_DATE AND sent_count=7)
  AND EXISTS (SELECT FROM settings WHERE key='outbound_site_daily_limit' AND value='0'::jsonb)
  AND EXISTS (SELECT FROM settings WHERE key='outbound_queue_paused' AND value='false'::jsonb)") == t ]]

stage=migration-007
[[ $(sql -c "SELECT EXISTS (SELECT FROM schema_migrations WHERE version='007_guest_mailbox_policy'
    AND checksum ~ '^[0-9a-f]{64}$')
  AND (SELECT count(*) FROM settings WHERE key IN ('anonymous_permanent_mailbox_enabled','anonymous_mailbox_can_send')
    AND value='true'::jsonb)=2") == t ]]

stage=nonroot-static
d exec "$app" node --input-type=module -e '
  import { accessSync, constants, readFileSync, statSync } from "node:fs";
  import assert from "node:assert/strict";
  assert.equal(process.getuid(), 10001);
  for (const file of ["/app/server/src/index.js", "/app/db/007_guest_mailbox_policy.sql", "/app/web/dist/index.html"]) {
    accessSync(file, constants.R_OK);
    const stat = statSync(file);
    assert.equal(stat.uid, 0);
    assert.equal(stat.mode & 0o022, 0);
  }
  assert.match(readFileSync("/proc/1/status", "utf8"), /^Uid:\s+[1-9]\d*\s+[1-9]\d*/m);
  const meta = await fetch("http://127.0.0.1:3000/api/meta", {redirect:"error", signal:AbortSignal.timeout(3000)});
  assert.equal(meta.status, 200);
  assert.equal(meta.headers.get("cache-control"), "no-store");
  const data = (await meta.json()).data;
  assert.equal(data.anonymousEnabled, true);
  assert.equal(data.anonymousPermanentEnabled, true);
  assert.equal(data.tempMailboxTtlHours, 24);
  const r = await fetch("http://127.0.0.1:3000/", {redirect:"error", signal:AbortSignal.timeout(3000)});
  assert.equal(r.status, 200);
  assert.match(r.headers.get("content-type"), /^text\/html/);
  const html = await r.text();
  assert.match(html, /<div id="app">/);
  const asset = html.match(/<script[^>]+src="(\/assets\/[^" ]+\.js)"/)?.[1];
  assert.ok(asset);
  const js = await fetch("http://127.0.0.1:3000" + asset, {redirect:"error", signal:AbortSignal.timeout(3000)});
  assert.equal(js.status, 200);
  assert.ok((await js.arrayBuffer()).byteLength > 0);'
stage=cleanup
