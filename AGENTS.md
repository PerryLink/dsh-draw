# AGENTS.md

Standalone DeepSeek Harness plugin repository (`dsh-draw`). Development follows the dsh-plugin-guide skill and the official plugin contract; this file records repo-local decisions.

## Layout

- `src/index.ts` — function-plugin contract (`name`/`inject`/`Config`/`apply`; NO default export — the Loader unwraps `exports.default ?? exports`). Injects `tools`; the transport comes from the optional `dsh-draw/transport` service (test/embedding seam) or the fetch default.
- `src/config.ts` — Schemastery schema + explicit `resolveConfig` (no hidden `?? default` in `run()` paths); cross-field facts the schema cannot see (duplicate engine ids, credential-bearing baseUrls, unknown default engine, bounds) fail the load loudly. Two shipped engine presets (OpenAI Images, Zhipu CogView); user engines default to the OpenAI vocabulary.
- `src/translate.ts` — standard parameter vocabulary (`prompt`/size/count/quality/style/engine) normalized and translated per engine (size maps, quality/style gating, response format).
- `src/router.ts` — `EngineRouter`: ordered chain with engine-override promotion, consecutive-failure cooldown, disabled-engine skipping, per-attempt audit views, and read-only probes. Plain class — plugin-owned state, not a published capability.
- `src/engine.ts` — the OpenAI-compatible images adapter (`POST {baseUrl}/images/generations`, b64_json or URL delivery, structured failure phases `credential`/`request`/`parse`).
- `src/http.ts` — the injectable transport seam: `HttpRequest`/`HttpResponse`/`HttpError`, signal fusion (caller abort + per-call timeout), the fetch default, and `decodeBase64`.
- `src/drawer.ts` — the shared generation path behind the tool body and the card regenerate: normalization, prompt validation, quota checks (generations before engine spend, bytes before attachment storage), routing, durable attachment saves, and the `draw/generated` audit event.
- `src/quota.ts` — per-session quota folded from the durable session log plus the in-memory fallback ledger (the log is the durable source of truth; the ledger keeps the live session exact on hosts that cannot log the event).
- `src/session-events.ts` — `draw/generated` `SessionEventMap` member (declaration merging into `@deepseek-ai/dsh-session/types`; the parent-module augmentation does NOT reach the interface) + append/fold helpers, the gated `commitDrawGenerated`, and the WeakMap-keyed in-memory fallback ledger.
- `src/event-gate.ts` — the adaptive session-event gate: append `draw/generated` only when the host knows the type or honors the `ignorable` envelope (probed at mount on a detached SessionStore, never host persistence); rc.6/rc.7 hosts and the `0.1.2` line (whose `Session.append` third argument is a `SurfaceIntent` for surface events and cannot stamp the `ignorable` marker, failing closed on unknown types at read) fail the probe and commits degrade to the fallback ledger.
- `src/sanitize.ts` — display redaction: URL userinfo passwords, credential query/fragment values, header lines, bearer tokens, JWTs, environment-shaped credentials. Pure; extreme-case tests.
- `src/service.ts` — `DrawService` (`TypertRemoteService`, namespace `draw`): status snapshot, probe, credential set/unset through the official `ctx.credentials` seam, and regenerate (full drawer path). **No `@Remote` method decorators**: the rc.6 typert loader binds the `./typert` manifest invocations to same-named public methods (the dsh-mcp-panel precedent), and decorator syntax breaks the vitest transform pipeline.
- `src/wire.ts` — the wire vocabulary, its zod v4 schemas, and the single invocation-descriptor list shared verbatim by the host `./typert` manifest (`src/typert.host.ts`) and the client Remote contribution (`src/client/remote.ts`).
- `src/client/` — browser half: `$mount` the Remote contribution, register the keyed `tool.call.toolview` result card (key `image_generate`) and the `settings.plugins.tab` entry id `draw`, pure presenters in `present.ts`, inline scoped stylesheet in `styles.ts`, en/zh dictionaries. The `tool.call.toolview` SlotMap member is declared locally because the harness ui-tool package index does not re-export its contract declaration (identical shapes merge when both land). **The card is dispatched by tool name in EVERY stage of the call** (`preparing`/`start`/`result`, each with its own block), so it owes an in-flight row to the stages before `result`: an occupied keyed cell never reaches the owner fallback, which means answering a prepared stage with `undefined` blanks the row instead of restoring the host's generic one. `present.ts` owns the stage vocabulary (`TOOL_CALL_PHASES` / `toolCallPhase` / `presentToolCallPhase`) and fails loudly on a stage outside it.
- `tests/` — vitest; REAL `Context` + `SessionStore`/`Session`/`ToolRuntime` from the `0.1.7-rc.2` peers, scripted transport (injected through the `dsh-draw/transport` seam), a real `AttachmentStore` subclass keeping images in memory, and a fake credential provider. The browser-half component specs are `.tsx` and render through `react-dom/server` (`vitest.config.ts` includes `tests/**/*.spec.{ts,tsx}`).
- `scripts/loader-runner.mjs` re-throws the first `FiberState.FAILED` loader row's error. Under `cordis-plugin-loader` `1.0.6-alpha.1` a rejected row no longer fails `loader.await()` (its body only drains `_initTask || fiber.inertia`; cordis's `Fiber._reload()` catches the error and reports it through `ctx.logger.error`, which a sink-less composition swallows) — measured: without the re-throw `tests/composition.spec.ts`'s unknown-`defaultEngine` negation exited non-zero on the downstream "image_generate tool is missing (registered: )" symptom instead of the cross-field config reason. `DSH_LOADER_RUNNER_NO_RETHROW=1` disables it for re-measurement only.

