# Changelog

## Unreleased

### Fixed

- **单个大流帧不再把响应打断。** 发送预算原先把 `writableLength` 与 `pendingBytes` 相加，
  而两者统计的是同一批在途字节，等效上限只有 `hardBytes` 的一半：约 515 KB 的帧能过，
  紧接着的那次写入就把流拆了。现在取两者较大值作为在途峰值，1 MiB 以内的帧完整送达，
  完全不读的客户端仍在硬上限处中止。
- **收尾宽限在尾巴还在供数时会续期。** `finishReason` 首次出现时武装的宽限以前从不重新
  计时，上游在 finish_reason 之后继续补帧（很多小 delta 后再给 usage 帧和 `[DONE]`）
  会被中途切断，`message_delta` 的 usage 退化成 bytes/3 估算而不是上报值。现在每个新
  chunk 都重新计时，静默才让宽限到期切断；`finishGraceMs` 默认值 2000 → 5000。

### Changed

- **号池并发满时排队等待，而不是立刻 503。** 新增 `apiCompat.queueWaitMs`（默认 5000）
  控制等多久，必要时退避重试选号（150 ms 起、800 ms 封顶），仍无可用账号才回
  `503 POOL_EMPTY`；显式 0 恢复「立刻失败」。只有「有账号只是并发满」才等待，冷却与
  未登录不会因为等待变好。管理页 API 面板同步新增「排队等待 (ms)」输入框。
  改动前的实测：3 个号各 `maxConcurrency: 1`，6 个并发请求在 6–8 ms 内得到
  3 个 200 + 3 个 503。

### Features

- **官方积分查询与 30 秒刷新。** 新增 `src/credits/` 域，管理页通过
  `GET /api/credits` 显示各账号的个人 / 企业官方可用积分、最近用量（已用 / 总量）、
  过期时间与最近刷新时间；页面固定每 30 秒刷新，手动刷新会带 `refresh=1` 穿透服务端
  TTL。总积分只累加查询成功且可量化的余额，不限量单独显示、不混入有限积分；查询失败
  或未知显示失败 / `—`，不会伪装成 `0`。自动停用能力保留为显式 opt-in，默认关闭，
  页面不提供开关。
- **管理页「总积分」替换「API 等价」，并删除费用换算。** 去掉 `statistics.js` 的
  `costCny / costUsd / costSource / costLines` 与 `priceTip()` / `PRICE_TIP` 模板占位，
  同步清理 `WB_PRICE_IN` / `WB_PRICE_OUT` / `WB_PRICE_CACHE` / `WB_USD_CNY` 配置说明；
  账号卡新增独立积分表面，固定展示峰值并发与今日 429，桌面端卡片栅格放宽并建立
  身份 → 积分 → 今日统计 → 操作的层次（不修改 `responsive.css`）。
- **积分查询失败隔离。** 积分 loader 与号池 / 统计 / API 配置加载解耦，页面隐藏、
  弹窗打开或图表 hover 时暂停轮询；单 in-flight 防止重叠，手动强制刷新排队一次，
  stop 后的迟到响应不会覆盖新状态。
- **多账号一键签到（`wb checkin` / `workbuddy_checkin` / 管理页按钮）。**
  新增 `src/checkin/` 域：先查 `POST /v2/billing/meter/checkin-activity-status`
  拿活动与今日状态，未领取则 `POST /v2/billing/meter/daily-checkin` 领取。
  一条命令处理号池里的全部账号，或 `--account <名字>` 只处理一个；
  `--no-claim`（MCP 的 `dryRun`）只查状态不领取。三个入口共用同一份
  `service`，并且：
  - **与调度正交**：签到不占租约、不占并发槽、不改 enabled / weight /
    cooldown 与用量统计，所以签到失败不会把可用号打进冷却。
  - **单账号失败不拖累整批**：每个账号独立结算，出错只影响自己那行。
  - **结果不含 token**：结果对象直接进 MCP 输出与管理页 HTML，只带账号名与
    脱敏原因。
  - **401 只刷新一次、重试一次**，之后收敛为 `auth_required`，不会反复刷新。
  - **outcome 区分 `claimed` / `preview` / `already_claimed`**：`preview` 是
    「只查了状态、当日尚未领取」，与「已领取」分开，避免看板显示假话。
  签到基址由 `apiCompat.checkinBaseUrl` 配置（默认
  `https://www.workbuddy.cn`），与聊天上游分开但走同一套主机校验。
  企业账号在客户端侧就没有签到入口，这里同样不发请求，直接判
  `unsupported_account`。
  验证：`test/api/checkin.test.mjs`（11 项）+ `turn-architecture` 的域边界用例。

### Architecture

- **The user turn is now a module, not a 992-line file.** `src/turn-state.js` is
  split into `src/turn/` (TypeScript): `declaration`, `identity`,
  `action-signature`, `choice`, `progress`, `budget`, `ledger`, `decision`,
  `prompt`, and a new `controller` that owns the per-request ordering
  “open request → observe round → decide → commit”. Both the first round and
  the continuation round now go through the same `observe`, so the class of bug
  where the second round forgot choice registration, pending-action display and
  `inputItemCount` cannot come back by construction.
  `decision.ts` stays a pure function: no HTTP, WebSocket, account, storage or
  SSE knowledge, and phrasing can only veto (`denyPhrase`), never allow.
  Boundary rules are enforced by `test/api/turn-architecture.test.mjs`.
- **TypeScript without a build step — for development.** Node strips types
  natively (≥ 22.18), so `node bin/wb.js serve` keeps running `src` directly;
  `npm run typecheck` (`tsc --noEmit`, `strict` + `erasableSyntaxOnly`) is the
  type gate. `engines.node` is raised to `>=22.18`. This covers source runs
  only: the published package is built (next bullet).
- **The published package is built to `dist/`, because Node cannot strip types
  under `node_modules`.** `npm pack` shipped `src` with `.ts` inside, so the
  published package could not start at all: every `.ts` file under
  `node_modules` fails with `ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`
  (`Stripping types is currently unsupported for files under node_modules`),
  reproduced on Node v24.19.0 straight from a dependency own `.ts` file. This is
  an engine restriction, not a version gap — no Node release lifts it, and the
  earlier note that "Node ≥ 22.18 is the only hard prerequisite for loading
  `.ts`" was therefore wrong. `npm run build` runs `tsc` with `allowJs` +
  `rewriteRelativeImportExtensions` into `dist/`, so a `./x.ts` specifier in
  either `.ts` or `.js` source is rewritten to `./x.js` in the artifact, and the
  admin assets are copied to `dist/src/admin/public`. The package now contains
  `dist` only — no `.ts` at all. `prepack` builds before `npm pack`;
  `prepublishOnly` runs `build` and `test:package`.
