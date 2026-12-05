---
summary: "Codex provider notes: rollout metadata/context, OAuth and RPC quota sources, managed workspaces and system-account switching."
ids: [codex]
read_when:
  - Changing Codex session metadata, T3 title lookup, context occupancy or turn state
  - Changing Codex OAuth/RPC limits, managed accounts or workspace identity
  - Changing Codex account activity, cloud observation or its period presentation
  - Changing Codex login, system-account switching or reset forecasts
---

# Codex

Codex combines a tokscale-backed usage client, local rollout enrichment and a multi-account limits provider. Keep those data planes separate even though they share the `codex` id.

## Optional account activity

When enabled in Settings, the app reads `tokscale codex activity --json`, backed by Codex app-server `account/usage/read`. The reader starts when account activity is enabled and Codex is selected. It schedules the next attempt 15 minutes after completion, independently of local collection events. Concurrent refreshes share one request. The manual refresh button also refreshes account activity. Disabling the setting, deselecting Codex or quitting cancels the timer and aborts the owned subprocess. Re-enabling waits for an aborted request to settle before starting another. Failed attempts retain the last verified snapshot and publish a safe failure status with the attempt time. Manual refresh reports a failure when account activity cannot refresh, even if local collection succeeds. The failure status participates in presentation cache invalidation.

Snapshots are saved under the hashed live account identity. Projection requires daily buckets to sum to the lifetime total and the selected All Time start date to cover them. All Time compares local Codex with the account lifetime total. Day uses the bucket whose date string matches the selected local date name. Month sums the account buckets with that `YYYY-MM` prefix. For each period, an absent account value or a value below local Codex usage retains the local period. The UI displays both readings when the account value is lower. Other tools retain their original contributions. Account totals never include an extra local Codex tail, because the account date boundary is not documented and the sources may overlap. The UI distinguishes the last read time from the latest reported account date and labels each period's source. The presentation cache includes the selected date and month.

This is a desktop display projection. Account usage is never uploaded as per-device usage or assigned to a model, project or session. Account token components are unknown; only Codex components are replaced with unclassified tokens. Costs, models, projects, sessions and active time remain local detail, including when local Codex exceeds the account total. Other tools' details must not be erased by that difference.

The shared `presentUsage` operation supplies main Trends, Home, Dashboard and fixed ranges. It replaces Codex on reported account dates and retains local Codex on missing dates. The current day or month row also stays local if Home uses local Codex because the account value is lower. Its lifetime headline matches Home, and its preview and full history share a revision that includes account content, admission, freshness and the selected local day. Its daily rows include supplementary local dates and may therefore sum to a different value. Charts use the last history collection. When an official date is missing, the live local Day headline can be newer than the historical row; the UI states that difference instead of patching the chart independently. Account date strings remain unchanged and are labeled as source-defined. Dashboard preserves a conflicting account reading's status and displays the same conflict warning as Home. Official current streak, longest streak, daily peak and longest-turn seconds are preserved as a separate nullable Codex summary, including explicit zero. They remain labelled with their source and last read time when stale. All-tool streaks use the projected date union and the selected local day. They never extend an official streak with a local maximum. Source-provided date keys are retained without UTC truncation. Cost, models, messages and active time remain local. Model shares use the complete local model population as their denominator, before the visible list is capped. Device, model, project, cost and session details remain local records. The account API has no task intervals; the accumulated local active-time metric may count overlapping tasks twice.

If another synced device contributes Codex in any displayed period, or multiple logins have been observed locally, the account overlap is unknown and projection retains the original aggregate. A lower lifetime reading requires a matching second live read; an older timestamp is ignored. A reading older than one hour is marked stale and remains the last known account value.

Account subprocesses reuse the Codex limits resolver to discover actual native CLI directories. Each attempt prepends one directory to a child PATH. An unavailable candidate falls through to the next candidate, then the inherited PATH. A shared 15-second budget bounds all attempts, with at most 5 seconds per candidate. Cancellation and unconfirmed termination stop retries. Global PATH and credentials are unchanged.

The account total is disabled by default. The user can enable it in Settings after verifying that local Codex history belongs to the current login.

## Observed cloud usage

The account activity opt-in also enables a desktop-only observer for the live ChatGPT login. It connects to `wss://codex-cloud-backend.chatgpt.com/` with the existing `undici` WebSocket. The observer reads `CODEX_HOME/auth.json`, or `~/.codex/auth.json`, and requires ChatGPT auth whose composite account identity matches the live login. API-key auth does not connect. Credentials remain in main-process memory and are sent only to the fixed official endpoint through its bearer subprotocol and account header.

