---
summary: "Read Pagekin model usage from trusted generation attempts and evaluation request logs, with optional folders."
ids: [pagekin]
read_when:
  - Changing Pagekin source discovery, counters, or archive backfill
  - Writing a script that calls a model API directly and should be counted
---

# Pagekin

## Identity and ids

Enable the `pagekin` usage source under tracked tools.

## Data sources

The adapter follows the completed Pagekin data migration receipt to its active recent-projects list. You can also add Pagekin project folders under custom scan paths. The adapter opens each project's `.ai-novel/project.db` read-only and reads the model, timestamp, and numeric usage from trusted generation receipts.

Evaluation scripts that call a model API directly leave no generation receipt. Add the folder that contains them under the same custom scan paths, and the adapter finds every `requests.jsonl` up to four levels below it, skipping dot folders and `node_modules`. Each line is one request: `{"at":"<ISO time>","model":"…","promptTokens":0,"completionTokens":0}`, where the provider's raw `usage.prompt_tokens` and `usage.completion_tokens` are accepted too. Completion tokens already include reasoning. Lines without usage, such as failed requests, are ignored.

The adapter copies only the time, model, token counts and log path of each request into `sharedDataDir()/pagekin-request-usage.jsonl`. This ledger is the source of truth for those requests, so deleting the evaluation folder or removing the scan path never lowers a total.

## Invariants and known gaps

A request is identified by the hash of its log line, plus its occurrence number for identical lines in one file, so rescans and copied logs count once. Its date is fixed the first time it is imported. A line without `at` takes the log's modification time at that moment, which is accurate while the app is running but places everything on the last day if a multi-day log is first read later.

Logs are read on full and interval ticks and are not watched, because evaluation folders change constantly. The adapter groups requests into one session per log, day and model. Cached input is not recorded in these logs, so it counts as plain input.

The adapter counts each attempt ID once across all databases. Conflicting receipts for the same ID mark the scan as failed. The adapter skips frozen attempts from portable project transfers. It uses the provider's total to determine whether reasoning tokens are already included in completion tokens.

Coverage requires a retained, trusted generation receipt in a discovered project. Pagekin billing data and the `llm_calls` table, which repeats the receipts in the same database, are outside this scope. Enable the usage archives to retain observations after projects disappear.

Day, month, all-time, and history views use the same attempt timestamps. The collector watches SQLite database and WAL updates. Changes to older receipts trigger a full period scan. On a read failure, the collector marks Pagekin as failed and reuses the most recent valid snapshot available. After midnight, the collector assigns saved attempts to the current periods using their original timestamps.

## Verification

Run `node --test tests/shared/pagekinUsage.test.js tests/shared/pagekinRequestLog.test.js`.