- **`npm run test:package` is the release gate, not `npm pack --dry-run`.**
  Neither a green source run nor a file listing proves the package works: the
  first never enters `node_modules`, and the second unpacks and starts nothing.
  The new script really packs, unpacks into a temporary `node_modules` and starts
  the CLI from there.
- **The architecture guardrails parse the source tree instead of matching it
  with regular expressions.** The boundaries did not move: they are still checked
  on the source tree by `test/api/turn-architecture.test.mjs`. Whether the
  *shipped* package boots is a different gate, `npm run test:package`, and that
  split is the point. What changed is how the source tree is read: each file is
  parsed with `ts.createSourceFile`, so the scan sees `.ts` and `.js`, double-
  and single-quoted specifiers, `export … from` re-exports and dynamic
  `import()`. The previous regex matched one quote style and one statement form,
  and only looked at `.js`, so a deep import reached from a `.ts` call site was
  invisible. Three checks were added on top: a full scan of all four domains
  (`turn`, `responses`, `accounts`, `admin` may be reached only through their own
  `index.ts`), a cycle detector over the intra-domain relative imports of
  `turn`, `responses` and `accounts`, and a self-check of the scan itself — a
  file that fails to parse yields an empty specifier set, and an empty set
  violates no boundary, so one syntax error would otherwise turn every guardrail
  above it green. Cases go 9 → 12 and assertions 20 → 26.
- **Documentation matches the two run modes.** README, `AGENTS.md` and
  `docs/architecture.md` all state `>=22.18` for Node and describe the source and
  `dist` paths separately; `docs/architecture.md` §8 is rewritten around the
  reproduction above instead of claiming there is no build product, §6 carries a
  row for the release shape, and §9 lists `build` and `test:package` in the
  verification list.
- `docs/architecture.md` records the Request/Round/Turn lifecycles, the module
  dependency direction, and the staged plan for the remaining P0/P1 splits.

- **`api-responses.js` starts shedding its leaf concerns.** The file drops from
  2372 to 1815 lines: text caches and continuation merging (`responses/round-result`),
  the timer board (`responses/deadlines`), terminal/live event alignment
  (`responses/response-events`), `previous_response_id` history loading
  (`responses/history`), shared request preparation (`responses/prepare`), and the
  WebSocket session (`responses/ws-session`) are now TypeScript modules under
  `src/responses/`. Event ordering, cancellation persistence and pool accounting
  semantics are unchanged; the same suites that covered them stay green.
  What is left in `api-responses.js` is one explicitly-scoped executor
  (`setupAttempt`: upstream round, live deltas, cancellation), not a module where
  every responsibility is mixed. The next cut (`round-executor`, `live-stream`,
  `cancellation`, `finalize`) is documented in `docs/architecture.md` §3,
  together with the `requestContext` / `roundContext` / `turnContext` shape that
  is meant to avoid turning closure coupling into parameter coupling.

- **The account pool is now a module tree with a lease object.** `pool.js`
  (957 lines) is a 10-line compatibility re-export; the implementation lives in
  `src/accounts/`: `pool-store` (disk cache, merge, flush hooks), `scheduler`
  (hard filters + balanced/round-robin), `lease`, `cooldown`, `account-state`,
  `usage`, and `pool` (config writes, admin view, re-exports). A new
  `acquire({ model, exclude })` returns an `AccountLease` whose `release(result)`
  is idempotent and settles concurrency, usage, cooldown and the stats sample
  exactly once; omitting the result settles it as a failure. `beginTask` /
  `endTask` stay as compatibility entries backed by the same `settle`, and
  `dispatch.js` already runs on the lease (`release` in `finally`). Rescue
  sampling inside one request reuses the same lease; failover releases the old
  lease and acquires a new one. Covered by `test/api/pool-lease.test.mjs`
  (idempotent release, busy slot, failure path, compatibility entry).

- **Both API runtimes now hold an account lease for the whole request.**
  `api-responses` acquires once in `create()` and threads the lease through
  `execute()` → `setupAttempt()`; the attempt settles it exactly once, a rescue
  round inside the same request reuses that same lease (regression test asserts
  one acquire / one release for a two-round continuation), and failover settles
  the old lease before acquiring a new one. `api-runtime` does the same per
  attempt for Anthropic and OpenAI chat, including model-catalogue and tool
  probes (the probe's second billed request takes an explicit `beginLease` on
  the same account). Tests that still inject the old `pick` / `begin` / `end`
  options keep working: `createLeaseAcquirer` wraps them so each is called
  exactly once behind an idempotent `release`.

- **The admin page is now a real static frontend.** `admin.js` (1849 lines of
  HTML + CSS + inline script in one template literal) becomes `src/admin/`:
  `render.ts` injects the admin token / data directory / price tip into
  `public/index.html`, `routes.ts` serves `/admin/assets/*` (traversal guarded,
  MIME typed), and the browser code is native ES Modules split by concern
  (`core`, `format`, `charts`, `statistics`, `accounts`, `accounts-render`,
  `settings`, `endpoints`, `dialogs`, `app`). No build step, no CDN, no new
  framework. Pure renderers (`format`, `endpoints`, `accounts-render`) are
  DOM-free so the unit suite imports them directly instead of vm-extracting
  script text. Token injection moved from `var TOKEN=…` to
  `window.__WB_ADMIN__={token:…}` with `<` escaped; `?token=` is still scrubbed
  from the address bar. Verified with the admin HTTP tests (token injection,
  asset serving, traversal rejection), a real browser smoke run, and
  `npm pack --dry-run` (all 14 admin assets are inside the published tarball).

### Turn boundary (identity, confirmation and budget)

- **A response binding is now a record, not a bare turn key.** `previous_response_id`
  recovery used to be a `Map<responseId, turnKey>` that never expired, never
  compared session scope, and could be overwritten by a later bind. Bindings now
  carry `{turnKey, scope, parentId, parentVersion, boundAt}`: the first bind wins,
  lookup checks expiry against the turn TTL and compares scope *symmetrically*,
  and `prune`/`clear` drop the index together with the turns. A binding created
  under a session scope can no longer be recovered by a request that omits the
  scope — that was the cheapest way to inherit another conversation's grant.
  The runtime now passes the current `responseId` in, and WebSocket sessions get
  a stable scope (`ws:<client key>`) so a reconnect still resolves its own
  `previous_response_id`; the trace of that choice is in the source comment.
