# Libro.fm CLI Tool

This is a simple command-line tool for interacting with your Libro.fm library. It allows you to:

- List all audiobooks in your library
- Download audiobooks to your computer
- Check for new audiobooks in your library
- Run as a background service

## Command-line interface

### Installation

Build the standalone CLI binary (requires [Bun](https://bun.sh)):

```bash
bun install
bun run build:cli   # outputs bin/libro
```

Then either run `bin/libro` directly or add `bin/` to your `PATH`:

```bash
./bin/libro
```

### List audiobooks

To list all audiobooks in your library, run the following command:

```bash
libro list
```

This will print a list of audiobook titles to the console.

### Download audiobooks

To download a specific audiobook, run the following command:

```bash
libro get [...isbns]
```

To choose an audiobook from your library, run the following command:

```bash
libro get
```

Replace `[...isbns]` with the ISBN of the audiobook you want to download. You can find the ISBN by running the list command.

If you don't specify an ISBN, the tool will prompt you to select an audiobook from your library.

A book only shows up in your download folder once it is complete. Its zip parts are streamed to a hidden `.libro-partial` folder inside the download folder, unpacked there, and then moved into place, so a failed or interrupted download never leaves a partial book behind. If the tool is killed mid-download, the next attempt at that book clears what was left; you can also delete `.libro-partial` yourself while nothing is downloading.

Downloads go straight to disk and are never held in memory whole, so memory use stays at a few tens of MB however large the book is. While a book downloads, the download folder needs free space for about twice its size (the zip parts plus the unpacked files).

### Check for new audiobooks

To check for new audiobooks in your library, run the following command:

```bash
libro check
```

This will print a list of new audiobooks to the console. You can also use the --json flag to output the data as JSON.

### Listening history

To see your listening history for each title, run:

```bash
libro history                                  # whole library, most recently played first
libro history 9780593135204                    # one or more ISBNs
libro history --format csv -o history.csv      # spreadsheet export
libro history --format json -o history.json    # full detail, including every bookmark
```

For each title it shows:

| Field | Meaning |
| --- | --- |
| `added_at` | When the title was added to your library |
| `last_played_at` | When the app last synced a listening position (Libro.fm's `last_touched_at`) |
| `finished` | Whether the app marked the title finished |
| `track`, `track_seconds` | Current position: track number (from 1) and seconds into it |
| `position_seconds`, `progress_percent` | Position from the start of the book; only for titles downloaded with this tool, since it needs the track lengths |
| `duration_seconds` | Length of the book |
| bookmarks | Count in text and CSV; the JSON has each bookmark's track, time, note and creation date |
| `tags` | Your library tags |

Libro.fm's API has no endpoint that returns individual listening sessions (the app uploads them but never reads them back), so the history is the latest state for each title, not a log of every session. Files written with `-o` are readable only by you. Use `-o` rather than `>` the first time you log in, so the login prompt doesn't end up in the file.

## Background service

The tool can also be run as a background service. This is useful if you want to automatically download new audiobooks as they become available in your library. It downloads up to 4 new books at a time (`LIBROFM_PARALLEL_DOWNLOADS`), so the first run on a large library takes a while; checks that come due meanwhile are skipped.

To run the service, you can use Docker or another process manager.

Give the service `LIBROFM_USERNAME` and `LIBROFM_PASSWORD` (for Docker, in `.env`). When the saved session token is missing or rejected, the service logs in again with these (see [Re-login](#re-login)). If Libro.fm is unreachable or answers with a server error, the service keeps trying at later checks, also at startup.

If Libro.fm rejects the username or password, or there are none, the service stops with exit status 78 instead of retrying. The same credentials would fail every time, and repeated failed logins can get an account locked. Fix the credentials and start it again. A username saved in `data/config/config.json` by an earlier interactive login takes precedence over `LIBROFM_USERNAME`.

### Docker

To run the service using Docker, use the following command:

```bash
docker build -t libro .
docker run -d libro
```

Or use the provided `docker-compose.yml` file:

```bash
docker-compose up -d
```

### Re-login

The service logs in at start-up and keeps the token it is given. If the token is missing or the library fetch is rejected with HTTP 401 or 403, it logs in again with the stored credentials (`LIBROFM_USERNAME`/`LIBROFM_PASSWORD` or `data/config/config.json`) and, for a rejected token, retries the fetch once, all within the same scan. Other failures (network errors, 5xx) are handled as before. A login that fails for a reason other than the credentials (network error, 429, 5xx) backs off exponentially, from 1 minute up to 30 minutes, and resets after a fetch succeeds; while backing off, scans fail without contacting the login endpoint. A login that Libro.fm rejects stops the service (exit status 78), as described above. Outside the service, the CLI logs in only when it starts.

### Metrics

The service exposes Prometheus metrics at `GET /metrics` (text format 0.0.4) on `0.0.0.0:9464`. Set `METRICS_PORT` to change the port. If the port is already taken the service logs a warning and keeps syncing without it.

The endpoint is **unauthenticated** and meant to be reached only from inside the cluster or a trusted network; do not publish the port to the internet.

| Metric | Type | Labels | Meaning |
|--------|------|--------|---------|
| `libro_last_successful_sync_timestamp_seconds` | gauge | none | Unix time a full library scan last completed with no error, whether or not it found new books. A scan that throws, or whose library fetch failed, does not count. `0` until the first success. |
| `libro_last_scan_timestamp_seconds` | gauge | none | Unix time the last scan attempt finished, successful or not. `0` until the first scan finishes. |
| `libro_scans_total` | counter | `result` = `success` or `error` | Scans finished, by result. |
| `libro_books_downloaded_total` | counter | none | Books downloaded. |
| `libro_errors_total` | counter | `stage` = `scan` or `download` | Errors, by stage. |
| `libro_login_total` | counter | `result` = `success` or `error` | Login attempts, by result (both series start at 0). The service logs in at start-up and again whenever its token is missing or rejected. |
| `libro_library_fetch_errors_total` | counter | none | Library fetch errors. The client swallows these (it clears its auth token and returns an empty library instead of throwing), so each one also makes that scan count as an error. |

To alert on a stalled sync, use the age of the last success. It reads as a huge number (the current Unix time) if a sync has not succeeded since the process started:

```promql
time() - libro_last_successful_sync_timestamp_seconds
```

Pair it with the error counters (`libro_scans_total{result="error"}`, `libro_errors_total`, `libro_library_fetch_errors_total`) to see failures as they happen rather than once the age threshold is crossed.

### Logging

The service writes one JSON object per line to stdout, so each event is a single log entry:

```json
{"ts":"2026-10-23T21:06:00.123Z","level":"error","logger":"service","msg":"Sync run failed: Not logged in","error":"Not logged in","stack":"Error: Not logged in\n    at getLibrary (...)"}
```

`ts` is RFC3339, `level` is one of `error`, `warn`, `info`, `debug`, `logger` is a stable scope (`service`, `metrics`, `LibroFmClient`, ...), and `msg` is the message. Errors also carry `error` (the message) and `stack` (the whole stack as one string). The interactive CLI keeps its human-readable output, and the files in `data/logs/` use the same JSON lines.

## Configuration

You can set the following environment variables:

```bash
DEBUG=true                          # enable debug-level logging (default: off)
LIBROFM_USERNAME=<your_username>    # Libro.fm account email
LIBROFM_PASSWORD=<your_password>    # Libro.fm account password
LIBROFM_POLL_MINUTES=15             # background service: minutes between library checks (default: 15)
LIBROFM_PARALLEL_DOWNLOADS=4        # background service: new books downloaded at the same time (default: 4)
METRICS_PORT=9464                   # background service: port for the service's Prometheus /metrics endpoint (default: 9464)
```

### Where your credentials go

- Your password is only sent to `https://libro.fm/oauth/token`. It is never written to disk: after
  the first login, only your username and the session token are kept in `data/config/config.json`,
  readable by your user only.
- Logs in `data/logs/` redact passwords, tokens and signed download links.
- The Docker image never includes `data/`; mount it as a volume (see `docker-compose.yml`).

## Contributing

Contributions are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md) for setup, build/test commands, and the PR workflow.

## Disclaimer

This tool is not affiliated with Libro.fm in any way. Use it at your own risk.
