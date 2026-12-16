/**
 * Tasks panel: read-only mirror of the session's task list from
 * @tintinweb/pi-tasks (github.com/tintinweb/pi-tasks).
 *
 * THIRD-PARTY ADAPTER: pi-tasks is an extension outside our control. This
 * module only adapts to its public, documented surface — never change it to
 * demand PiTether-specific behavior from the other extension. See
 * `thirdparty/README.md` and AGENTS.md for the policy.
 *
 * pi-tasks emits NO bus events and exposes no read API for external
 * consumers; its only external surface is its JSON task file, which the
 * extension rewrites atomically (tmp write + rename) on every mutation.
 * This module therefore:
 *
 * 1. Resolves the backing file the same way pi-tasks does
 *    (`resolveStoreTarget` in its index.ts): the `PI_TASKS` env override
 *    (off / absolute / relative / named) wins; otherwise the merged
 *    `tasks-config.json` (global `<agentDir>` + project `<cwd>/.pi`,
 *    project overrides) `taskScope` decides: `memory` (no file), `session`
 *    (default: `<cwd>/.pi/tasks/tasks-<sessionId>.json`), `session-global`
 *    (`<agentDir>/tasks/sessions/<projectKey>/tasks-<sessionId>.json`, the
 *    workspace file wins when present), `project`
 *    (`<cwd>/.pi/tasks/tasks.json`). A session file only exists for a
 *    PERSISTED session (`pi --no-session` keeps pi-tasks in memory), so the
 *    session scopes need a session id + session file to resolve.
 * 2. Polls the file with a 500ms stat check (mtimeMs + size + existence —
 *    deterministic across pi-tasks' rename-based writes, creations and
 *    deletions; no fs.watch needed in v1).
 * 3. Parses leniently (a truncated/hand-edited file degrades to an empty
 *    list, never a crash) and applies caps, like pi-tasks' own load
 *    boundary hardens records.
 *
 * Everything is best-effort by design: pi-tasks internals may drift, and a
 * drifted/unresolvable store simply reports `supported: false` (the client
 * hides the panel) instead of breaking the bridge.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

import { getAgentDir } from "@earendil-works/pi-coding-agent";

import type { WireTask } from "../wire.ts";

/** Hard cap on mirrored tasks (pi-tasks has no such cap; a hand-edited
 *  giant file must not flood the wire). */
export const MAX_TASKS = 500;
/** Per-field caps (chars) — generous for subjects, tight enough for frames. */
export const MAX_SUBJECT_CHARS = 500;
export const MAX_DESCRIPTION_CHARS = 2000;
/** Default stat-poll interval (ms). */
export const POLL_INTERVAL_MS = 500;

/** The `taskScope` values pi-tasks knows about. */
export type TaskScope = "memory" | "session" | "session-global" | "project";

/** What `resolveStorePath` decided about the session's task store. */
export interface TasksStoreResolution {
  /** Absolute path of the backing JSON file; absent for memory stores. */
  path?: string;
  /** True when pi-tasks would persist tasks to a file in this session. */
  supported: boolean;
  /** Human-readable why (logs + tests), especially when unsupported. */
  reason: string;
}

/** Injectable environment for `resolveStorePath` (tests + the bridge). */
export interface ResolveDeps {
  cwd?: string;
  /** Session id, only when the session is file-persisted (see below). */
  sessionId?: string;
  /** Whether Pi is persisting the session at all (`pi --no-session`: false).
   *  pi-tasks keys session files off the session FILE, not the id — a
   *  `--no-session` run never writes one. */
  sessionPersisted?: boolean;
  agentDir: string;
  env?: Record<string, string | undefined>;
  /** Lenient JSON config reader; default reads the file (missing → {}). */
  readConfig?: (path: string) => Record<string, unknown>;
  exists?: (path: string) => boolean;
  /** Home directory for named `PI_TASKS` stores (pi-tasks uses ~/.pi/tasks). */
  home?: string;
}