- **One action signature, three separate identities.** `callSignature` used the
  raw JSON bytes, so re-ordered arguments made the *same* action look like a new
  one; two hand-written copies of the same key existed in `decision.ts` and
  `ledger.ts`. All of them now go through `actionSignature` = tool name + NUL +
  `canonical(input)` (key-sorted, `undefined` dropped); `callSignature` survives
  as an alias of the same function. `TurnState.dispatched` used to hold call ids
  *and* signatures in one set — it is split into `dispatchedCallIds` (receipt
  pairing) and `dispatchedActions` (logical actions), and a registered step's id
  now stays stable when the model re-sends its list under different ids.
- **A confirmation is consumed once, and only once, as the authorization it is.**
  The old `dispatchedSigs` set could not answer “should the same action be
  published again after a *new* authorization”, so it answered “already did”
  forever; and `registerChoice` refused to replace a spent choice point, which
  pinned the whole conversation. Consumption records now key on
  `conversationKey | version | slot`, a re-worded confirmation of the *same*
  action keeps its version (so it cannot publish twice) while a genuinely
  different authorization bumps it, and a spent choice point can be replaced.
- **Progress is a receipt that matches a published call, and the budget is not
  refreshed by a new receipt id.** `freshProgressIds` treated any unseen result
  id as progress, so re-running the same action with a fresh id reset the
  no-progress budget for ever. Receipts are now classified as
  `received`/`failed`/`unknown` from structural markers only (never from text:
  a tool result may legitimately contain `ERROR`), matched against the calls the
  bridge actually published, and they advance the *matching* step instead of
  counting. A novel signature refreshes the budget; repeating the same action
  does not. Per step there is at most one no-progress rescue, the Codex grace
  consumes the same turn budget, and cross-request automatic rounds are capped
  by `MAX_AUTO_ROUNDS` (currently **8, an experimental value** — the main plan
  defers the real number to a live baseline, see `SCHEME-B-COMPLETE-PLAN.md` §7).
- **The exhaustion message says what happened.** `blockingMessage` now delivers
  completed steps, the last failure (tool name + step label only — never
  arguments or model text), the remaining steps and how to resume.
- **`continuation` counters cover the publish gate.** `cut/retried/rescued` kept
  their meaning; `withheld` (renamed from a `heldBack` delta that was silently
  dropped), plus `candidate`, `reserved`, `written`, `blocked`, `grace`,
  `receiptMatched` and `progressVerified` are recorded per request on the normal
  finalize path only — a cancelled request counts nothing. Withhold reasons go
  through a fixed allowlist (`other` for anything else) and unknown keys are
  dropped when `pool.json` is reloaded.
- **A status declaration never reaches the client in a live increment.** The
  carrier used to be stripped only from the final body, so when upstream packed
  the declaration and the prose into the same delta the client saw
  `<!--wb-turn …-->` while the terminal output did not (replay R5). The
  declaration module now defines the carrier once and derives both consumers
  from it — the whole-body strip and a per-request stream filter — and the filter
  holds back anything that could still become a declaration: a bare `<` or
  `<!`, a half-written keyword, or an unclosed carrier. A held tail is released
  verbatim on `finish`, because an unclosed declaration is not stripped from the
  final body either. The contract is byte-level and holds on both transports:
  the concatenated SSE/WS increments equal the final `output` text exactly.
- **`WB_CONTINUATION_RETRY=0` now also stops the client-side grace.**
  `end_turn: false` asks the client to re-request inside the same turn, i.e. the
  same automatic continuation moved one layer out; with only the internal rescue
  disabled the switch looked broken, because the turn kept running (replay R8).
  Waiting and duplicate suppression are safety semantics and stay on — the
  switch only removes the extra round.
- **`tool_choice: 'none'` ends the turn instead of continuing it.** The caller
  said this request must not use tools, so neither the truncated-envelope rescue
  nor the pending-steps continuation may run, and the block path no longer hands
  back `end_turn: false`: a grace would re-request on the client and achieve the
  very continuation the request just forbade (replay R6). Waiting, dedup and the
  publish gate are unchanged — they only narrow, so they still apply. The
  decision itself now also returns an empty publish list whenever
  `tool_choice:'none'` and the batch contains calls (including the `denyPhrase`
  and confirmed-choice branches); the codec filter is no longer the only line
  of defense.
- **A plain `length` truncation is a terminal answer, not a cut.** Replay R7 had
  it as `completed` with one published call; a body cut at the output limit is
  not a finished turn, and another round would only rewrite the same half of it.
  It now returns `status: "incomplete"` with
  `incomplete_details.reason: "max_output_tokens"` and publishes nothing, ordered
  ahead of the phrasing tripwire so wording cannot call a truncation "done". The
  reason is only used when the client actually set `max_output_tokens`; otherwise
  the existing `upstream_length_limit` reading stays. A truncated DSML envelope
  keeps its one bounded continuation and still publishes no partial call.
- **An incremental request inherits the conversation key, not the turn.** Sending
  `previous_response_id` with only the new sentence used to hash a fresh
  conversation key out of that sentence, so a choice point registered on the
  parent conversation became invisible and the two transports (full history vs.
  increment) disagreed (replay R4). The request now reads the parent binding
  first — under the same symmetric scope rule as turn recovery — and registers
  and looks up the choice point on the parent conversation. Only the unanswered
  choice point is inherited: turn identity, granted scope and budget stay with
  the new turn, so a new user message still opens a new turn.

### Persistence (schema, shadow write, reservation)

- **The responses SQLite file now has a versioned, replayable schema.** Migrations run
  under one `BEGIN IMMEDIATE` with a per-step `SAVEPOINT`, so a failure mid-way rolls
  back only that step and keeps the ones already applied; every table and index is
  created with `IF NOT EXISTS`, which makes repeated startup idempotent. Two stores
  migrating the same new database concurrently used to fail 4 runs out of 5 on a real
  disk with `database is locked` — the cause was `PRAGMA journal_mode = WAL`, which does
  not honour `busy_timeout`; opening the database now retries on a separate, longer
  startup budget (`max(busyTimeoutMs, 5000)`, jittered and bounded) instead of the
  request-path write timeout.
- **The audit table no longer has a foreign key.** It is append-only diagnostics keyed
  by conversation, not by turn; pointing it at `turn_checkpoint(id)` while writing a
  `conversation_key` was the source of `foreign key mismatch`. An audit trail that is
  cascade-deleted with the rows it describes is not an audit trail. `PRAGMA
  foreign_keys` is now explicitly enabled and `PRAGMA foreign_key_check` runs at
  startup — a database with orphan rows refuses to open instead of serving quietly.
