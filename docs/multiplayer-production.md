# Multiplayer Mystery Draft operations

## Deployment order

1. Back up the production database and restore that backup into staging.
2. Deploy migration `20260712090000_multiplayer_production_hardening`. It backfills hashes but keeps legacy raw values so old instances remain compatible.
3. Deploy the backend. New and rejoined sessions write only `participant_token_hash`; legacy authentication lazily clears the corresponding raw value.
4. After every old backend instance is gone, preview with `npm run multiplayer:tokens:backfill -- --dry-run --clear-legacy` and then run `npm run multiplayer:tokens:backfill -- --clear-legacy`.
5. Deploy the frontend after the backend is healthy.
6. Confirm conditional polls return `204` and complete a staging draft.

The migration hashes every existing raw participant token with PostgreSQL `sha256` and retains the raw value for rolling-deploy compatibility. The nullable `session_token` column remains temporarily so rows written by an older server can authenticate once and be lazily migrated. Remove that legacy column in a later release after the explicit clear command, all old instances are gone, and retained sessions have been verified.

## Cleanup

Preview cleanup without changing data:

```sh
npm run multiplayer:cleanup -- --dry-run
```

Apply cleanup:

```sh
npm run multiplayer:cleanup
```

Defaults are 24 hours before a waiting lobby is abandoned, 7 days before abandoned data is deleted, and 60 days before completed games are deleted. Configure them with `MULTIPLAYER_WAITING_INACTIVE_HOURS`, `MULTIPLAYER_ABANDONED_DELETE_DAYS`, and `MULTIPLAYER_COMPLETED_RETENTION_DAYS`.

The command never deletes an active game. It can later run from Render Cron, GitHub Actions, or another scheduler; no scheduler dependency is required by the application.

## Runtime controls

- `MULTIPLAYER_OBSERVABILITY=true` emits safe structured events and aggregate metrics.
- `MULTIPLAYER_DIAGNOSTICS=true` enables extra development diagnostics.
- `MULTIPLAYER_FAST_FORWARD_ENABLED=false` disables sole-incomplete-player fast-forward.
- `MULTIPLAYER_FAST_FORWARD_REVEAL_MS=1500` controls the automatic reveal interval.

Rate limits use a replaceable in-memory store and therefore apply per backend instance. A multi-instance deployment should replace the store with Redis or another shared implementation.
