# Third-party extension adapters

Adapters for Pi extensions **we don't control** (today: pi-subagents,
pi-tasks).

Policy (owner decision — full text in the repo `AGENTS.md` and `README.md`
§ "Interop"):

- PiTether's own interop namespace is **`pi-tether:`** (first-party, ours to
  change). PiTether **prefers** extensions to integrate by talking to the
  bridge directly on `pi-tether:` channels.
- When a third-party extension doesn't speak `pi-tether:`, we adapt to its
  **public, documented channels** here — read-only and best-effort:
  feature-detect (e.g. `subagents:ready`), degrade gracefully, and tolerate
  the channels changing or disappearing at any time.
- **Never change these adapters to demand PiTether-specific behavior from
  the other extension** — it is outside our control.
- If a third-party capability becomes **critical** to PiTether (e.g. basic
  subagent control), implement the capability **first-party in the bridge**
  instead of deepening the coupling to the third party.

## pi-tasks (`tasks.ts`) — file-backed store mirror

`@tintinweb/pi-tasks` is a **different kind** of third party from
pi-subagents: it emits **no `pi.events` bus channels** and exposes **no read
API** for external consumers. Its only external surface is its JSON task
file, which the extension rewrites **atomically** (tmp write + `rename`) on
every mutation. The adapter therefore can't subscribe to anything — it
**resolves and polls the file** instead.

**Store resolution** (`resolveStorePath`, mirroring pi-tasks' own
`resolveStoreTarget` + `sessionTaskFile`):

1. The `PI_TASKS` env override wins over everything:
   `off` → memory store; an absolute path, a `.`-relative path (resolved
   against the session cwd), or a named store (`~/.pi/tasks/<name>.json`).
2. Otherwise the merged `tasks-config.json` decides the `taskScope` (global
   `<agentDir>/tasks-config.json` overlaid by project
   `<cwd>/.pi/tasks-config.json`):
   - `memory` → no file;
   - `session` (the default) → `<cwd>/.pi/tasks/tasks-<sessionId>.json`;
   - `session-global` → `<agentDir>/tasks/sessions/<projectKey>/tasks-<sessionId>.json`,
     but a workspace file from before the switch still wins;
   - `project` → `<cwd>/.pi/tasks/tasks.json`.
3. Session scopes only resolve when the session is **file-persisted**:
   `pi --no-session` mints a session id but never writes a session file, and
   pi-tasks keeps such a run in memory — the adapter reports `supported:
   false` rather than watching a file that will never appear.

**Graceful degradation** — the adapter is best-effort by design, because
pi-tasks is outside our control and its internals may drift:

- The store file may not exist yet (pi-tasks creates it on the first
  `TaskCreate`); a missing file is an empty list, not an error.
- Parsing is lenient: a truncated / hand-edited / non-JSON file degrades to
  an empty list; records without a usable string id are skipped; unknown
  statuses degrade to `pending`; arrays are coerced. Caps apply (≤500 tasks,
  subject ≤500 / description ≤2000 chars).
- Change detection is a 500 ms `stat` poll (`mtimeMs` + `size` + existence),
  deterministic across pi-tasks' rename-based writes, creations and
  deletions — no `fs.watch` needed in v1.
- When the store resolves to memory (or nothing watchable), the bridge
  reports `supported: false` and the PWA hides the `📋` panel entirely.

**Never demand changes from pi-tasks.** The adapter reads only pi-tasks'
public, documented file layout. We do not ask pi-tasks to emit events, add a
read API, or change its storage format for PiTether's sake. If reading tasks
were ever to become **critical** (e.g. toggling a task from the phone), the
right move per policy is to implement that **first-party in the bridge** —
not to deepen this coupling. (Toggling from the phone is currently out of
scope: pi-tasks has no public write API.)

## Target versions

The exact upstream versions these adapters are tested against, the surface
consumed from each, and the update-tracking checklist live in
`docs/thirdparty-extensions.md` (repo root) — keep that table current when
bumping a target.