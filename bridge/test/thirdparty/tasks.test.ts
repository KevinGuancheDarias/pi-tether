import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  MAX_DESCRIPTION_CHARS,
  MAX_SUBJECT_CHARS,
  MAX_TASKS,
  TasksWatcher,
  parseTasksFile,
  projectKey,
  resolveStorePath,
  type FileStat,
} from "../../src/thirdparty/tasks.ts";
import type { WireTask } from "../../src/wire.ts";

const AGENT_DIR = "/home/test/.pi/agent";
const CWD = "/home/test/project";

// ---- resolveStorePath: the PI_TASKS env override ----

test("PI_TASKS=off is a memory store (unsupported)", () => {
  const r = resolveStorePath({ agentDir: AGENT_DIR, cwd: CWD, env: { PI_TASKS: "off" } });
  assert.equal(r.supported, false);
  assert.equal(r.path, undefined);
  assert.match(r.reason, /off/);
});

test("PI_TASKS absolute path wins over config", () => {
  const r = resolveStorePath({
    agentDir: AGENT_DIR,
    cwd: CWD,
    env: { PI_TASKS: "/tmp/custom-tasks.json" },
    readConfig: () => ({ taskScope: "memory" }),
  });
  assert.equal(r.supported, true);
  assert.equal(r.path, "/tmp/custom-tasks.json");
});

test("PI_TASKS relative path resolves against cwd", () => {
  const r = resolveStorePath({ agentDir: AGENT_DIR, cwd: CWD, env: { PI_TASKS: "./t.json" } });
  assert.equal(r.supported, true);
  assert.equal(r.path, join(CWD, "t.json"));
  // No cwd yet: cannot resolve (pi-tasks would start in memory).
  const noCwd = resolveStorePath({ agentDir: AGENT_DIR, env: { PI_TASKS: "./t.json" } });
  assert.equal(noCwd.supported, false);
});

test("PI_TASKS named store maps to ~/.pi/tasks/<name>.json", () => {
  const r = resolveStorePath({
    agentDir: AGENT_DIR,
    cwd: CWD,
    env: { PI_TASKS: "sprint-7" },
    home: "/home/test",
  });
  assert.equal(r.supported, true);
  assert.equal(r.path, "/home/test/.pi/tasks/sprint-7.json");
});

test("empty PI_TASKS falls through to config", () => {
  const r = resolveStorePath({
    agentDir: AGENT_DIR,
    cwd: CWD,
    env: { PI_TASKS: "" },
    readConfig: () => ({ taskScope: "project" }),
  });
  assert.equal(r.supported, true);
  assert.equal(r.path, join(CWD, ".pi", "tasks", "tasks.json"));
});

// ---- resolveStorePath: config scopes ----

test("taskScope=memory is unsupported", () => {
  const r = resolveStorePath({
    agentDir: AGENT_DIR,
    cwd: CWD,
    env: {},
    readConfig: () => ({ taskScope: "memory" }),
  });
  assert.equal(r.supported, false);
});

test("default scope is session: <cwd>/.pi/tasks/tasks-<sessionId>.json", () => {
  const r = resolveStorePath({
    agentDir: AGENT_DIR,
    cwd: CWD,
    env: {},
    sessionId: "s-42",
    sessionPersisted: true,
  });
  assert.equal(r.supported, true);
  assert.equal(r.path, join(CWD, ".pi", "tasks", "tasks-s-42.json"));
});

test("session scopes without a persisted session are unsupported", () => {
  // --no-session: pi-tasks mints an id but never writes a file.
  const noPersist = resolveStorePath({
    agentDir: AGENT_DIR,
    cwd: CWD,
    env: {},
    sessionId: "s-42",
    sessionPersisted: false,
  });
  assert.equal(noPersist.supported, false);
  assert.match(noPersist.reason, /not persisted/);
  // No session id at all.
  const noId = resolveStorePath({ agentDir: AGENT_DIR, cwd: CWD, env: {} });
  assert.equal(noId.supported, false);
  // No cwd yet.
  const noCwd = resolveStorePath({ agentDir: AGENT_DIR, env: {}, sessionId: "s-1" });
  assert.equal(noCwd.supported, false);
});

test("session-global prefers the agent-dir tree, workspace file wins if present", () => {
  const base = {
    agentDir: AGENT_DIR,
    cwd: CWD,
    env: {},
    sessionId: "s-7",
    sessionPersisted: true,
    readConfig: () => ({ taskScope: "session-global" as const }),
  };
  const global = resolveStorePath({
    ...base,
    exists: () => false,
  });
  assert.equal(global.path, join(AGENT_DIR, "tasks", "sessions", projectKey(CWD), "tasks-s-7.json"));
  // The workspace encoding mirrors pi's session-log names.
  assert.equal(global.path?.includes(projectKey(CWD)), true);

  const workspaceWins = resolveStorePath({ ...base, exists: () => true });
  assert.equal(workspaceWins.path, join(CWD, ".pi", "tasks", "tasks-s-7.json"));
});

