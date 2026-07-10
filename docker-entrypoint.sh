#!/bin/sh
set -e

if [ "${RUN_DB_MIGRATIONS:-false}" = "true" ]; then
  echo "Applying Prisma migrations..."

  retries="${DB_MIGRATION_MAX_RETRIES:-12}"
  delay_seconds="${DB_MIGRATION_RETRY_SECONDS:-5}"
  attempt=1

  until npm run db:migrate; do
    if [ "$attempt" -ge "$retries" ]; then
      echo "Prisma migrations failed after ${attempt} attempts."
      exit 1
    fi

    attempt=$((attempt + 1))
    echo "Migration attempt failed. Retrying in ${delay_seconds}s (${attempt}/${retries})..."
    sleep "$delay_seconds"
  done
fi

exec "$@"