- **Worker replies carry a request id distinct from the record id.** The request
  envelope spread its payload after `id`, so a record id overwrote the envelope id and
  every database-path `get`/`remove` waited the full 2 s timeout and then discarded the
  worker. Replies now use `requestId`, with the old `id` shape still accepted.
- **Optional shadow persistence for turn snapshots, off by default.** It only writes
  when `responsesPersistence` is on *and* the request sets `store: true`; the write is
  queued and never awaited, the queue is bounded (64) and drops with a counter when
  saturated, and failures only warn. The stored projection is nine fields — identity,
  version, state, three FNV-1a digests, budget and time — with no body text, tool
  arguments or raw call signatures. Measured on the deployment disk: **p95 +1.4 ms**,
  about 1.5 KB per request, zero drops at 60 sequential requests.
- **Turn checkpoints and response bindings now have writers.** `saveTurnCheckpoint`
  keeps the version monotonic (a lower version is refused, the same version is an
  idempotent replay), projects `steps` / `wait` / `dispatchedActions` to structure or a
  SHA-256 prefix, and stores the exact `turn_status` beside the legacy `state` mapping
  (`working/waiting/done/blocked` → `working/wait/final/final`). `bindResponse` keeps
  the first binding (same value replays, different value conflicts), leaves the parent
  row untouched, and compares scope symmetrically — the same rule the in-memory ledger
  enforces.
- **Reservation records have a retention policy.** Cleanup deletes only `delivered` or
  `unknown` rows past the window (default 30 minutes, injectable); a `reserved` row is
  never deleted at any age, because dropping an undelivered reservation reopens the
  confirmation slot and would let one authorization execute twice. `reservedBlocked`
  counts those rows, so a stuck reservation stays visible instead of being swept away.
- **Reservation primitives for the future authoritative mode (not wired).**
  `reserveTurnSlot` checks the parent version, arbitrates a shared confirmation slot
  through a unique index, and asserts `changes === 1` on both the insert and the
  version bump; replaying the same `operationId` returns `replayed` without bumping
  the version again; `verifyOperation` answers `applied` / `absent` / `unknown`, and a
  delivery-state column distinguishes `reserved` / `delivered` / `unknown`. Nothing
  calls them yet — see `SCHEME-B-COMPLETE-PLAN.md` §6 S3 for the remaining blockers
  before authoritative recovery may be enabled.
### Performance

- **The pool no longer parses and rewrites `pool.json` on every request.**
  `beginTask` and `endTask` each did one `loadPool()` + one `savePool()`, i.e.
  two full parses and two full rewrites of a ~100 KB file per request (24
  writes / ~2.3 MB per 12-request wave). Reads now go through an in-memory copy
  that is re-parsed only when the disk signature (ino + mtime + size) changes,
  and writes are split in two: configuration and cooldown changes still hit
  disk synchronously, while statistics (`lastUsedAt`, req/token/ms, series
  samples, the round-robin cursor) are coalesced — flushed 500 ms after traffic
  goes quiet, and at most once every 2 s under sustained load. Measured with
  `.wbperf/bench-pool-writes.mjs`: one 12-request wave drops from 24 writes /
  2.34 MB to 1 write / 96 KB, `beginTask` from 1.04 ms to 0.01 ms and
  `endTask` from 1.11 ms to 0.02 ms.
  Coalesced statistics are flushed on `exit` and on `SIGINT`/`SIGTERM`/`SIGHUP`;
  the signal hooks only call `process.exit(0)` when no other handler is
  registered, so Ctrl+C keeps working for embedders.
  When another process rewrites the file (`wb pool`, a second bridge), the
  merge rule is configuration-from-disk and statistics-from-memory: a slot
  change takes effect on the next request without discarding accounting that
  has not been flushed yet.

### Added

- **Completion is now decided by the model, not by a phrase list.** On
  `/v1/responses` the judge no longer reads phrasing at all: a turn that ends
  with no tool call, either right after a tool result or with a short output,
  triggers one probe round. The probe injects `__wb_finish` (a synthetic tool
  the client never sees, declared with a required `summary` so the forced call
  is never empty) and sets `tool_choice: 'required'`, so the model has to
  choose: call a real tool (it was not finished — the turn continues) or call
  the sentinel (it was finished — the call is swallowed and the turn ends).
  `announcesCompletion` and `announcesNextStep` survive only as diagnostic
  comparison fields; `awaiting_confirmation` still short-circuits ahead of
  everything, so a question to the user is never pushed into a tool call.
  The named tool name also has to be added to `prepared.toolNames`: the
  arbitration drops any call whose name the client did not declare, sentinel
  included.
  Measured rather than assumed (`test/live/sentinel-compat.mjs`, 13 real
  requests): WorkBuddy accepts an extra tool and accepts `required`, but
  **rejects a named tool_choice object** with `json: cannot unmarshal object
  into Go struct field Request.tool_choice of type string`. So the flattening
  in `workbuddyToolChoice` is required by the upstream, and "force this exact
  tool" is not available — only "force some call".
- **A condition is not a conclusion.** The completion predicate matched
  `全部通过` inside 「…如果全部通过，就提交这次 Sync 收口。」, decided the turn
  was finished, and skipped the rescue the structural judge would have taken —
  the client then sat idle (observed as `retryReason="completion"` with
  `prevRole="tool"`). `announcesCompletion` now scans every match and ignores
  those sitting in a conditional clause (`如果`/`若`/`一旦`/`假如`/`倘若`/`只要`/
  `除非`/`待`/`等到`), for the strong and weak pattern sets alike. Genuine
  conclusions (「任务全部完成，测试通过。」) still block the rescue.
- **The decision no longer rests on a phrase list alone.** Widening the
  announcement lexicon had become whack-a-mole: 66 verbs, 30 modal words and
  11 rules, and a real 2026-11-28 Codex turn still came back
  `no_announcement`. `/v1/responses` (the protocol codex uses) now also accepts
  a **structural** signal — `prevRole === 'tool'` with zero tool calls in the
  turn — as a cut, reason `turn_cut_structural`. Structure cannot be spelled
  wrong, which is the point. The lexicon is kept as an extra signal, not as the
  gate.
  A forced rescue needs a way out, so this protocol pairs the structural branch
  with two things the other two protocols deliberately do not get: the rescue
  round sets `tool_choice: 'required'` (mapped by `workbuddyToolChoice`, with
  `api-runtime.js` already forcing tools in its probe path), and the retry
  instruction ends with a DONE escape hatch. A reply that is exactly `DONE` is
  stripped before merging and counts as a genuine finish, so a turn that really
  was over costs one extra round and zero unwanted actions.
