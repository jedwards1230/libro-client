# libro-client

@CONTRIBUTING.md

Audiobook downloader and service for Libro.fm. Downloads audiobooks from the Libro.fm API, tracks local state, and supports both interactive CLI usage and automated service mode.

## Running locally

```bash
# Run CLI
bun run cli.ts <command>

# Run as background service (checks every 15 min; LIBROFM_POLL_MINUTES)
bun run service.ts
```

## Architecture

```
cli.ts              — CLI entry point (yargs commands: list, get, check, history)
service.ts          — Long-running service (checks for new books every LIBROFM_POLL_MINUTES, default 15; serves /metrics)
src/
  LibroFmClient.ts  — Main client: login, getLibrary, downloadBook, getNewBooks, getHistory
  APIHandler.ts     — HTTP layer: login, library, download-manifest endpoints
  lib/
    Config.ts       — Credentials config (env vars + JSON file in data/config/)
    Directories.ts  — Path constants (data/, downloads/, logs/, cache/, config/)
    Backoff.ts      — Exponential backoff for login attempts (1 min doubling to 30 min)
    DownloadClient.ts — File download + zip extraction: parts are streamed to disk (never
                      whole in memory) in <download dir>/.libro-partial, unzipped there
                      with yauzl one entry at a time, and moved into place with renames
    InputHandler.ts — Interactive prompts (@inquirer/* for credentials, selection)
    LogFormat.ts    — One-JSON-line log formatting (pure; used by Logger.ts and the service)
    Logger.ts       — Winston logger + @LogMethod decorator (redacts credentials)
    Metrics.ts      — Hand-rolled Prometheus registry + /metrics server (no dependencies)
    Security.ts     — Secret redaction, libro.fm host check, path guards, 0600 file writes
    History.ts      — Per-title listening history from library user_metadata (text/JSON/CSV)
    State.ts        — Local book state (data/config/state.json)
    Concurrency.ts  — mapWithLimit: Promise.all with a cap on calls running at once
  types.d.ts        — Global TypeScript types (Audiobook, AudiobookMap, etc.)
```

### Data Flow

1. `Config` loads credentials from env (`LIBROFM_USERNAME`, `LIBROFM_PASSWORD`) or `data/config/config.json`
2. `LibroFmClient.init()` logs in via `APIHandler` if no authToken, saves token to config.
   A failed library fetch clears the token; in the service (`autoRelogin`), `getLibrary()` calls
   `ensureLoggedIn()` to log in again from the configured credentials (never prompts; see
   "Re-login"). Missing or rejected credentials throw `CredentialsError` (see
   `APIHandler.isRejectedLogin`): the service exits with status 78 and the CLI prints the
   message. Network errors, 429/5xx and the ELB gate's empty 401 are thrown as is and retried
   at a later check, after the login backoff
3. CLI commands call `client.getLibrary()` -> `APIHandler.fetchLibrary()` -> paginated API
4. `client.downloadBook()` -> `APIHandler.fetchDownloadMetadata()` -> `DownloadClient.downloadFiles()`
5. `State` tracks downloaded books in `data/config/state.json` (mode `0600`) as a map of ISBN → `StateData`

### External Dependencies

- **Libro.fm API**: `https://libro.fm` — OAuth2 password grant, REST endpoints.
  Proprietary — see "Libro.fm API gotchas" below.
- **Bun**: Runtime and bundler (no Node.js required)
- **TypeScript**: Strict mode, `noEmit: true`, path alias `@/*` -> `src/*`

## Libro.fm API gotchas

