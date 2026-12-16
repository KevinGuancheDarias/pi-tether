// PiTether E2E: the read-only tasks panel — the full real path from a
// pi-tasks `TaskCreate`/`TaskUpdate` mutation, through the bridge's file
// store adapter, out to clients, and into the PWA panel.
//
//   Phase 1 (bridge, real WS client): a minimal plaintext (v1) WebSocket
//   client logs into the relay and triggers the mock LLM's [TASKS] /
//   [TASKSDONE] plans. The agent calls pi-tasks' TaskCreate/TaskUpdate, the
//   extension writes its file store (PI_TASKS, forced to an absolute path by
//   the lab because Pi runs --no-session), the bridge adapter polls the file
//   and mirrors it. The client asserts `tasks_list` frames (supported:true,
//   the task present, then task #1 completed) — this is the
//   "tasks_list frames arrive on a real WS client" gate.
//
//   Phase 2 (PWA, browser): the built app logs in, sends [TASKS] through the
//   composer, and opens the 📋 panel. The panel must render the task row
//   (subject, status glyph) and the header counts; a screenshot is captured.
//
// Prereq: the LOCAL lab is up with pi-tasks linked (`test-lab/run.sh` after
// `lab-ctl.sh setup`). Both phases skip when the lab Pi isn't running or
// pi-tasks isn't linked (the containerised CI lab has no lab-ctl.sh).
import { test, expect } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const LAB_ART = join(HERE, "..", ".artifacts");
const PI_PIDFILE = join(LAB_ART, "run", "pi.pid");
const PI_TASKS_LINK = join(LAB_ART, "pi", "extensions", "pi-tasks");
const SHOT_DIR = join(HERE, "test-results");
const relayUrl = `ws://127.0.0.1:${process.env.RELAY_PORT ?? 13075}/ws`;
const labRoom = process.env.LAB_ROOM ?? "default";
const user = process.env.LAB_USER ?? "lab";
const password = process.env.LAB_PASS ?? "labpass";

// The subject the mock LLM's [TASKS] trigger creates.
const E2E_SUBJECT = "E2E: verify the tasks mirror";

