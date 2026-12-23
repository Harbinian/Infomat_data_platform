#!/usr/bin/env bash
set -euo pipefail
set +x

check_user() {
  local user=$1 database=$2
  mysql --defaults-file=<(printf '[client]\n%s=%s\n' password "$(<"/run/dev-auth/$user")") \
    --protocol=socket --socket=/run/mysqld/mysqld.sock --user="$user" \
    --database="$database" --execute='SELECT 1' >/dev/null
}

if [[ $1 == health ]]; then
  # The initialization server also accepts socket connections. Wait for the final daemon.
  [[ $(</proc/1/comm) == mysqld ]]
  check_user migrator catalog_history_dev
  check_user reader catalog_dev
  exit 0
fi

[[ $1 == start ]]
shift
admin=/run/dev-private/root
writer=/run/dev-auth/migrator
reader=/run/dev-auth/reader

if [[ ! -d /var/lib/mysql/mysql ]]; then
  # Never replace credentials when only one of the persistent volumes was reset.
  for path in "$admin" "$writer" "$reader"; do
    if [[ -e $path ]]; then
      echo 'Existing credentials without a database. Check the project volumes.' >&2
      exit 1
    fi
  done
  (
    umask 077
    set -C
    for path in "$admin" "$writer" "$reader"; do
      openssl rand -hex 32 | tr -d '\n' >"$path"
    done
    chown mysql:mysql /run/dev-private "$admin"
    chmod 0700 /run/dev-private
    chmod 0400 "$admin"
    # The unprivileged node user in the runner has group ID 1000.
    chown mysql:1000 /run/dev-auth "$writer" "$reader"
    chmod 0750 /run/dev-auth
    chmod 0440 "$writer" "$reader"
  )
fi

for path in "$admin" "$writer" "$reader"; do
  if [[ ! -f $path || -L $path || ! $(<"$path") =~ ^[a-f0-9]{64}$ ]]; then
    echo 'A credential is missing or invalid. Check the project volumes.' >&2
    exit 1
  fi
done
exec /usr/local/bin/docker-entrypoint.sh "$@"