/** pi-tasks' workspace directory name encoding (task-paths.ts projectKey). */
export function projectKey(cwd: string): string {
  return `--${resolve(cwd).replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
}

function defaultReadConfig(path: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf-8"));
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

/**
 * Resolve the session's pi-tasks store, mirroring pi-tasks'
 * `resolveStoreTarget` + `sessionTaskFile`. Pure apart from the injected
 * fs/env accessors — fully unit-testable.
 */
export function resolveStorePath(deps: ResolveDeps): TasksStoreResolution {
  const env = deps.env ?? {};
  const cwd = deps.cwd;
  const readConfig = deps.readConfig ?? defaultReadConfig;
  const exists = deps.exists ?? existsSync;
  const home = deps.home ?? homedir();

  const piTasks = env.PI_TASKS;
  // 1. PI_TASKS env override (wins over everything, config included).
  if (piTasks === "off") {
    return { supported: false, reason: "PI_TASKS=off (memory store)" };
  }
  if (typeof piTasks === "string" && piTasks.startsWith("/")) {
    return { path: piTasks, supported: true, reason: "PI_TASKS absolute path" };
  }
  if (typeof piTasks === "string" && piTasks.startsWith(".")) {
    if (!cwd) return { supported: false, reason: "PI_TASKS relative, no cwd yet" };
    return { path: resolve(cwd, piTasks), supported: true, reason: "PI_TASKS relative path" };
  }
  if (typeof piTasks === "string" && piTasks.length > 0) {
    // Named store: pi-tasks' TaskStore maps names to ~/.pi/tasks/<name>.json.
    return {
      path: join(home, ".pi", "tasks", `${piTasks}.json`),
      supported: true,
      reason: `PI_TASKS named store (${piTasks})`,
    };
  }

  // 2. Config scopes: global defaults merged with project overrides.
  const global = readConfig(join(deps.agentDir, "tasks-config.json"));
  const project = cwd ? readConfig(join(cwd, ".pi", "tasks-config.json")) : {};
  const merged: Record<string, unknown> = { ...global, ...project };
  const rawScope = merged.taskScope;
  const scope: TaskScope =
    rawScope === "memory" ||
    rawScope === "session" ||
    rawScope === "session-global" ||
    rawScope === "project"
      ? rawScope
      : // Unrecognised/missing value: pi-tasks defaults to "session".
        "session";

  if (scope === "memory") {
    return { supported: false, reason: "taskScope=memory (no file)" };
  }
  if (!cwd) {
    return { supported: false, reason: "no cwd yet" };
  }
  if (scope === "session" || scope === "session-global") {
    // Session scopes need a persisted session: pi-tasks mints a session id
    // even under --no-session but deliberately never writes a file for it.
    if (!deps.sessionId || deps.sessionPersisted === false) {
      return { supported: false, reason: "session not persisted (pi --no-session?)" };
    }
    const inWorkspace = join(cwd, ".pi", "tasks", `tasks-${deps.sessionId}.json`);
    if (scope === "session") {
      return { path: inWorkspace, supported: true, reason: "taskScope=session" };
    }
    // session-global: a workspace file from before the switch still wins.
    return exists(inWorkspace)
      ? { path: inWorkspace, supported: true, reason: "taskScope=session-global (workspace file wins)" }
      : {
          path: join(deps.agentDir, "tasks", "sessions", projectKey(cwd), `tasks-${deps.sessionId}.json`),
          supported: true,
          reason: "taskScope=session-global",
        };
  }
  // "project"
  return { path: join(cwd, ".pi", "tasks", "tasks.json"), supported: true, reason: "taskScope=project" };
}

function truncate(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

const STATUSES = new Set(["pending", "in_progress", "completed"]);

/**
 * Parse one pi-tasks store file into wire tasks (pure, exported for tests).
 * Lenient like pi-tasks' own load boundary: a file that is not a JSON
 * object, or has no `tasks` array, yields []; records without a usable
 * string id are skipped; unknown statuses degrade to "pending"; arrays are
 * coerced; caps bite (MAX_TASKS records, subject/description truncation).
 */
export function parseTasksFile(text: string): WireTask[] {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return []; // truncated write or garbage: empty list, never a crash
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) return [];
  const raw = (data as { tasks?: unknown }).tasks;
  if (!Array.isArray(raw)) return [];
  const tasks: WireTask[] = [];
  const seen = new Set<string>();
  for (const record of raw) {
    if (tasks.length >= MAX_TASKS) break;
    if (!record || typeof record !== "object") continue;
    const rec = record as Record<string, unknown>;
    const id = typeof rec.id === "string" ? rec.id : null;
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const subject =
      typeof rec.subject === "string" ? truncate(rec.subject, MAX_SUBJECT_CHARS) : "";
    const status =
      typeof rec.status === "string" && STATUSES.has(rec.status) ? rec.status : "pending";
    const description =
      typeof rec.description === "string"
        ? truncate(rec.description, MAX_DESCRIPTION_CHARS)
        : undefined;
    const activeForm =
      typeof rec.activeForm === "string" ? truncate(rec.activeForm, MAX_SUBJECT_CHARS) : undefined;
    const blockedBy = Array.isArray(rec.blockedBy)
      ? rec.blockedBy.filter((b): b is string => typeof b === "string")
      : [];
    tasks.push({
      id,
      subject,
      status,
      ...(description !== undefined ? { description } : {}),
      ...(activeForm !== undefined ? { active_form: activeForm } : {}),
      blocked_by: blockedBy,
    });
  }
  return tasks;
}

/** Stat signature used for change detection; null when the file is gone. */
export interface FileStat {
  mtimeMs: number;
  size: number;
}

export interface TasksWatcherOptions {
  cwd?: string;
  sessionId?: string;
  /** See `ResolveDeps.sessionPersisted`. */
  sessionPersisted?: boolean;
  /** Override the resolved agent dir (tests); default `getAgentDir()`. */
  agentDir?: string;
  env?: Record<string, string | undefined>;
  pollMs?: number;
  readConfig?: (path: string) => Record<string, unknown>;
  exists?: (path: string) => boolean;
  readFile?: (path: string) => string;
  stat?: (path: string) => FileStat | null;
  home?: string;
  /** Fired (coalesce in the caller) whenever the mirrored list changed. */
  onChange?: (snapshot: { supported: boolean; tasks: WireTask[] }) => void;
  log?: (level: "info" | "warn" | "error", msg: string) => void;
}

function defaultAgentDir(): string {
  try {
    return getAgentDir();
  } catch {
    return join(homedir(), ".pi", "agent");
  }
}

function defaultStat(path: string): FileStat | null {
  try {
    const st = statSync(path);
    return { mtimeMs: st.mtimeMs, size: st.size };
  } catch {
    return null;
  }
}

/**
 * Watches the session's pi-tasks store file and mirrors its task list.
 * Module lifecycle in the bridge: `start()` on every owning `session_start`
 * (the store path is session-scoped), `reset()` on session replacement /
 * shutdown. `stop()` halts polling but keeps the last snapshot.
 */
export class TasksWatcher {
  private resolution: TasksStoreResolution = { supported: false, reason: "not started" };
  private tasks: WireTask[] = [];
  private timer: ReturnType<typeof setInterval> | null = null;
  private lastSig: string | null = null;
  private opts: TasksWatcherOptions = {};

  /** Resolve + start polling. Replaces any previous attachment. */
  start(opts: TasksWatcherOptions): void {
    this.stop();
    this.opts = opts;
    this.resolution = resolveStorePath({
      cwd: opts.cwd,
      sessionId: opts.sessionId,
      sessionPersisted: opts.sessionPersisted,
      agentDir: opts.agentDir ?? defaultAgentDir(),
      env: opts.env ?? process.env,
      readConfig: opts.readConfig,
      exists: opts.exists,
      home: opts.home,
    });
    this.tasks = [];
    this.lastSig = null;
    if (!this.resolution.supported || !this.resolution.path) {
      // Memory store (or nothing to watch yet): report the unsupported
      // snapshot once so clients drop any stale list.
      this.notify();
      return;
    }
    this.reload();
    const pollMs = opts.pollMs ?? POLL_INTERVAL_MS;
    this.timer = setInterval(() => this.poll(), pollMs);
    // Never hold a test process (or a graceful Pi shutdown) open.
    this.timer.unref?.();
  }

  /** Halt polling; the last snapshot stays readable. */
  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /** Halt polling AND wipe the snapshot (session replacement/shutdown). */
  reset(): void {
    this.stop();
    this.resolution = { supported: false, reason: "reset" };
    this.tasks = [];
    this.lastSig = null;
    this.opts = {};
  }

  get isSupported(): boolean {
    return this.resolution.supported;
  }

  /** Why the store resolved the way it did (logs/tests). */
  get reason(): string {
    return this.resolution.reason;
  }

  /** Snapshot of the mirrored list (insertion order from the file). */
  tasksList(): WireTask[] {
    return this.tasks.slice();
  }

  snapshot(): { supported: boolean; tasks: WireTask[] } {
    return { supported: this.resolution.supported, tasks: this.tasksList() };
  }

  /**
   * One change-detection pass: stat the file, reload + notify when its
   * signature changed. The interval calls this; tests call it directly
   * (deterministic, no sleeps).
   */
  poll(): void {
    const path = this.resolution.path;
    if (!path) return;
    const stat = this.opts.stat ?? defaultStat;
    const st = stat(path);
    const sig = st ? `${st.mtimeMs}:${st.size}` : "missing";
    if (sig === this.lastSig) return;
    this.lastSig = sig;
    this.reload();
  }

  /** Read + parse the file (missing/unreadable → empty list). */
  private reload(): void {
    const path = this.resolution.path;
    if (!path) return;
    const readFile = this.opts.readFile ?? ((p: string) => readFileSync(p, "utf-8"));
    let text = "";
    try {
      text = readFile(path);
    } catch {
      // Missing file: pi-tasks creates it on the first TaskCreate — an
      // empty list is the correct mirror, not an error.
      text = "";
    }
    this.tasks = parseTasksFile(text);
    this.lastSig = this.signature();
    this.notify();
  }

  private signature(): string {
    const path = this.resolution.path;
    if (!path) return "none";
    const stat = this.opts.stat ?? defaultStat;
    const st = stat(path);
    return st ? `${st.mtimeMs}:${st.size}` : "missing";
  }

  private notify(): void {
    try {
      this.opts.onChange?.(this.snapshot());
    } catch (err) {
      this.opts.log?.("warn", `tasks broadcast failed: ${String(err)}`);
    }
  }
}