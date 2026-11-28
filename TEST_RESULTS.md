# NCD order book test results

**28 November 2026 · Revision `9189806` · Passed**

All 8 automated tests passed. The local load test processed 22,000 application requests with zero HTTP 5xx responses and zero transport errors. Accepted applications accounted for all 60,000 units in the retail quota.

The test environment used Node.js 24.22.3 and SQLite 3.54.1 on Windows x64. The load generator and API ran on the same machine, using loopback HTTP and a fresh database.

## Automated tests

The Node.js test runner exited with code 0 in 981 ms. All 8 tests passed, with 0 failed, skipped or cancelled.

| Test | Verified behavior | Result |
| --- | --- | --- |
| HTTP order book | Parallel retries returned one acceptance. Shared-PAN limits held, only the owner could withdraw, and the original receipt replayed after restart. | Pass |
| Admin credential | An empty persisted admin key prevented startup. | Pass |
| HTTP limits and metrics | An oversized streaming upload received HTTP 413. A new issue exposed zero acceptance and withdrawal counters. | Pass |
| Validation within a batch | An invalid request rolled back its own changes. Neighboring valid requests committed. | Pass |
| Storage failure | A database error rolled back the whole batch, including receipts, PAN balances and counters. | Pass |
| Commit failure | A failed commit left no partial issue and the connection accepted the next write. | Pass |
| Independent database writers | Two writers submitted 40 applications against one PAN with opposite series order. Exactly 5 succeeded and 35 hit the PAN limit. | Pass |
| Queue ordering and close | 130 applications received sequence numbers 1 through 130. All 20 fresh applications queued after close were declined. | Pass |

### Supplemental check for series exhaustion

A separate loopback HTTP check submitted 50 concurrent applications with alternating series order. Each requested 2 units of S1 and 4 each of S2 and S3. With a 20-unit cap on S1, exactly 10 applications received HTTP 201 and 40 received HTTP 409 with `series_exhausted` naming S1. The series balances showed 20, 40 and 40 units accepted, matching the 100 units charged to category I. A subsequent 10-unit S2-only application succeeded and left 890 of the category's 1,000 units available.

## Load test

The runner seeded **20,000 clients**, used up to **256 concurrent client workflows**, and submitted **2,000 additional attempts** with the same idempotency keys. It requested issue closure after 70% of workflows completed. Liveness and readiness both returned HTTP 200 before the run.

| Application request outcome | Count |
| --- | ---: |
| Accepted (201) | 5,000 |
| Original receipt replayed (200) | 504 |
| PAN limit exceeded (409) | 40 |
| Category exhausted (409) | 10,137 |
| Issue closed (409) | 6,319 |
| HTTP 5xx | 0 |
| Transport error | 0 |
| **Total** | **22,000** |

Client-measured application latency was **208 ms at p50** and **368 ms at p99**. The full burst runner took 40.304 seconds, including client setup, token issuance and final checks.

### Final reconciliation

| Balance | Quota or cap (units) | Accepted | Available |
| --- | ---: | ---: | ---: |
| Retail category IV | 60,000 | 60,000 | 0 |
| Series S1 | 60,000 | 20,000 | 40,000 |
| Series S2 | 60,000 | 20,000 | 40,000 |
| Series S3 | 60,000 | 20,000 | 40,000 |

All 45 snapshots taken during the burst reconciled. The 5,000 accepted receipts each held 12 units, four per series. A fresh application after close received `issue_closed`. The final balances matched the close response, and the Prometheus counters and availability gauges matched the client-observed outcomes. The runner exited with code 0.

## Earlier performance comparison

During the architecture review, the same 2,000-client workload at 64 concurrent workflows recorded application p99 latency of 313 ms before group commit and 38 ms after. Those figures came from a separate local benchmark.

## Repeat the tests

Run `npm test` with Node.js 24. To repeat the load test, start a local test instance, set `ADMIN_KEY` to its admin key, and run `node burst.js http://127.0.0.1:8080` with the default client and concurrency settings. [Setup and burst instructions](README.md#tests-and-opening-minute-burst)

## Google Cloud deployment verification

The deployed revision passed all 8 automated tests inside its Docker image. The public API at `https://34.27.255.189` returned healthy liveness, database readiness and Prometheus responses over a publicly trusted TLS certificate.

The final external HTTP/2 load test submitted **22,000 application requests** using 20,000 clients and 256 concurrent workflows. It exited with code 0, with **0 HTTP 5xx responses**, **0 transport errors**, 5,000 accepted applications and 60,000 accepted category units. All 66 snapshots reconciled. Client-measured application latency was 406 ms at p50 and 2,331 ms at p99.

The API container was restarted after a prior sold-out run. Its issue state before and after restart was byte-identical, confirming that the SQLite order book remained on persistent storage. A sampled structured application-log recording is stored in `evidence/public-burst.cast`.
