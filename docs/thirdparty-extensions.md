# Third-party extension targets

PiTether integrates with Pi extensions it does **not** control through
read-only adapters in `bridge/src/thirdparty/` (policy: that folder's
README + `AGENTS.md` § Interop). This file records the **exact versions we
target and test against**, the public surface each adapter consumes, and how
to track upstream updates — the predecessors of this project rotted by
letting their integration assumptions drift silently.

The bridge **never imports** these packages: it has zero runtime dependencies
and a separate module root, so everything rides on documented public surfaces
(bus channels, files). A version below is a *tested target*, not a hard pin —
adapters feature-detect and degrade to `supported: false` when a surface is
missing or changed.

| Extension                 | Targeted version | npm latest (2026-12-17) | Adapter                          |
| ------------------------- | ---------------- | ----------------------- | -------------------------------- |
| `@tintinweb/pi-subagents` | **0.27.0**       | 0.27.0 ✅ tested 2026-12-17 | `bridge/src/thirdparty/subagents.ts` |
| `@tintinweb/pi-tasks`     | **0.9.1**        | 0.9.1 ✅                | `bridge/src/thirdparty/tasks.ts` |

Environment: Pi release 1.9.1 (the bridge loads as an extension inside it;
per `AGENTS.md`, track Pi's own extension-API churn separately — that is the
known rot vector, not these adapters).

## `@tintinweb/pi-subagents` — 0.27.0

Subagent roster + transcripts viewer (`list_subagents` / `get_subagent`
actions, `subagents_list` / `subagent_transcript` frames).

Surface consumed (all over the shared `pi.events` bus; public spec in the
extension's own `docs/rpc.md`):

- Lifecycle events — `subagents:created`, `subagents:started`,
  `subagents:completed`, `subagents:failed`, `subagents:disposed` — each
  carrying the public `SubagentInfo` shape (fields we mirror: `id`, `type`,
  `description`, `status`, `depth`, `parentAgentId`, `workflowId`,
  `startedAt`, `completedAt`, `durationMs`, `toolUses`, `result`, `error`,
  `sessionFile`).
- `subagents:ready` — capability signal (absent extension → `supported: false`).
- `subagents:rpc:list` → `subagents:rpc:list:reply:<id>` — authoritative
  snapshot for clients that connected mid-session (1s timeout, then fallback).
  Since the 2026-12-17 load-order fix it also doubles as the **active
  liveness probe**: a successful reply flips `supported` when the
  `subagents:ready` emit was missed (the bus does not queue, and extension
  load order decides who emits first).
- Transcripts: read directly from each agent's `sessionFile` (a Pi session
  JSONL, persisted by pi-subagents' default `rememberAgents: true`), parsed
  leniently and size-capped.

**Update note:** 0.27.0 became the target on 2026-12-17 after a full lab
E2E pass — `test-lab/e2e/subagents.spec.js` is the regression gate for
version bumps (the lab links pi-subagents into its agent dir and the mock
LLM has an `[AGENT]` trigger that spawns a real foreground child). The
upgrade surfaced one bridge-side bug (a load-order race on the capability
signal; fixed same day — see CHANGELOG under 1.4.0). The nested
subagent-session layout of 0.27.0 is covered by the spec's transcript
assertion: the adapter reads the reported `sessionFile` path and never
computes one.

## `@tintinweb/pi-tasks` — 0.9.1

Read-only tasks panel (`list_tasks` action, `tasks_list` frame; 📋 PWA panel).

Surface consumed — **no bus events exist**; the only external surface is the
file-backed store (source of truth: the extension's `src/types.ts`,
`src/task-store.ts`, `src/task-paths.ts`, `src/tasks-config.ts`):

- **Path resolution** (mirrored by `resolveStorePath`): `PI_TASKS` env
  override (`off` / absolute / relative / named) wins; otherwise merged
  `tasks-config.json` (global `<agentDir>` + project `<cwd>/.pi`, project
  overrides) `taskScope`: `memory` (no file), `session` (default:
  `<cwd>/.pi/tasks/tasks-<sessionId>.json`), `session-global`
  (`<agentDir>/tasks/sessions/<projectKey>/tasks-<sessionId>.json`, workspace
  file wins), `project` (`<cwd>/.pi/tasks/tasks.json`). Session files only
  for file-persisted sessions (`pi --no-session` stays in memory).
- **Write pattern:** every mutation rewrites the file atomically
  (tmp write + `rename`), under a `.lock` sibling; the adapter polls with a
  500 ms stat check (mtimeMs + size + existence).
- **Shape:** `{ nextId: number, tasks: Task[] }` with
  `Task = { id, subject, description, status: pending|in_progress|completed,
  activeForm?, owner?, metadata, blocks: string[], blockedBy: string[],
  createdAt, updatedAt }` (ids are strings; the adapter hardens every field
  and caps sizes).

**Update note:** 0.9.1 is current on npm. Before bumping: diff those four
source files for path/shape changes — the adapter is lenient, but a renamed
field would silently empty the panel.

## Tracking updates

Check for new versions:

```bash
npm view @tintinweb/pi-subagents version
npm view @tintinweb/pi-tasks version
```

When adopting a new version:

1. Read the extension's changelog / RPC docs for surface changes.
2. Update the targeted version in the adapter's module docstring.
3. Re-run the E2E suite (`test-lab/run.sh`, then `test-lab/e2e/`).
4. Bump the table above and add a `CHANGELOG.md` entry.

If an upstream version breaks a surface, the adapter degrades gracefully
(panel/viewer hidden) — file upstream, and per policy do **not** patch the
adapter to demand PiTether-specific behavior; if the capability becomes
critical, implement it first-party in the bridge instead.