function labPiRunning() {
  try {
    const pid = Number(readFileSync(PI_PIDFILE, "utf8").trim());
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const labReady = labPiRunning() && existsSync(PI_TASKS_LINK);

test.describe("tasks panel (pi-tasks mirror)", () => {
  test.skip(!labPiRunning(), "local lab Pi not running (test-lab/run.sh up?)");
  test.skip(!existsSync(PI_TASKS_LINK), "pi-tasks not linked into the lab agent dir");

  test("bridge mirrors TaskCreate/TaskUpdate to a real WS client", async () => {
    const client = await openPlaintextClient();
    try {
      await client.waitForBridge(30_000);

      // Baseline: the highest existing task id (0 on a fresh store). Used
      // to identify the task THIS test creates even when the lab carries
      // leftover tasks from earlier runs (pi-tasks auto-clears completed
      // ones but pending ones persist).
      const before = await client.expectTasks(() => true, 15_000);
      expect(before.supported, "store resolves as supported (file-backed)").toBe(true);
      const preMaxId = before.tasks.reduce((m, t) => Math.max(m, Number(t.id) || 0), 0);

      // Phase A: create a task. The agent's TaskCreate writes the store;
      // the adapter polls it and mirrors. Wait for the turn to settle first
      // (so the next message is a clean turn, not a steer into this one),
      // then wait for a NEW pending task (id above the baseline) so the
      // assertion can't pass off a leftover.
      client.send({ type: "user_message", text: `create an e2e task [TASKS]` });
      await client.waitForDone(60_000);
      const isNew = (t) =>
        t.subject === E2E_SUBJECT && t.status === "pending" && (Number(t.id) || 0) > preMaxId;
      const created = await client.expectTasks((tasks) => tasks.some(isNew), 30_000);
      const newTask = created.tasks.find(isNew);
      expect(newTask, "the task this test created").toBeTruthy();
      const newId = String(newTask.id);

      // Phase B: complete THAT task via a dynamic [TASKSDONE:<id>]. The
      // mirror must flip its status to completed.
      client.send({ type: "user_message", text: `complete it [TASKSDONE:${newId}]` });
      await client.waitForDone(60_000);
      const done = await client.expectTasks(
        (tasks) => tasks.some((t) => t.id === newId && t.status === "completed"),
        30_000,
      );
      expect(done.supported).toBe(true);
    } finally {
      client.close();
    }
  });

  test("PWA renders the tasks panel from the mirror", async ({ page }) => {
    await login(page);

    // The 📋 button appears once the bridge reports a supported store.
    const tasksBtn = page.locator(".composer-row .tasks-btn");
    await expect(tasksBtn).toBeVisible({ timeout: 15_000 });

    // Drive a task through the composer, then open the panel.
    await sendPrompt(page, `create an e2e task [TASKS]`);
    await tasksBtn.click();

    const panel = page.locator(".tasks-modal");
    await expect(panel).toBeVisible({ timeout: 10_000 });
    // The task this test just created must render as a PENDING row (◻) —
    // asserting on a pending row (not just the subject) keeps the test
    // self-contained: it can't pass vacuously off a completed task left
    // behind by the bridge test, and works on a fresh lab too.
    await expect(
      panel
        .locator(".task-row:has(.task-glyph.pending)")
        .filter({ hasText: E2E_SUBJECT })
        .first(),
    ).toBeVisible({ timeout: 20_000 });
    // Header carries the TUI-style count line.
    await expect(panel.locator(".task-header")).toContainText("tasks", {
      timeout: 10_000,
    });
    // A status glyph is present (◻ pending / ◼ in-progress / ✔ completed).
    await expect(panel.locator(".task-glyph").first()).toBeVisible({ timeout: 10_000 });

    mkdirSync(SHOT_DIR, { recursive: true });
    await page.screenshot({ path: join(SHOT_DIR, "tasks-panel.png"), fullPage: true });

    // Read-only: the panel offers no toggle/complete affordance — just Close.
    await expect(panel.getByRole("button", { name: "Close" })).toBeVisible();
  });
});

// ---- helpers ----

async function login(page) {
  await page.goto(`/?relay=${encodeURIComponent(relayUrl)}`);
  await page.getByLabel("User").fill(user);
  await page.getByLabel("Password").fill(password);
  // The relay rate-limits logins (~5/60s per IP), so retry through the window.
  for (let attempt = 0; ; attempt += 1) {
    const loginBtn = page.getByRole("button", { name: "Login" });
    if ((await loginBtn.count()) > 0) {
      await loginBtn.click();
    }
    const ok = await page
      .locator(".dot.ok")
      .waitFor({ state: "visible", timeout: 10_000 })
      .then(() => true)
      .catch(() => false);
    if (ok) break;
    if (attempt >= 6) throw new Error("login failed after retries");
    const errbar = page.locator(".errorbar");
    const errText = (await errbar.count()) > 0 ? (await errbar.textContent()) ?? "" : "";
    await errbar.click().catch(() => {});
    if (errText.includes("rate_limited")) {
      const m = errText.match(/retry in (\d+)s/);
      await page.waitForTimeout(((m ? Number(m[1]) : 5) + 1) * 1_000);
    } else {
      await page.waitForTimeout(2_000);
    }
  }
  await expect(page.locator(".badge.sealed")).toBeVisible({ timeout: 15_000 });
}

async function sendPrompt(page, text) {
  await page.locator(".composer textarea").fill(text);
  await page.getByRole("button", { name: "Send" }).click();
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Minimal plaintext (protocol v1) PiTether client: login, room join, bridge
 * readiness poll, user messages, and a tasks_list matcher. Node's global
 * WebSocket (same dependency-free approach as send-image-gate.spec.js).
 */
function openPlaintextClient() {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(relayUrl);
    /** Every parsed frame (control + msg), in arrival order. */
    const frames = [];
    const waiters = [];
    let loggedIn = false;

    const notify = () => {
      for (let i = waiters.length - 1; i >= 0; i -= 1) {
        if (waiters[i].check()) waiters.splice(i, 1);
      }
    };
    const failWaiters = (err) => {
      for (const w of waiters.splice(0)) w.reject(err);
    };

    ws.onmessage = (ev) => {
      let frame;
      try {
        frame = JSON.parse(
          typeof ev.data === "string" ? ev.data : Buffer.from(ev.data).toString("utf8"),
        );
      } catch {
        return;
      }
      frames.push(frame);
      if (frame.type === "control" && frame.body?.kind === "token" && !loggedIn) {
        loggedIn = true;
        resolve(api);
        return;
      }
      notify();
    };
    const onTransportFail = (err) => {
      if (!loggedIn) reject(err);
      else failWaiters(err);
    };
    ws.onerror = () => onTransportFail(new Error("websocket error connecting to the relay"));
    ws.onclose = () => onTransportFail(new Error("websocket closed"));
    ws.onopen = () => {
      ws.send(
        JSON.stringify({
          type: "control",
          body: {
            kind: "login",
            user,
            password,
            device_id: `e2e-tasks-${randomUUID()}`,
            version: 1,
          },
        }),
      );
    };
    setTimeout(() => {
      if (!loggedIn) reject(new Error(`login timed out — is the lab up? (${relayUrl})`));
    }, 20_000);

    const sendControl = (body) => ws.send(JSON.stringify({ type: "control", body }));
    const send = (ct) =>
      ws.send(JSON.stringify({ type: "msg", body: { to: "bridge", id: randomUUID(), ct } }));

    /** Promise that resolves when `pred` matches a frame arriving from now on. */
    function waitForFrame(pred, timeoutMs, what) {
      return new Promise((res, rej) => {
        const timer = setTimeout(() => rej(new Error(`timed out waiting for ${what}`)), timeoutMs);
        const startIndex = frames.length;
        const check = () => {
          const hit = frames.slice(startIndex).find(pred);
          if (!hit) return false;
          clearTimeout(timer);
          res(hit);
          return true;
        };
        if (!check()) waiters.push({ check, reject: rej });
      });
    }

    const api = {
      ws,
      frames,
      send,
      sendControl,
      /** Poll list_rooms until the lab's bridge is live in `labRoom`. */
      async waitForBridge(timeoutMs) {
        sendControl({ kind: "join_room", room: labRoom });
        const deadline = Date.now() + timeoutMs;
        for (;;) {
          sendControl({ kind: "list_rooms" });
          const listing = await waitForFrame(
            (f) => f.type === "control" && f.body?.kind === "rooms",
            5_000,
            "rooms listing",
          );
          const info = (listing.body.rooms ?? []).find((r) => r.name === labRoom);
          if (info?.has_bridge) return;
          if (Date.now() > deadline) {
            throw new Error(`bridge not live in room ${labRoom} within ${timeoutMs}ms`);
          }
          await sleep(500);
        }
      },
      /** Resolve once an `agent_done` frame arrives (turn settled). */
      async waitForDone(timeoutMs) {
        await waitForFrame(
          (f) => f.type === "msg" && f.body?.ct?.type === "agent_done",
          timeoutMs,
          "agent_done",
        );
      },
      /**
       * Repeatedly request a snapshot (list_tasks) until some `tasks_list`
       * frame satisfies `pred(tasks)`. Re-requesting each round makes the
       * assertion deterministic: the adapter's 500ms poll may lag the tool
       * result, and broadcasts alone could be missed, but a fresh snapshot
       * request always reflects the store's current state.
       */
      async expectTasks(pred, timeoutMs) {
        const deadline = Date.now() + timeoutMs;
        let last;
        while (Date.now() < deadline) {
          send({ type: "action", action: "list_tasks" });
          await sleep(700);
          for (const f of frames) {
            if (f.type !== "msg") continue;
            const ct = f.body?.ct;
            if (ct?.type !== "tasks_list") continue;
            last = ct;
            if (ct.supported && pred(ct.tasks ?? [])) return ct;
          }
        }
        throw new Error(
          `timed out waiting for a supported tasks_list matching predicate ` +
            `(last seen: ${last ? JSON.stringify(last.tasks) : "none"})`,
        );
      },
      close: () => {
        try {
          ws.close();
        } catch {
          /* already gone */
        }
      },
    };
  });
}