#!/usr/bin/env bash
# The MySQL image may execute or source this file, depending on the host file mode.
(
  set -euo pipefail
  set +x
  # Use stdin for account DDL. Keep SQL diagnostics containing generated values out of logs.
  # Escape underscores in database-level GRANT patterns so they match literal names.
  if ! mysql --defaults-file=<(printf '[client]\n%s=%s\n' password "$(</run/dev-private/root)") \
    --protocol=socket --socket=/run/mysqld/mysqld.sock --user=root 2>/dev/null <<SQL
CREATE DATABASE catalog_dev CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci;
CREATE DATABASE catalog_history_dev CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci;
CREATE USER 'migrator'@'localhost' IDENTIFIED BY '$(</run/dev-auth/migrator)';
CREATE USER 'reader'@'localhost' IDENTIFIED BY '$(</run/dev-auth/reader)';
GRANT SELECT, CREATE, DROP, ALTER, INDEX, REFERENCES, INSERT, UPDATE, DELETE
  ON \`catalog\_dev\`.* TO 'migrator'@'localhost';
GRANT SELECT, CREATE, INSERT, UPDATE
  ON \`catalog\_history\_dev\`.* TO 'migrator'@'localhost';
GRANT SELECT ON \`catalog\_dev\`.* TO 'reader'@'localhost';
SQL
  then
    echo 'Could not initialize the local schemas and users.' >&2
    exit 1
  fi
)
