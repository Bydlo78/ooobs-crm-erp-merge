# CRM + 1C: client merge

Public JSON: https://ooobs-client-merge-yn-20261130.alight-skink-9613.chatgpt.site/result

Diagnostics: https://ooobs-client-merge-yn-20261130.alight-skink-9613.chatgpt.site/diagnostics

## Run

Node.js 22+; no dependencies. Set OOOBS_TOKEN in the server environment, then run:

```text
node server.mjs
node --test server.test.mjs
```

GET /result returns exactly the required clients/stats JSON. GET /health is a health check.
GET /diagnostics shows shared contacts and whether data is live or a verified snapshot.

## Algorithm

Fetch all pages of both sources, using X-Auth-Token on every request. Normalize Russian
phones and trim/lowercase emails. Reject spam before deduplication and discard records
without either valid contact. Shared-contact candidates must connect at least three
different normalized names and three independent groups via the other contacts.
They are excluded before the final DSU connected-component merge and removed from output.
Names alone do not merge people. Sum CRM amount and ERP balance using decimal BigInt
arithmetic; use the newest timestamp for the name, with a deterministic tie-break.
Every run rebuilds the result, rather than appending to earlier output.

## Actual Verified Data

All 4 CRM pages and 3 ERP pages were read through the authenticated browser on 2026-11-30.
CRM: 17; ERP: 11; dropped: 5; duplicates merged: 7; unique clients: 16.
Shared contacts: +74951234567 (4 different employees), info@bestcompany.ru (3 different guests).
No undocumented small-amount filtering is applied.

## Upstream Availability And Secrets

The source is currently reachable from the authenticated browser but not from direct
CLI/Worker fetch. Hosted OOOBS_ALLOW_SNAPSHOT_FALLBACK=1 explicitly enables the included
verified real API export if live refresh fails. X-Data-Mode identifies this fallback;
/diagnostics reports the timestamp and source error. No fabricated data is returned.
Leave this setting unset to require live data and return HTTP 502 on upstream failures.

The token is stored in hosting secrets, never in this repository or the browser bundle.
The public service attempts live authenticated pagination before using the verified snapshot.
The production Worker and this standalone Node distribution share the same tested core.
23 automated tests cover normalization, spam, transitive graphs, shared contacts, pagination,
amounts, idempotence, exact schema, source failures and explicit verified fallback.
Passing those tests is not a claim that the employer's separate checker has accepted the solution.