The observer initializes the connection, discovers unarchived threads with `thread/list`, and subscribes to active threads with `thread/resume({ threadId, excludeTurns: true })`. Discovery follows `nextCursor` through empty and short pages. It never starts a turn, sends tool responses or overrides thread configuration. Discovery runs every 30 seconds. RPC deadlines and reconnect backoff bound failed attempts; disabling, deselecting Codex or quitting closes the socket and cancels timers.

`thread/tokenUsage/updated` supplies the official thread cumulative `total.totalTokens`. Each thread has its own high-water counter. The first reading establishes a baseline. Later increases count once; equal or decreasing readings add no tokens. Cached input and reasoning output are not added again. A decreasing counter breaks date continuity and does not reset the high-water mark. The reported cumulative remains separate from the increments observed after the baseline.

Home shows each thread separately for today, this month and since observation began. No cloud thread counts are summed together or added to account or local totals, because parent/child overlap is unknown. The first reading and any period without a measured interval are unknown, not zero. An uninterrupted interval within one device-local day can enter that day's observed count. A cross-day interval is undated; it can enter the month only when continuity and that month are known. Disconnects, restarts, clock rollback and time-zone changes break continuity. Recovered increases then enter only observed cumulative and undated counts.

The observer saves IDs, numeric counters and observation times atomically in `codex-cloud-usage.json`, partitioned by the hashed live account identity. It publishes changed token counts only after a successful numeric write. A failed write retains the committed baseline and reconnects. The file contains no credentials, email addresses, titles or conversation text. Account and socket generations reject late responses after a switch.

Coverage is always `observed-only`. The source has no verified historical replay, billing timestamp or complete hidden-child coverage. Idle threads may supply no initial event. A successful discovery pass proves only that its pagination completed. It does not establish full account coverage. The observer remains outside per-device uploads and Hub aggregation.

## Session metadata and context

`sessionMetadata.js` joins rollout sessions to Codex's thread databases and, for T3 Code sessions, T3's own thread catalog. T3 drives the same harness but stores generated titles separately; a Codex-only lookup can otherwise fall back to the first user message. Attachment markup and agent boilerplate are stripped before display.

The Sessions view groups Guardian reviews and CLI review subagents. Codex records CLI review children with the thread source JSON `{"subagent":"review"}`. The Models view keeps each review's recorded model and shows the subtotal it can verify from classified session details.

`sessionContext.js` reads the newest rollout `token_count` event. `info.last_token_usage` is current occupancy and `info.model_context_window` is the actual per-session capacity; cumulative `total_token_usage` is never occupancy. The reader uses bounded tail windows and returns no gauge when the newest event is beyond them. Turn-end detection grows through bounded tail windows up to its cap. Both caches invalidate on size and mtime.

Do not replace the transcript-reported window with a model table. User configuration can change the window for the exact sessions being measured.

## Limits sources

The live account normally reads the ChatGPT/Codex backend with the current `auth.json`. The configured `chatgpt_base_url` selects the matching backend path family. The app-server RPC path is a fallback, not an interchangeable authority.

For a managed account, RPC output is usable only when the isolated auth snapshot is scoped to that account's selected workspace. Otherwise the explicitly scoped OAuth request must succeed. A transient OAuth failure may use a correctly scoped RPC reading; an unscoped live RPC must never be published under a managed workspace.

The live system account stays visible alongside enabled managed accounts. Composite identity keeps same-email workspaces distinct while collapsing the live and managed observation of the exact same login. Managed-account hydration must preserve local collisions rather than silently coalescing them.

Reset-credit data supplements quota when available. Empty quota can receive one bounded retry for plans expected to expose windows; do not turn absence into zero.

## Login and account switching

Only allowlisted `auth.openai.com` authorization/device URLs may be opened from CLI output. Command discovery and Windows quoting are part of the provider contract because Store/npm installations resolve differently.

Switching the system account rewrites the live auth material for the selected workspace. The write is atomic and identity-checked; UI controls serialize the operation and refresh only after it settles. Managed credentials remain in the main-process store.

## Reset forecast

The optional reset forecast is display enrichment from `codex-resets.com`, not quota authority. It has independent success/error cache durations and bounded fetch time. A forecast failure must not alter the provider's real windows.

## Verification

Run the Codex session, limits, login and account-switching tests when changing this note's scope:

```bash
node --test tests/shared/codex*.test.js tests/shared/limitCollector.codex*.test.js tests/shared/sessionContext.test.js tests/electron/codex*.test.js
```