Libro.fm publishes no API and ships no open-source client; endpoints, headers,
and versions are reverse-engineered from the Android app (`fm.libro.librofm`).
The most current reference is the weekly APK probe in
[Bookclerk/bookclerk](https://github.com/Bookclerk/bookclerk) (`scripts/librofm-apk-probe`):
it decompiles the latest Play Store build, and its "Libro.fm API drift" issues
list the app's `/api/vN/` prefix, `versionName`, OkHttp user-agent and every
request/response field. [burntcookie90/librofm-downloader](https://github.com/burntcookie90/librofm-downloader)
is a second, hand-maintained reference (`LIBRO_FM_HEADERS` in its Dockerfile).

- **Current target: API v12, app 7.39.1, `okhttp/4.12.0`** (Oct 2026). Values live in
  `src/APIHandler.ts` (`libraryEndpoint`, `downloadEndpoint`, `userAgent`, `appVer`).
  The server also answers on `v7`–`v13`; only follow the version the app actually calls.
- **`X-LibroFm-AppVer` is required.** Since late 2025, the ELB in front of `/oauth/token`
  (and other endpoints) returns blanket `HTTP 401, content-length: 0, server: awselb/2.0`
  for requests missing this header — **regardless of credential validity**. With the
  header, bad credentials get a JSON 401 from `nginx` instead. An empty `awselb` 401 is
  the signature of the gate; it is not a stale password.
- **`User-Agent` must match a real Android app version** (`okhttp/X.Y.Z`). The app also
  sends `X-LibroFm-Device` and `X-LibroFm-OsVer`; we mirror them.
- **`download-manifest`** takes `isbn` and `client_version` (= app version). The app adds
  `format=m4b` for a single packaged file; omitting it returns the multi-part ZIP
  manifest `DownloadClient` expects.
- **v12 shape changes**: manifest tracks report `length_msec` (was `length_sec`);
  `audiobook_info.pdf_extras` is a list; `trackCount` and `audio_language_display`
  replace `track_count` and `audio_language`; `user_metadata` bookmarks and tags are
  objects; the library response adds `ebooks` and `pending_preorders`.
- **ISBNs are typed as `long` in the app** and the API has sent both strings and numbers.
  `APIHandler` normalizes them to strings so they stay valid map/state keys.
- **Listening history**: `library` returns per-title `user_metadata` (`added_at`,
  `last_touched_at`, `finished`, `track_index` (0-based) + `track_seconds`, bookmarks, tags).
  There is no read endpoint for listening sessions: the app only `POST`s them to `listen`.
  `GET users/metadata/by_isbn/{isbn}` exists in the app but its response shape is unverified.
- When auth breaks, first probe `/oauth/token` with `curl` and dummy credentials: an
  `awselb` empty 401 means the header gate (bump `appVer`/`userAgent`); a JSON 401
  means headers are fine.

## Environment Variables

| Variable | Required | Description |
|----------|----------|-------------|
| `LIBROFM_USERNAME` | No | Libro.fm account email (fallback to interactive prompt) |
| `LIBROFM_PASSWORD` | No | Libro.fm account password (fallback to interactive prompt) |
| `LIBROFM_POLL_MINUTES` | No | Minutes between the background service's library checks (default 15; fractions allowed) |
| `LIBROFM_PARALLEL_DOWNLOADS` | No | New books the background service downloads at the same time (default 4) |
| `METRICS_PORT` | No | Port for the service's Prometheus `/metrics` endpoint (default `9464`; invalid values warn and fall back) |

Only the username, auth token and download directory are persisted to `data/config/config.json`
(mode `0600`; `data/` is `0700`). The password is never written to disk — a fresh login takes it
from `LIBROFM_PASSWORD` or an interactive prompt, and an old config that still holds one is
rewritten without it on the next start.

## Metrics

`service.ts` starts `startMetricsServer()` (`src/lib/Metrics.ts`) before anything else: `GET /metrics` on `0.0.0.0:${METRICS_PORT ?? 9464}`, Prometheus text format 0.0.4, no dependencies. `404` for other paths, `405` for non-GET. If the port is taken it logs a warning and the sync loop carries on. The endpoint is **unauthenticated and cluster-internal**; never expose it publicly.

| Metric | Type | Labels | Meaning |
|--------|------|--------|---------|
| `libro_last_successful_sync_timestamp_seconds` | gauge | none | Unix time a scan last completed with no error: `client.getNewBooks()` returned and no library fetch error was swallowed during it. With or without new books. `0` until the first success |
| `libro_last_scan_timestamp_seconds` | gauge | none | Unix time the last scan attempt finished, success or not. `0` until the first scan finishes |
| `libro_scans_total` | counter | `result`: `success`, `error` | Scans finished (both series start at 0) |
| `libro_books_downloaded_total` | counter | none | Books actually downloaded |
| `libro_errors_total` | counter | `stage`: `scan`, `download` | Errors by stage (both series start at 0) |
| `libro_login_total` | counter | `result`: `success`, `error` | Login attempts (both series start at 0) |
| `libro_library_fetch_errors_total` | counter | none | Library fetch errors swallowed by `LibroFmClient.getLibrary()` |

These names are a contract with the alert rules that consume them; do not rename them. Event-to-series logic lives in `createLibroMetrics()` (`trackScan`, `recordLibraryFetchError`, `recordDownload`, `recordDownloadError`) so it is tested without importing `service.ts`, which starts the loop on import.

`LibroFmClient.getLibrary()` swallows a library-fetch error: it clears the auth token and returns an empty library instead of throwing. It records `libro_library_fetch_errors_total`, and `service.ts` runs each scan through `metrics.trackScan()`, which counts the scan as an error if it threw **or** if a fetch error was swallowed during it. So the last-success gauge only advances on a real sync. Alert on `time() - libro_last_successful_sync_timestamp_seconds` together with the error counters.

## Re-login (service only)

`service.ts` builds the client with `autoRelogin: true`; the CLI does not (login in `init()` only, `Not logged in` thereafter). In service mode `getLibrary()`:

1. If there is no token, calls `ensureLoggedIn()` first (stored credentials from env or `config.json`; no prompt).
2. If the fetch fails with HTTP 401/403 (`isAuthError()` in `APIHandler.ts`) and it has not logged in during this call, clears the token, logs in once and retries the page once. A recovered scan is a normal success.
3. Any other failure, or a rejection of a freshly issued token, takes the old swallow path (token cleared, empty library, counted as a failed scan) and also records a failure on the login `Backoff`.

`ensureLoggedIn()` refuses to attempt a login while the backoff is running (1 min, doubling to 30 min; reset after a fetch succeeds), so the scan fails with `Not logged in; next login attempt in Ns` and an API gate or an outage cannot hammer the login endpoint. At most one login per scan. A login Libro.fm rejects (`CredentialsError`) is not retried at all: it propagates out of `getLibrary()` and `service.ts` exits with status 78.

## Logging

The service logs one JSON object per line on stdout (`useJsonConsole()` + `createJsonLog()`; `src/lib/LogFormat.ts`). Fields suit the log shipper (Grafana Alloy): `ts` (RFC3339), `level` and `logger` (a stable scope), which become labels, and `msg`. Errors add `error` (message) and `stack` (one string). The shipper stores only `msg`, so `msg` includes the error text (`Sync run failed: Not logged in`); the full `error`/`stack` fields are in the raw stdout line.

Credentials never reach the logs: `redactFormat` (`src/lib/LogFormat.ts`) runs on the winston logger itself (so on every transport and on `data/logs/*.log`), masking values under keys named like `password`, `token`, `authorization`, `secret` or `key`, plus `Bearer` credentials and JSON-encoded bodies; `@LogMethod` also masks positional arguments by parameter name. On top of that, every finished line (winston transports and `createJsonLog`) goes through `scrubString()`; see "Handling secrets".

The CLI stays human-readable: `Logger.ts` switches the console to JSON only when `useJsonConsole()` is called (the service does; `cli.ts` does not), because TTY detection would wrap piped output such as `libro check --json | jq`. The `data/logs/*.log` files are JSON lines for both. Do not use `console.*` in the service or `Metrics.ts`: Bun prints a source excerpt for `console.error(error)`, which splits one event over many lines.

## Handling secrets

- `@LogMethod` logs every argument at `silly` level, and `silly.log` is always written. Every
  finished log line goes through `scrubString()` in `src/lib/Security.ts`: bearer tokens,
  signed-URL query params, and any value passed to `registerSecret()` are replaced with
  `[REDACTED]`. A value logged under a credential-like key (`password`, `*token*`,
  `Authorization`, `username`, …) is registered on sight (`registerSecretsIn`), and
  `redactFormat` (see "Logging") masks by key name before that.
- A new method that takes a credential positionally must declare it:
  `@LogMethod({ scope, secretArgs: [0] })`. `Config` registers the values it holds.
- The bearer token is only sent to `https://libro.fm` and its subdomains (`isLibroFmUrl`);
  CDN part URLs are fetched without it.
- Folder names built from API metadata go through `safePathSegment`, and writes are checked
  with `isWithin` (download dir, cache dir, zip entries).
- `.dockerignore` excludes `data/` — never bake `data/config` or `data/logs` into an image.
