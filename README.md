# Arihant NCD public issue order book

The evaluation API runs at **https://34.27.255.189**. Check [readiness](https://34.27.255.189/readyz) and [Prometheus metrics](https://34.27.255.189/metrics). The admin key is shared privately.

A JSON HTTP service for first-come-first-served NCD applications. Each successful application takes units from one category and one or more series in a single SQLite transaction. Amounts use integer paise and coupon rates use basis points.

## Start

From this directory run:

```sh
docker compose up --build -d
```

The API listens at http://127.0.0.1:8080. Compose keeps the embedded database and generated secrets on the `book` volume. To supply your own secrets, set `ADMIN_KEY` and `TOKEN_SECRET` before starting Compose. Otherwise retrieve the generated admin key privately with `docker compose exec -T api cat /data/admin_key`.

For native development install Node.js 24 or newer, then run `npm start`. There are no npm dependencies. The native process uses `./data` by default. Set `DATA_DIR`, `HOST` and `PORT` to override storage and binding. For local-only native use, set `HOST=127.0.0.1`.

## API

| Method and path | Access | Purpose |
| --- | --- | --- |
| POST /clients | Admin | Register an immutable client code, PAN and category |
| POST /auth/token | Admin | Exchange a client code for a 24-hour signed token in the `token` field |
| POST /issues | Admin | Open an issue with category quotas and series caps |
| GET /issues/{id} | Public | Read a consistent snapshot of both sets of balances |
| POST /issues/{id}/applications | Investor | Apply with an `Idempotency-Key` header |
| POST /applications/{id}/withdraw | Investor | Withdraw the owning client’s application |
| POST /issues/{id}/close | Admin | Close the issue |
| GET /healthz, /readyz | Public | Process liveness and database readiness |
| GET /metrics | Public | Prometheus metrics |

Admin calls use `X-Admin-Key`. Investor calls use `Authorization: Bearer <token>`. Send JSON bodies. For example, create a client with `{"client_code":"AC10023","pan":"ABCDE1234F","category":"IV"}`, then send `{"client_code":"AC10023"}` to the token endpoint.

Example issue payload:

```json
{
  "name": "SHFL-NCD-2026-T1",
  "face_value_paise": 100000,
  "min_units": 10,
  "series": [
    {"code":"S1","tenor_months":24,"coupon_bps":910,"frequency":"annual","cap_units":15000},
    {"code":"S2","tenor_months":36,"coupon_bps":935,"frequency":"monthly","cap_units":20000},
    {"code":"S3","tenor_months":60,"coupon_bps":975,"frequency":"annual","cap_units":25000}
  ],
  "categories": [
    {"code":"I","quota_units":5000},{"code":"II","quota_units":5000},
    {"code":"III","quota_units":20000},{"code":"IV","quota_units":20000,"per_pan_limit_paise":100000000}
  ]
}
```

Apply with `{"lines":[{"series":"S1","units":20},{"series":"S2","units":30}]}`. Applications are all-or-nothing. A 201 receipt contains the issue sequence number. A successful retry returns the original receipt with status 200 and `Idempotent-Replay: true`, including after withdrawal or close. A different effective request under a previously accepted key yields 409. Domain declines include a `reason`; a series shortage also names the series. Invalid lines yield 422. Categories use the configured PAN limit, with a default of 100,000,000 paise for IV.

## Tests and opening-minute burst

Run `npm test` under Node 24+. Tests cover HTTP concurrency, restart and replay, isolation of invalid requests in a group commit, rollback on storage or commit failure, and sequence ordering across the issue-close boundary.

Set `ADMIN_KEY` to the target service’s key and run:

```sh
node burst.js http://127.0.0.1:8080
```

With a default Compose setup, run directly inside the container:

```sh
docker compose exec -T api sh -c 'ADMIN_KEY=$(cat /data/admin_key) node burst.js'
```

The runner defaults to 20,000 clients and 256 concurrent client workflows. Set `CLIENTS` (20–250,000) and `CONCURRENCY` to adjust. Each run creates a fresh issue, seeds synthetic clients, reverses series order across requests, pairs some clients by PAN, duplicates 10% of requests and starts closing after 70% of client workflows finish. It polls issue snapshots and submits a fresh application after close. It prints the outcome counts and latency percentiles, then checks receipts, PAN limits, balances and Prometheus samples against the observed outcomes. A failed check exits with a nonzero status. Each run adds persistent test data.

## Deployment and observation

Deploy the Dockerfile as one instance with a persistent local disk mounted at `/data`, an HTTPS ingress, injected secrets, and a readiness probe on `/readyz`. The service honors the hosting platform’s `PORT`. Keep the database, WAL and signing secret together across restarts. Protect the volume and backups because the client master holds PANs. Use a local filesystem supporting SQLite locks.

Scrape `/metrics` and stream JSON request logs with `docker compose logs -f api`. The response’s `X-Request-Id` correlates it with its log entry. The database-backed counters survive restarts. The HTTP latency histogram resets when the process restarts. See [WRITEUP.md](WRITEUP.md) for concurrency and operating limits.