- **A sequencing adverb after a comma is still an announcement.** The
  un-subjected imperative pattern only fired at a sentence boundary, so a
  real 2026-11-28 stall was judged `no_announcement` and never rescued:
  「拆分补丁的第一段只匹配了函数签名……我改成整段替换，……，再单独创建
  feature-gated 的存储故障测试文件。」 — the announcement sits after a comma.
  The rule now also matches `，再/然后/接着/最后/另外/同时/随后` + adverb + verb,
  deliberately not bare modal words (「，就/会/将」 really can be narration).
  A quiet-answer regression test keeps prose from being dragged in.
- **A turn that is waiting for the user is never treated as a cut.** The
  announcement detector now sits behind a confirmation gate
  (`awaitsConfirmation`): a last sentence that ends in `?`/`？` or contains
  `请确认` / `等你回复` / `是否需要` / `should I` / `would you like` short-circuits
  with `awaiting_confirmation` instead of `turn_cut`. The gate reads
  `lastSentence()`, which splits on sentence terminators only — splitting on
  commas would cut `是否需要` out of
  「发现两个方向，我先确认是否需要改动数据库，再继续。」 and silently disable the
  gate, so a unit test locks that semantic down.
- **A futile rescue no longer claims completion.** When a continuation round
  ran and neither round produced a tool call, `/v1/responses` answers with
  `status: "incomplete"` and `incomplete_details.reason: "turn_cut_exhausted"`
  instead of `completed`. This is protocol honesty rather than a behavioural
  lever: `dsh-llm-pi-ai` derives its stop reason from the presence of a
  tool-call block alone (`lib/index.js:179`), so the client still ends the
  turn — only the record stops lying about why.
- **One redacted diagnostic line per tool-bearing request**
  (`stallDiagnostic`, emitted through `debug`): `proto`, `finishReason`,
  `retryReason`, `visibleBytes`, `callCount`, `prevRole`. No prompt text,
  token counts, or credentials.
- **Turn-cut recovery at the decision layer for `/v1/responses`.** Clients such
  as codex and dsh treat "no tool call in this turn" as "task finished", so a
  model that writes "接下来我会补 Sync 路由" and stops hands control back to the
  user mid-task. The prompt-side nudge (`src/continuation-nudge.js`) had already
  been rewritten three times without effect — a control experiment put a
  verifiable directive in four positions (first system / mid system / trailing
  system / appended to the trailing user) and all four were obeyed, so the
  constraint *was* delivered and the failure is in the client's decision rule,
  not in delivery. The bridge now re-requests on its own when a turn ends with an
  announcement and no tool call: same account, same lease, one extra user message
  (`继续。直接执行下一步，不要再描述计划或复述已经做过的事。`), merged back into
  the same `response` (unique `call_id`, de-duplicated prose prefix, concatenated
  reasoning, summed usage). The predicate is deliberately asymmetric — a false
  "retry" costs one extra request, a false "finish" means the user never gets an
  answer — so the completion side is loose (any completion wording in the tail or
  the last sentence suppresses the retry) and the announcement side is strict
  (an explicit announcement-plus-verb pattern in the last 220 characters). Gated
  by `continuationRetry` (default on) with `WB_CONTINUATION_RETRY=0` as the
  emergency override. Counts land in `pool.series.continuation`
  (`cut`/`retried`/`rescued`); without `rescued/retried` there is no way to tell
  whether the fix works.
- **A cancel that lands during the retry round closes the second upstream
  connection.** `resetRound()` initially left `readerDone` at `true`, so
  `cancelReader()` returned early and the retry round's upstream request stayed
  open until the total timeout (measured: still open after 4 s, versus 6 ms on
  the single-round baseline). Covered by the cancel case in
  `test/api/continuation-retry.test.mjs`.

- **Per-account concurrency is configurable from the CLI and the dashboard.**
  `maxConcurrency` already existed in the schema and in the PATCH route, but
  there was no way to set it without hand-editing `pool.json`, and nothing to
  observe it with. `wb pool concurrency <name> <1-10>`, a "并发 N" button on
  each account card, and `defaultMaxConcurrency` for newly discovered accounts.
  The value is clamped to 1–10 on write; the default is still 1. Upstream allows
  same-account concurrency (measured 1/2/4/6/8 with no 429 and no
  serialization), but 3 is the recommended ceiling: a 429 here can cost hours
  of cooldown.
- **`today.peakInflight` and `today.rateLimited` are recorded per account** and
  shown on the card under the concurrency KPI. Opening up concurrency without
  these two numbers leaves no basis for rolling back.
- **`Retry-After` is honoured and surfaced.** A 429 carrying `Retry-After`,
  `retry-after-ms`, `x-ratelimit-reset` or a reset timestamp in the body now
  produces a cooldown that ends at that moment instead of an exponential guess
  (1 → 2 → 4 … min, 30 min cap, still the fallback). The same deadline goes
  back to the client as `Retry-After` in the error response.

### Added

- **Turn-cut recovery now covers `/v1/chat/completions` and `/v1/messages`, not just
  `/v1/responses`.** The predicate and the retry round were previously wired into the
  Responses runtime only, so a Chat or Anthropic client that hit "announce the next
  step, then stop" still had the turn handed back with no way to recover. Both
  runtimes now share `shouldContinueTurn`: same account, same lease (never
  re-picked — that would mis-bill the pool), one extra round bounded at one retry,
  and the same `cut`/`retried`/`rescued` counters.
  The two runtimes cannot copy the Responses strategy, because neither encoder's
  `finalize()` can emit text that was never streamed. So instead of suppressing the
  second round's live deltas, **both rounds stream normally and the terminal body is
  simply the concatenation of everything already sent** — one text pipeline, no
  strip/merge step, no live-snapshot overwrite. The cost is that a model which
  repeats itself appears twice; the alternative (text in the stream but missing from
  the terminal body) is strictly worse for the client. Verified by asserting that the
  non-streaming terminal text is byte-identical to the concatenated stream deltas, on
  both protocols.
  Timeout budget is a fixed `totalDeadline` re-armed against the remaining time, so
  the retry spends what is left of the original `totalTimeoutMs` instead of getting a
  fresh budget. The first round's reader is explicitly cancelled before the round is
  reset (the same leak fixed earlier on Responses), and `finishGrace` is re-armed on
  the Anthropic side — `clearTimeout` alone left the timer reference non-null and the
  second round would hang until the idle timeout.
  Locked by `test/api/premature-stop-repro.test.mjs` Case 4 (a two-round all-prose
  turn must stop at 2 upstream requests — an unbounded retry would turn one
  conversation into a request storm) and Case 5 (stream/terminal consistency).
