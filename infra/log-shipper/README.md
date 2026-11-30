# log-shipper

Fly Log Shipper (Vector) that subscribes to a Fly org's NATS log stream and
forwards every log event to Utir's `POST /internal/logs/ingest` through the
HTTP sink in `utir.toml`. The API drops apps it does not know and lines that
start with `[ssc-proxy] `.

One app per environment. No public ports.

| Environment | Fly org        | Shipper app                | UTIR_INGEST_URL                                      |
|-------------|----------------|----------------------------|------------------------------------------------------|
| Staging     | `utir-staging` | `utir-log-shipper-staging` | `https://staging-api.utir.dev/internal/logs/ingest`  |
| Production  | `personal`     | `utir-log-shipper`         | `https://api.utir.dev/internal/logs/ingest`          |

Secrets (never typed on the command line, never printed):

- `ORG`: the Fly org slug above.
- `ACCESS_TOKEN`: a read-only Fly token for that org (`fly tokens create readonly <org>`).
- `UTIR_INGEST_URL`: the URL above.
- `LOG_INGEST_TOKEN`: the same random value as `LOG_INGEST_TOKEN` on that environment's Railway API service.

## First-time setup (staging shown; swap the values for production)

Run from the repo root.

1. Pin the image. Get the digest and put
   `ghcr.io/superfly/fly-log-shipper@sha256:<digest>` in `fly.toml` `[build] image`:

   ```
   crane digest ghcr.io/superfly/fly-log-shipper:latest
   ```

2. Generate the ingest token once. It goes to your clipboard (not the screen) so
   you can paste it into Railway (API service, staging environment, variable
   `LOG_INGEST_TOKEN`), and into Fly from the same shell:

   ```
   LOG_INGEST_TOKEN="$(openssl rand -hex 32)" && printf %s "$LOG_INGEST_TOKEN" | pbcopy
   ```

3. Create the app and set its secrets (same shell as step 2):

   ```
   fly apps create utir-log-shipper-staging --org utir-staging
   printf 'ORG=utir-staging\nUTIR_INGEST_URL=https://staging-api.utir.dev/internal/logs/ingest\nLOG_INGEST_TOKEN=%s\nACCESS_TOKEN=%s\n' "$LOG_INGEST_TOKEN" "$(fly tokens create readonly utir-staging)" | fly secrets import --app utir-log-shipper-staging --stage
   unset LOG_INGEST_TOKEN
   ```

4. Deploy. Run it from `infra/log-shipper/`: fly resolves `[[files]] local_path` from the
   current directory, not from the config file's directory.

   ```
   cd infra/log-shipper && fly deploy --config fly.toml --app utir-log-shipper-staging
   ```

5. Verify: `fly logs --app utir-log-shipper-staging` should show Vector starting
   the `utir_http` sink without errors. Then open a staging app and check
   Logs → Runtime in the dashboard.

## Stop / restart

```
fly scale count 0 --app utir-log-shipper-staging
fly scale count 1 --app utir-log-shipper-staging
```

## Rotate the ingest token

Generate a new value (step 2), set it on Railway first, then
`printf 'LOG_INGEST_TOKEN=%s\n' "$LOG_INGEST_TOKEN" | fly secrets import --app <shipper>`.
Lines sent between the two updates get 401 and are dropped.