## Hard rules applied here

- **Credential references only.** Config carries environment-variable names; values resolve per call through `ctx.credentials.resolve` and never enter a log, snapshot, event, or tool result. A baseUrl embedding credentials fails the load.
- **Quota is durable and log-folded.** Both axes fold the `draw/generated` events; the generation axis is checked before engine spend and the byte axis before attachment storage. **The log append is gated** (src/event-gate.ts): an unknown, unmarked event type would make the session refuse to reopen under the rc.6/rc.7 static whitelist (and the `0.1.2-rc.1` line fails closed on unknown types at read), so gated-off commits land in the in-memory fallback ledger — quota stays exact for the live session and resets on restart there. Never bypass the gate with a raw append in plugin paths.
- **Fail loud, fall back deliberately.** Malformed engine responses throw structured `EngineCallError`s; the router walks the chain (credential/auth/parse failures continue, network failures respect cancellation) and a fully exhausted chain returns the complete attempt record.
- **Model-visible ⟺ logged.** The tool's canonical value is the model-visible content; the `draw/generated` audit event carries the accounting facts, and the `presentationMeta` projection exposes the value to the frozen client block.
- **Regenerate = full drawer path.** The card's regenerate goes through quota, routing, durable storage, and the audit event — never a shortcut that would bypass accounting.
- **Read-only panel.** The settings tab reads `draw/status`; the only writes are the credential set/unset calls on the official seam.
- **Sanitized display.** Everything shown to a human passes through `src/sanitize.ts`; secret values never reach a display.

## Commands

`typescript` + `tsdown` are regular `dependencies` (git-channel `prepare` builds with production dependencies alone); `zod` is the only bundled dependency (the wire codecs ride the host and client bundles). `scripts/prepare.mjs` wipes `lib/`, emits `lib/types` (tsc), then bundles `lib/index.js` + `lib/typert.host.js` + `lib/client.js` (tsdown; the browser bundle carries the shell's `window.__ModuleLoader__.load` handshake).

`pnpm run typecheck && pnpm run typecheck:ci && pnpm test && pnpm run build && pnpm run verify:self-contained && pnpm run verify:host-contract && pnpm run verify:artifacts && pnpm pack`. The plain `typecheck` resolves the local harness checkout's fresh type faces through tsconfig `paths`; `typecheck:ci` resolves the npm-published `0.1.7-rc.2` faces (no paths) and is what CI runs — keep both green. `verify:host-contract` is the third ruler, because **both typechecks are blind to the locally-declared `tool.call.toolview` contract** (a local declaration merges into the `SlotMap` interface and becomes the program's authority, so the host's real union is never checked): it reads the host's own `ToolCallPhaseProps` declaration plus the renderer's keyed dispatch and fails loudly on drift. The checkout is a local artifact, so without one it verifies what it can and says so; with one, every check runs.

## Gate

CI (`.github/workflows/ci.yml`) runs `typecheck:ci`, `test`, `test:coverage`, `lint`, `check:readmes`, `build`, `verify:self-contained` and `verify:host-contract`; a red run blocks release.

## Docs

- Five-language READMEs (`README.md`, `README-zh.md`, `README-es.md`, `README-pt.md`, `README-hi.md`) — keep all five in sync; the English file is the source of truth.
- GitHub topics `dsh`, `dsh-plugin`, `deepseek-harness`, `deepseek`, `cordis`, `image-generation`, `openai-images`, `cogview`, `zhipu`, `text-to-image` (mirror `package.json` keywords; the ecosystem's visibility channel is the `dsh-plugin` topic).
- License is Apache-2.0 (`LICENSE` + the package.json `license` field); `THIRD_PARTY_NOTICES.md` documents the bundled and build-time dependencies.

## Release

Tag `v<x.y.z>` and let `.github/workflows/release.yml` gate and publish to npm with provenance; keep `CHANGELOG.md` current and build the GitHub Release from its stamped section.