test("project scope is cwd-relative and session-independent", () => {
  const r = resolveStorePath({
    agentDir: AGENT_DIR,
    cwd: CWD,
    env: {},
    readConfig: () => ({ taskScope: "project" }),
  });
  assert.equal(r.supported, true);
  assert.equal(r.path, join(CWD, ".pi", "tasks", "tasks.json"));
  // No session needed.
  const noSession = resolveStorePath({
    agentDir: AGENT_DIR,
    cwd: CWD,
    env: {},
    readConfig: () => ({ taskScope: "project" }),
  });
  assert.equal(noSession.path, r.path);
});

test("project config overrides the global config", () => {
  const r = resolveStorePath({
    agentDir: AGENT_DIR,
    cwd: CWD,
    env: {},
    readConfig: (p) => (p.endsWith(join(CWD, ".pi", "tasks-config.json")) ? { taskScope: "project" } : { taskScope: "session" }),
  });
  assert.equal(r.path, join(CWD, ".pi", "tasks", "tasks.json"));
});

test("unknown taskScope degrades to the session default", () => {
  const r = resolveStorePath({
    agentDir: AGENT_DIR,
    cwd: CWD,
    env: {},
    sessionId: "s-1",
    sessionPersisted: true,
    readConfig: () => ({ taskScope: "banana" }),
  });
  assert.equal(r.path, join(CWD, ".pi", "tasks", "tasks-s-1.json"));
});

// ---- parseTasksFile ----

const storeJson = (tasks: unknown[]): string =>
  JSON.stringify({ nextId: (tasks.length as number) + 1, tasks });

test("parseTasksFile maps records to the wire shape", () => {
  const tasks = parseTasksFile(
    storeJson([
      {
        id: "1",
        subject: "Do the thing",
        description: "with care",
        status: "in_progress",
        activeForm: "Doing the thing",
        owner: "agent",
        metadata: {},
        blocks: [],
        blockedBy: ["2", "3"],
        createdAt: 1,
        updatedAt: 2,
      },
    ]),
  );
  assert.equal(tasks.length, 1);
  assert.deepEqual(tasks[0], {
    id: "1",
    subject: "Do the thing",
    status: "in_progress",
    description: "with care",
    active_form: "Doing the thing",
    blocked_by: ["2", "3"],
  });
});

test("parseTasksFile is lenient about garbage", () => {
  assert.deepEqual(parseTasksFile("not json"), []);
  assert.deepEqual(parseTasksFile(""), []);
  assert.deepEqual(parseTasksFile("[]"), []);
  assert.deepEqual(parseTasksFile(JSON.stringify({ nextId: 1 })), []); // no tasks array
  // Records without a usable id are skipped; duplicates too.
  const tasks = parseTasksFile(
    storeJson([
      { subject: "no id" },
      null,
      42,
      { id: "1", subject: "first" },
      { id: "1", subject: "dupe" },
    ]),
  );
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].subject, "first");
});

test("parseTasksFile hardens statuses and arrays", () => {
  const tasks = parseTasksFile(
    storeJson([
      { id: "1", subject: "weird", status: "DONE", blockedBy: "not-an-array" },
      { id: "2", subject: "mixed", blockedBy: ["a", 5, null, "b"] },
    ]),
  );
  assert.equal(tasks[0].status, "pending"); // unknown status degrades
  assert.deepEqual(tasks[0].blocked_by, []);
  assert.deepEqual(tasks[1].blocked_by, ["a", "b"]); // non-strings filtered
});

test("parseTasksFile applies caps", () => {
  const long = "x".repeat(MAX_SUBJECT_CHARS + 100);
  const tasks = parseTasksFile(
    storeJson([
      {
        id: "1",
        subject: long,
        description: "d".repeat(MAX_DESCRIPTION_CHARS + 100),
        activeForm: long,
      },
    ]),
  );
  assert.equal(tasks[0].subject.length, MAX_SUBJECT_CHARS + 1); // truncated + ellipsis
  assert.ok(tasks[0].subject.endsWith("…"));
  assert.equal(tasks[0].description?.length, MAX_DESCRIPTION_CHARS + 1);
  assert.equal(tasks[0].active_form?.length, MAX_SUBJECT_CHARS + 1);

  const many = Array.from({ length: MAX_TASKS + 50 }, (_, i) => ({
    id: String(i),
    subject: `t${i}`,
  }));
  assert.equal(parseTasksFile(storeJson(many)).length, MAX_TASKS);
});

// ---- TasksWatcher ----

interface WatchFixture {
  dir: string;
  file: string;
  cleanup: () => void;
}