- **The turn-cut predicate now recognises how coding agents actually phrase a next
  step.** The announcement table required "announcement word + action verb", but its
  verb list held only write-side verbs (`把`/`改`/`写`/`检查`…) and its modal list
  lacked the adverbs that sit between them. Replaying the 10 announcement-shaped
  turns from a real codex session (`~/.codex/sessions/2026/11/26/rollout-…jsonl`,
  34 assistant messages) against the previous predicate caught **2 of 10** — so 8 of
  10 cuts were never recovered. Three independent gaps:
  `启动`/`停服`/`提交`/`汇总`/`收尾` missing from the verb set (`接下来启动全新实例`,
  `现在精确停服、提交该修正`); `继续`/`开始`/`着手` missing from the first-person modal
  set (`我继续核对代码规模`); and no pattern at all for the subjectless imperative
  (`再核对一次…`, `最后确认…`, `先收尾…`) that coding agents use constantly in long
  turns. All three are covered now.
  The wider table surfaced a **false positive that the old table hid**: `我先核对…，
  避免把目录数量误报成功能完成。` ends on the word `完成`, so the weak completion
  pattern fired and the turn was treated as finished. An explicit "I will now do X"
  now outranks a weak completion word in the same tail — which is the asymmetry the
  predicate already documents (a wrong retry costs one request; a wrong finish means
  the user never gets an answer). The subjectless-imperative pattern is also held to
  real sentence boundaries only (`。！？` or newline, never a comma) so that
  `修好了，共改动 3 个文件，没有遗留问题。` and `接下来你可以在面板查看。` stay quiet.
  Locked by `test/api/premature-stop-repro.test.mjs` Case 1b/1c (10 announcements
  must fire, 11 narration/completion lines must not) and by the existing 11 guard
  cases in `continuation-retry-unit.test.mjs`.
- **A truncated tool-call envelope no longer ends the turn silently.** When the model
  writes a DSML envelope into the content channel and the stream stops mid-invoke,
  `snapshot()` reported `finishReason: 'length'`. The continuation predicate only
  accepts `'stop'` (a `length` turn is not "the model had more to say"), so this —
  the most common way a turn gets cut — was the one cut that could never be
  recovered: the client was told `incomplete`, handed control back, and the user
  had to type "continue" by hand. The truncation is now reported to the predicate
  as a separate `dsmlTruncated` fact, which permits exactly one retry, while the
  outward `length`/`incomplete` contract is unchanged — a half-written argument is
  still not an executable call. Every other guard (retry budget, `tool_choice:
  "none"`, completion wording, existing tool calls) still applies. Covered by a
  unit case and an HTTP case that both fail against the previous predicate.
- **Orphan DSML closing tags no longer reach the visible channel.** Observed live in
  a 2026-11-26 session: 12 assistant messages ended with three literal lines
  (`</｜｜DSML｜｜ parameter>`, `… invoke>`, `… calls>`) rendered to the user as
  output text. The scanner only watched for `CALLS_OPEN` while in text mode, so a
  closing tag that arrived without its opening tag matched nothing and was appended
  verbatim to `visibleText`. `stripOrphanMarkers()` now removes closers (and their
  trailing newline, so the user does not get three blank lines instead of three
  garbage lines) and truncated openers from the visible stream, while the text-mode
  tail reservation covers every marker instead of just `CALLS_OPEN`, so a marker cut
  across two chunks is still held back until it can be classified. Covered by three
  cases in `test/api/dsml.test.mjs`; all three fail against the previous scanner.
- **A model whose catalogue entry simply omits `reasoning` no longer loses the
  client's `reasoning_effort`.** `reasoningDeclaration` collapsed "the upstream
  says this model cannot reason" and "the upstream said nothing about reasoning"
  into the same `form: "none"`, and the resolver deleted the effort for both.
  Nine of the 36 models in the live catalogue (`default`, `glm-4.6`, `glm-5.0`,
  `glm-4.7`, `hunyuan-*`…) fall in the second bucket and accept any effort
  upstream (verified: `null`/`high`/`none`/`xhigh`/`max` all return 200). The
  declaration now carries `known`; only `known: true && form: "none"` drops the
  field, and missing metadata passes the client's value through. `wb_reasoning`
  in `/v1/models` publishes the new `known` flag.
- **Chat and Responses re-resolve the effort after a 401 re-auth.** Only the
  Anthropic runtime re-read the catalogue after switching accounts, so the other
  two paths kept sending the old account's effort. All three now share
  `applyEffortToBody`.
- **A reasoning-history experiment was reverted: it leaked the model's thinking
  into visible output.** `5157f0b` folded Anthropic `thinking` blocks and
  Responses `reasoning` items into assistant messages tagged
  `<prior_reasoning>…</prior_reasoning>`, so the model would not forget what it
  had worked out. The upstream has only a content channel, so that wrapper read
  to the model as "something I said last turn" — it adopted the format and wrote
  its reasoning into visible text, which codex then rendered to the user. Both
  injection paths are gone again: `thinking` / `redacted_thinking` blocks and
  replayed `reasoning` items are dropped. Persisted `reasoning.summary` is still
  preserved for `GET /v1/responses/:id`, but that path never enters upstream
  messages. Losing prior thinking is cheaper than leaking it.
- **The 256 KiB persistence budget is allocated per item instead of sequentially.**
  A 300 KB `apply_patch` used to consume the whole budget, leaving the following
  `function_call.arguments` and assistant message as empty strings — and
  `arguments: ""` is not valid JSON. Every text slot now gets
  `min(bytes, 4 KiB)` first and only the remainder is handed out in order.
  Truncation writes `…[bridge-truncated: N bytes]`, and a truncated
  `function_call.arguments` becomes valid JSON
  `{"_bridge_truncated":true,"bytes":N,"preview":"…"}`.
- **A 429 on a single-account pool no longer triggers a pointless retry.**
  `RETRY_STATUS` includes 429, so the retry loop picked another account — with
  a single account that meant re-selecting the same one and hitting the rate
  limit again. The loop now stops when no other account can serve the request,
  and the 429 passes straight through to the client.

### Changed

- **The continuation nudge applies to coding agents and tool loops, not to every
  request that declares tools.** `continuationNudge: true` now means `auto`:
  inject only when the request is recognised as a coding agent (`originator:
  codex_*`, `x-codex-*` headers, `client_metadata` carrying `x-codex-*`, or
  `user-agent: pi (…)`) or when the history already contains a tool round trip.
  `WB_CONTINUATION_NUDGE=1` forces `always`, `0` forces `off`. Plain Q&A and
  unrelated clients are no longer polluted.
