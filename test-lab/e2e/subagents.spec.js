// PiTether E2E: the subagents viewer over @tintinweb/pi-subagents — the
// full real path from a mock-LLM `Agent` tool call (which spawns a REAL
// child Pi session) through pi-subagents' lifecycle events on the
// pi.events bus, the bridge's third-party adapter
// (bridge/src/thirdparty/subagents.ts), and out to a real WS client.
//
// This spec is the regression gate when bumping the targeted pi-subagents
// version (docs/thirdparty-extensions.md): 0.27.0 moved persisted subagent
// session files into per-parent subfolders, so the transcript half of the
// test (get_subagent → subagent_transcript) exists specifically to prove
// the adapter still reads the REPORTED sessionFile path under the new
// layout.
//
// Prereq: the LOCAL lab is up with pi-subagents linked (`test-lab/run.sh`
// after `lab-ctl.sh setup`). The test skips when the lab Pi isn't running
// or pi-subagents isn't linked (the containerised CI lab has no lab-ctl.sh).

import { test, expect } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const LAB_ART = join(HERE, "..", ".artifacts");
const PI_PIDFILE = join(LAB_ART, "run", "pi.pid");
const PI_SUBAGENTS_LINK = join(LAB_ART, "pi", "extensions", "pi-subagents");
const relayUrl = `ws://127.0.0.1:${process.env.RELAY_PORT ?? 13075}/ws`;
const labRoom = process.env.LAB_ROOM ?? "default";
const user = process.env.LAB_USER ?? "lab";
const password = process.env.LAB_PASS ?? "labpass";

function labPiRunning() {
  try {
    const pid = Number(readFileSync(PI_PIDFILE, "utf8").trim());
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test.describe("subagents viewer (pi-subagents adapter)", () => {
  test.skip(!labPiRunning(), "local lab Pi not running (test-lab/run.sh up?)");
  test.skip(
    !existsSync(PI_SUBAGENTS_LINK),
    "pi-subagents not linked into the lab agent dir",
  );

  test("bridge mirrors an Agent spawn to a real WS client", async () => {
    const client = await openPlaintextClient();
    try {
      await client.waitForBridge(30_000);

      // Baseline: a snapshot request must answer with the capability
      // signal — `supported: true` only when pi-subagents announced
      // itself (subagents:ready). An empty roster on a fresh lab is fine.
      const before = await client.expectRoster(() => true, 15_000);
      expect(
        before.supported,
        "pi-subagents capability signal (subagents:ready) reached the bridge",
      ).toBe(true);

      // Fire the [AGENT] trigger: the mock LLM emits an Agent tool call,
      // pi-subagents spawns a real general-purpose child (foreground — the
      // call blocks until it settles), the child completes against the
      // mock's default plan, and the lifecycle events flow through the
      // adapter into subagents_list frames.
      client.send({ type: "user_message", text: "spawn an agent [AGENT]" });
      await client.waitForDone(120_000);

      // After the turn settles the child must be in the roster as
      // completed (records stay readable ~10 min after they finish).
      const after = await client.expectRoster(
        (agents) =>
          agents.some((a) => a.type === "general-purpose" && a.status === "completed"),
        30_000,
      );
      expect(after.supported).toBe(true);
      const completed = after.agents.find(
        (a) => a.type === "general-purpose" && a.status === "completed",
      );

      // The 0.27.0 layout-change probe: subagent session files moved into
      // per-parent subfolders. The adapter never computes a path — it
      // reads the reported sessionFile — so the transcript must still
      // arrive, with at least the child's user prompt + reply parsed.
      client.send({ type: "action", action: "get_subagent", id: completed.id });
      const tr = await client.waitForFrame(
        (f) =>
          f.type === "msg" &&
          f.body?.ct?.type === "subagent_transcript" &&
          f.body.ct.id === completed.id,
        15_000,
        "subagent_transcript",
      );
      expect(
        tr.body.ct.entries.length,
        "transcript entries — proves the sessionFile path works under the nested session layout",
      ).toBeGreaterThan(0);
    } finally {
      client.close();
    }
  });
});

// ---- helpers ----

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Minimal plaintext (protocol v1) PiTether client: login, room join, bridge
 * readiness poll, user messages, and a subagents roster matcher. Node's
 * global WebSocket (same dependency-free approach as tasks.spec.js).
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
            device_id: `e2e-subagents-${randomUUID()}`,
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
      waitForFrame,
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
       * Repeatedly request a snapshot (list_subagents) until some
       * `subagents_list` frame satisfies `pred(agents)`. Re-requesting each
       * round makes the assertion deterministic: lifecycle-event broadcasts
       * could be missed mid-window, but a fresh snapshot request always
       * reflects the roster's current state.
       */
      async expectRoster(pred, timeoutMs) {
        const deadline = Date.now() + timeoutMs;
        let last;
        while (Date.now() < deadline) {
          send({ type: "action", action: "list_subagents" });
          await sleep(700);
          for (const f of frames) {
            if (f.type !== "msg") continue;
            const ct = f.body?.ct;
            if (ct?.type !== "subagents_list") continue;
            last = ct;
            if (pred(ct.agents ?? [])) return ct;
          }
        }
        throw new Error(
          `timed out waiting for a subagents_list matching predicate ` +
            `(last seen: ${last ? JSON.stringify(last.agents) : "none"})`,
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