function watchFixture(): WatchFixture {
  const dir = mkdtempSync(join(tmpdir(), "pitether-tasks-"));
  const file = join(dir, "tasks.json");
  return { dir, file, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

const taskFile = (subjects: string[]): string =>
  JSON.stringify({
    nextId: subjects.length + 1,
    tasks: subjects.map((subject, i) => ({
      id: String(i + 1),
      subject,
      description: "",
      status: i === 0 ? "in_progress" : "pending",
      metadata: {},
      blocks: [],
      blockedBy: [],
      createdAt: 0,
      updatedAt: 0,
    })),
  });

test("TasksWatcher mirrors the file and reacts to changes", () => {
  const fx = watchFixture();
  try {
    writeFileSync(fx.file, taskFile(["first task", "second task that is longer"]));
    const snapshots: Array<{ supported: boolean; tasks: WireTask[] }> = [];
    const watcher = new TasksWatcher();
    watcher.start({
      cwd: fx.dir,
      env: { PI_TASKS: fx.file },
      pollMs: 60_000, // the interval must never fire; drive poll() manually
      onChange: (s) => snapshots.push(s),
    });

    // start() reads the initial snapshot immediately.
    assert.equal(watcher.isSupported, true);
    assert.equal(snapshots.length, 1);
    assert.deepEqual(
      snapshots[0].tasks.map((t) => t.subject),
      ["first task", "second task that is longer"],
    );
    assert.equal(snapshots[0].tasks[0].status, "in_progress");

    // No change: poll() is a no-op.
    watcher.poll();
    assert.equal(snapshots.length, 1);

    // pi-tasks rewrites the file atomically (tmp+rename) on mutation.
    writeFileSync(fx.file, taskFile(["first task", "second task that is longer", "third"]));
    watcher.poll();
    assert.equal(snapshots.length, 2);
    assert.equal(snapshots[1].tasks.length, 3);

    // Deletion (pi-tasks removes an emptied session file): empty mirror.
    rmSync(fx.file);
    watcher.poll();
    assert.equal(snapshots.length, 3);
    assert.deepEqual(snapshots[2].tasks, []);
    assert.equal(watcher.isSupported, true, "the store is still configured");

    // reset() wipes everything.
    watcher.reset();
    assert.equal(watcher.isSupported, false);
    assert.deepEqual(watcher.tasksList(), []);
    watcher.stop();
  } finally {
    fx.cleanup();
  }
});

test("TasksWatcher: memory store reports unsupported with an empty list", () => {
  const snapshots: Array<{ supported: boolean; tasks: WireTask[] }> = [];
  const watcher = new TasksWatcher();
  watcher.start({
    cwd: CWD,
    env: { PI_TASKS: "off" },
    pollMs: 60_000,
    onChange: (s) => snapshots.push(s),
  });
  assert.equal(watcher.isSupported, false);
  assert.equal(snapshots.length, 1);
  assert.equal(snapshots[0].supported, false);
  assert.deepEqual(snapshots[0].tasks, []);
  // Polling a file-less store is a no-op.
  watcher.poll();
  assert.equal(snapshots.length, 1);
  watcher.reset();
});

test("TasksWatcher: injected stat drives change detection deterministically", () => {
  const fx = watchFixture();
  try {
    writeFileSync(fx.file, taskFile(["a"]));
    let fake: FileStat | null = { mtimeMs: 100, size: 10 };
    let content = taskFile(["a"]);
    const snapshots: number[] = [];
    const watcher = new TasksWatcher();
    watcher.start({
      cwd: fx.dir,
      env: { PI_TASKS: fx.file },
      pollMs: 60_000,
      stat: () => fake,
      readFile: () => {
        if (!fake) throw new Error("ENOENT"); // mirror the real fs contract
        return content;
      },
      onChange: (s) => snapshots.push(s.tasks.length),
    });
    assert.deepEqual(snapshots, [1]);
    // Same signature: nothing.
    watcher.poll();
    assert.deepEqual(snapshots, [1]);
    // Signature changed: reload through the injected reader.
    content = taskFile(["a", "b"]);
    fake = { mtimeMs: 200, size: 20 };
    watcher.poll();
    assert.deepEqual(snapshots, [1, 2]);
    // File vanished.
    fake = null;
    watcher.poll();
    assert.deepEqual(snapshots, [1, 2, 0]);
    watcher.reset();
  } finally {
    fx.cleanup();
  }
});

test("TasksWatcher: unreadable file degrades to an empty list, not a crash", () => {
  const fx = watchFixture();
  try {
    const snapshots: Array<{ supported: boolean; tasks: WireTask[] }> = [];
    const watcher = new TasksWatcher();
    watcher.start({
      cwd: fx.dir,
      env: { PI_TASKS: fx.file }, // file does not exist yet (first TaskCreate pending)
      pollMs: 60_000,
      onChange: (s) => snapshots.push(s),
    });
    assert.equal(watcher.isSupported, true, "a configured store stays supported");
    assert.deepEqual(snapshots[0].tasks, []);
    // The file appears (pi-tasks writes it on the first mutation).
    writeFileSync(fx.file, taskFile(["now here"]));
    watcher.poll();
    assert.equal(snapshots.length, 2);
    assert.equal(snapshots[1].tasks.length, 1);
    watcher.reset();
  } finally {
    fx.cleanup();
  }
});