- **Rule 2 of the nudge text no longer bans narration.** It used to forbid
  describing what the model was doing, which made the whole turn opaque: with the
  loop fixed you could no longer tell what the model was working on or why.
  Verified that codex does not treat "explanation + tool call in one turn" as
  completion (2 upstream requests, text shown), so the rule now permits one or
  two sentences of progress explanation and only forbids describing a plan
  without acting on it. Rule 4 no longer overrides the client's approval policy,
  and rule 5 gives repeated patch failures a termination condition.
- **The nudge stays after the last user message.** Moving it to the end of the
  list put a `system` message directly after a tool result, which codex read as
  the start of a new instruction and answered instead of continuing the tool
  loop — the "stops right after a tool call or a progress note" regression.
  `tool_choice: "none"` still suppresses it.
- **Coding-agent detection is deliberately loose.** `auto` mode matched only
  `originator: codex_*` and `user-agent: pi (…)`, so a codex front end that sends
  neither header, on a first turn that has no tool history yet, got no nudge at
  all and fell back to the old "say one sentence and stop" behaviour. Detection
  now also accepts any `user-agent` containing `codex`, the `x-codex-*` headers,
  and — because `/v1/responses` is effectively coding-agent-only — injects for
  Responses requests carrying tools regardless of headers.
- The dashboard gained a "回合续跑约束" switch; the setting previously had no UI at
  all and could only be changed through `PATCH /api/api-compat` or the
  environment.

### Security

- **The admin API is no longer open by default on a non-loopback bind.**
  `adminAllowed` used to return `true` whenever `WB_ADMIN_TOKEN` was unset, so
  `wb http --host 0.0.0.0` exposed `GET/PATCH /api/api-compat` and
  `POST /api/api-compat/keys` to everyone on the same network segment: an
  anonymous peer could disable remote API-key enforcement or mint a usable key.
  The gate is now decided by the bind address — loopback keeps the local
  no-token workflow, and a non-loopback bind without a token refuses to start
  (`ADMIN_TOKEN_REQUIRED`) from both `startHttpServer` and the `wb http` /
  `wb admin` commands instead of printing an advisory. Token comparison is
  length-checked and constant-time.
- **Admin tokens are no longer accepted from the query string on API routes.**
  `?token=` reaches browser history, screenshots and reverse-proxy logs. Only the
  admin page itself accepts it as a first-visit bootstrap and immediately strips
  it with `history.replaceState`; every API request must carry `x-wb-token`.
- **`upstreamBaseUrl` can no longer point at the local host or a private
  network.** That setting decides where `authorization: Bearer <accessToken>`
  goes, so validating only `http`/`https` let a caller redirect the account token
  to their own server. Loopback, RFC1918, CGNAT, link-local (including
  169.254.169.254) and IPv6 ULA/link-local targets are rejected;
  `WB_ALLOW_PRIVATE_UPSTREAM=1` opts a deployment back in, and
  `WB_UPSTREAM_ALLOW_HOSTS=gw.example.com,*.corp.example` pins an allowlist.
- **`upstreamBaseUrl` and `timeoutMs` are actually hot.** The client used to
  capture both at construction, so a saved PATCH reported success and the
  dashboard showed the new value while requests kept going to the old endpoint.
  Both are now read from config per request; an explicitly passed `baseUrl` /
  `timeoutMs` still pins a fixture.

### Fixed

- **The Responses executor settles a lease for every entry point, and the
  legacy `execute({ account })` argument works again.** `execute()` is reachable
  without going through `create()`, and that path used to run a round with no
  lease at all: the pool neither counted the request nor released the slot. Two
  separate defects remained after the first lease rewrite, and both are fixed:
  - *Preparation-stage leak when the caller supplies the lease.* Request
    preparation (and the lease acquisition that depends on it) ran before the
    `try`, so an invalid body — `input must contain at least one message` is the
    easy one to hit — threw outside it and a caller-supplied lease was never
    released. `prepareResponseRequest` and the acquire now sit inside the same
    `try`, and the `catch` settles through `lease?.release(...)`: the lease
    passed in by the caller is settled exactly once on the throw path as well as
    on the normal path.
  - *The legacy `account` argument was silently dropped.* Older callers pass
    `execute({ account })`, which handed the name straight to `begin`/`end`. The
    intermediate lease rewrite stopped reading it, so the caller pinned one
    account and the runtime picked another one (or failed with `POOL_EMPTY`) —
    a silent re-selection is the worse of the two. `account` is back on the
    signature with the documented precedence `lease > account > acquireAccount`;
    `leaseForAccount()` settles through the *injected* `begin`/`end` and keeps
    `release` idempotent, so an explicit account keeps the old
    placeholder-plus-settlement semantics and never writes the default pool.
  - When `acquireAccount()` returns `lease: null` the executor throws
    `POOL_EMPTY` while `lease` is still `null`, so the catch releases nothing on
    a lease that was never acquired.
  `test/api/responses-execute-lease.test.mjs` pins the four paths:
  `已持有租约时准备阶段抛错：错误照旧，租约恰好释放一次`,
  `不传租约且号池为空：抛 POOL_EMPTY，没有任何租约被释放`,
  `execute({ account }) 用该账号开租约：不选号，begin/end 各一次`,
  `lease 与 account 同时传：lease 优先，account 被忽略`.
  Runtime-injected `pick` / `begin` / `end` hooks still go through
  `createLeaseAcquirer`, which calls `begin` once per acquisition and `end` once
  per settlement while keeping `release` idempotent, so a rescue round that
  reuses the lease cannot be billed twice and the legacy hooks stay compatible.
