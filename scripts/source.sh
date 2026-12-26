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