- **Both rounds of the Anthropic two-round probe are booked on the same
  accounting source.** The `tool_use` → `tool_result` probe spends two billed
  upstream requests. The first round acquired through the runtime's
  `acquireAccount`, and that is the *injected* acquirer — a test or an embedder
  that passes `pick` / `begin` / `end` or its own `acquire` is honoured. The
  second round called the module-level `beginLease` instead. Under an injected
  or custom acquirer that meant two accounting sources for one probe, and the
  default pool was additionally charged for an account that does not belong to
  it. The second round now goes through `acquireProbeContinuationLease()`, which
  uses `acquireAccount.forAccount(...)` when it is present.
  `forAccount` is not "pick again": it places the *same* account on hold without
  consulting `pickAccount`, so a continuation cannot be re-routed by concurrency
  or cooldown. Both acquirers provide it — the default one in
  `accounts/lease.ts`, and `createLeaseAcquirer`, which settles only through the
  injected `begin`/`end` and therefore keeps a single source of record.
  The model-catalogue probe was already on `acquireAccount` + `release` on both
  the success and the error path, and is unchanged.
  **A deliberate degradation, and it is not free:** a custom `acquire` written
  before `forAccount` existed is a plain function with no `forAccount`, so the
  probe falls back to the default `beginLease` and writes one `debug` line
  instead of failing a connectivity test. That path still books an extra request
  on the default pool — the account ends up with one placeholder plus one
  settlement there even though the round was actually billed to the custom
  acquirer. `test/api/anthropic-probe-lease.test.mjs` pins both shapes: with
  injected `begin`/`end` the two rounds share one account and the default pool is
  left untouched, while in the degrade case the default pool settles back to
  `inflight: 0` with `today.req === 1` recorded for the account.
- Responses requests no longer fail with `tools[N] type web_search is not
  supported` when the client always declares upstream-hosted tools. Codex
  (`web_search = "live" | "cached"`) and DeepSeek Harness (`web_fetch`) both send
  such declarations. Hosted tool declarations (`web_search*`, `web_fetch`,
  `computer_use*`, `file_search`, `code_interpreter`, `image_generation`, `mcp`,
  `container`) are dropped instead of rejected, and a `tool_choice` naming one of
  them degrades to `auto` instead of failing the turn.
- `wb install --client dsh` resolves `DSH_HOME` when it runs instead of when the
  module loads, so an inherited `DSH_HOME` no longer redirects the write into the
  live profile (the isolated install tests failed with a read-only `EROFS`).
- Cache hits reported by the upstream now reach the account ledger as well: the
  lease result carries `cache_read_input_tokens` / `cache_creation_input_tokens`
  on Anthropic, Chat and Responses, so `pool.json` and the admin dashboard stop
  reporting a permanent 0% hit rate.
- The dashboard now reports decoding speed separately from end-to-end throughput,
  and adds a first-token latency figure. `decodeMs` runs from the first visible
  increment to the end, matching the DeepSeek Harness `decodeTokens / decodeMs`
  definition, while the old figure divides output tokens by the whole request
  wall time (queueing, first byte and a slow client included).
- Anthropic streaming responses report the real `input_tokens` in `message_delta`
  instead of leaving the client on the `message_start` estimate, which was up to
  3.7x too large for a long history and made context-occupancy readouts wrong.
- The dashboard hit rate is clamped to 100%: a source that reports a cached count
  larger than its own input (native Anthropic semantics) can no longer push the
  percentage above 1 or produce a negative fresh-input figure.
- Streaming text that ends inside a possible tool-call marker is no longer
  truncated. The scanner buffers a trailing prefix to avoid mis-parsing, and Chat
  now flushes that tail as a delta instead of dropping it; Responses no longer
  overwrites its authoritative terminal text with the shorter live copy.
- Tool calls the upstream emits inside the reasoning channel are now stripped from
  the reasoning text and executed, on Anthropic, Chat and Responses. Previously
  only the content channel ran through the DSML scanner, so a call written into
  the thinking channel leaked its raw markers to the client and never ran.
  A malformed fragment in the reasoning channel is dropped with a warning instead
  of failing the turn, because reasoning is auxiliary content.

### Added

- `vendor/dsh-session-stats-0.2.1-rc.5/`: a minimal fork of the DeepSeek Harness
  `sessionStats` projection that fixes the displayed `tok/s`. The decode clock
  starts at the first visible delta, and a pure tool-call step delivers its
  arguments as one frame, so such a step contributed its output tokens to a ~0 ms
  denominator: on two real sessions that was 63.4% / 44.5% of all output tokens,
  rendering 527 / 252 tok/s. Those steps no longer enter the decode statistics,
  and three new fields split the provider's count across tool-call frames, visible
  text and reasoning by channel payload share. Every pre-existing field keeps its
  name and meaning; `stateVersion` goes from 1 to 2 so stale checkpoint rows are
  re-folded rather than mixed. Deployment lives in that directory's README.

### Changed

- OpenAI Chat Completions and Responses now normalize `reasoning_effort` against
  the selected model's upstream capability declaration.
- Unknown reasoning effort names return HTTP 400 instead of being silently
  forwarded or transformed into a disabled-thinking request.
- Responses report the actually forwarded reasoning effort instead of `null`.
- Models without reasoning capability do not receive `reasoning_effort`.
- Model listings include a namespaced `wb_reasoning` capability declaration.
- Model listings now publish upstream image support through `input`,
  `input_modalities`, and `architecture.input_modalities`.
- The admin page now distinguishes the OpenAI Base URL from request endpoints and
  shows the model catalogue URL to prevent `/v1/responses/models` misconfiguration.
- The model catalogue is cached for ten minutes per upstream endpoint and account
  UID; `/v1/models?refresh=true` forces a refresh.
- OpenAI Chat and Responses preserve upstream reasoning-token usage details.
- Responses and Chat now hide upstream reasoning text whenever the client
  explicitly requested `none`, matching the behaviour Anthropic already had. An
  omitted effort is not treated as a request to disable thinking.

- Anthropic `thinking` budgets are mapped to model-supported reasoning effort.
- Thinking responses expose upstream reasoning as Anthropic `thinking` blocks and
  report reasoning-token details in streamed and non-streamed usage.

### Known Limitations

- Some upstream models continue reasoning after `none`. When the client
  **explicitly** asks to disable thinking (`reasoning.effort: "none"` on
  Responses, `reasoning_effort: "none"` on Chat, `thinking.type: "disabled"` on
  Anthropic) the proxy suppresses that reasoning text on all three protocols and
  emits one content-free server warning per request. On Chat and Responses a
  request that merely omits the field is not an instruction to disable thinking,
  so its reasoning text is still returned. Anthropic is different: an omitted
  `thinking` field and `thinking.type: "disabled"` are indistinguishable there
  (`src/protocols/anthropic.js:203` only treats `"enabled"` as on), so an omitted
  field suppresses reasoning text as well — matching the protocol default rather
  than returning it.
- Thinking signatures are empty because the upstream does not provide verifiable
  signatures. Strict clients that validate them fall back to plain text rather
  than failing.
- `include: ["reasoning.encrypted_content"]` and `encrypted_content` are not
  supported: the upstream never produces them, so there is nothing to replay.
  Clients relying on encrypted reasoning continuity see the plain-text summary
  instead.
