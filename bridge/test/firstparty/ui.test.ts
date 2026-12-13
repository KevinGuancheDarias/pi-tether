import { test } from "node:test";
import assert from "node:assert/strict";

import {
  UiRelay,
  MAX_CAPTION_CHARS,
  MAX_PLACEHOLDER_CHARS,
  type ConfirmBus,
  type UiRelayDeps,
} from "../../src/firstparty/ui.ts";
import {
  PT_CANCEL_CHANNEL,
  PT_PROTOCOL_VERSION,
  PT_REQUEST_CHANNEL,
  PT_RESPONSE_CHANNEL,
} from "../../src/firstparty/protocol.ts";

/** Tiny in-process event bus stand-in for `pi.events`. */
class FakeBus implements ConfirmBus {
  private handlers = new Map<string, Array<(data: unknown) => void>>();

  on(channel: string, handler: (data: unknown) => void): () => void {
    const list = this.handlers.get(channel) ?? [];
    list.push(handler);
    this.handlers.set(channel, list);
    return () => {
      const current = this.handlers.get(channel) ?? [];
      const i = current.indexOf(handler);
      if (i >= 0) current.splice(i, 1);
    };
  }

  emit(channel: string, data: unknown): void {
    for (const h of [...(this.handlers.get(channel) ?? [])]) h(data);
  }
}

interface FakeTimer {
  fn: () => void;
  ms: number;
}

interface Harness {
  relay: UiRelay;
  bus: FakeBus;
  frames: Array<Record<string, unknown>>;
  responses: Array<Record<string, unknown>>;
  clientCount: { n: number };
  timers: FakeTimer[];
  fireAll(): void;
  request(over?: Record<string, unknown>): void;
}

function setup(clientCount = 2): Harness {
  const bus = new FakeBus();
  const frames: Array<Record<string, unknown>> = [];
  const responses: Array<Record<string, unknown>> = [];
  const count = { n: clientCount };
  const timers: FakeTimer[] = [];
  const deps: UiRelayDeps = {
    clientCount: () => count.n,
    broadcast: (frame) => frames.push(frame as Record<string, unknown>),
    setTimer: (fn, ms) => {
      const t = { fn, ms };
      timers.push(t);
      return { clear: () => timers.splice(timers.indexOf(t), 1) };
    },
  };
  const relay = new UiRelay(deps);
  relay.attach(bus);
  bus.on(PT_RESPONSE_CHANNEL, (d) => responses.push(d as Record<string, unknown>));

  const request = (over: Record<string, unknown> = {}): void => {
    bus.emit(PT_REQUEST_CHANNEL, {
      v: PT_PROTOCOL_VERSION,
      id: "planloop:approve:tc1",
      feature: "ui.confirm",
      payload: {
        title: "Approve plan?",
        caption: "# Plan\n1. step",
        actions: [
          { id: "approve", label: "Yes", kind: "primary" },
          { id: "reject", label: "No" },
        ],
      },
      ...over,
    });
  };

  return {
    relay,
    bus,
    frames,
    responses,
    clientCount: count,
    timers,
    fireAll: () => {
      for (const t of [...timers]) t.fn();
    },
    request,
  };
}

test("happy path: request broadcasts a ui_confirm, result settles it", () => {
  const h = setup();
  h.request();
  assert.equal(h.frames.length, 1);
  assert.deepEqual(h.frames[0], {
    type: "ui_confirm",
    request_id: "planloop:approve:tc1",
    title: "Approve plan?",
    caption: "# Plan\n1. step",
    actions: [
      { id: "approve", label: "Yes", kind: "primary" },
      { id: "reject", label: "No", kind: "default" }, // unknown/missing kind coerces
    ],
  });
  assert.equal(h.responses.length, 0);

  h.relay.handleConfirmResult("planloop:approve:tc1", "approve");
  assert.deepEqual(h.frames[1], { type: "ui_confirm_gone", request_id: "planloop:approve:tc1" });
  assert.equal(h.responses.length, 1);
  assert.deepEqual(h.responses[0], {
    v: PT_PROTOCOL_VERSION,
    id: "planloop:approve:tc1",
    feature: "ui.confirm",
    ok: true,
    payload: { actionId: "approve" },
  });

  // Settled once: a late/duplicate result is a no-op.
  h.relay.handleConfirmResult("planloop:approve:tc1", "reject");
  assert.equal(h.frames.length, 2);
  assert.equal(h.responses.length, 1);

  // Unknown ids are ignored.
  h.relay.handleConfirmResult("nope", "approve");
  assert.equal(h.responses.length, 1);
});

test("pendingFrames: snapshot for clients connecting mid-wait", () => {
  const h = setup();
  h.request();
  const frames = h.relay.pendingFrames();
  assert.equal(frames.length, 1);
  assert.equal(frames[0].type, "ui_confirm");
  assert.equal(
    (frames[0] as { request_id?: string }).request_id,
    "planloop:approve:tc1",
  );
  h.relay.handleConfirmResult("planloop:approve:tc1", "approve");
  assert.equal(h.relay.pendingFrames().length, 0);
});

test("zero clients: stays pending for late joiners (no refusal, no broadcast)", () => {
  const h = setup(0);
  h.request();
  assert.equal(h.frames.length, 0);
  assert.equal(h.responses.length, 0);
  // The snapshot path serves a client that joins later…
  assert.equal(h.relay.pendingFrames().length, 1);
  // …and the request can still be answered normally.
  h.relay.handleConfirmResult("planloop:approve:tc1", "approve");
  assert.equal(h.responses.length, 1);
  assert.equal(h.responses[0].ok, true);
  assert.deepEqual(h.responses[0].payload, { actionId: "approve" });
});

test("validation: bad version / unknown feature / bad payloads are refused", () => {
  const h = setup();
  h.request({ v: 99 });
  assert.equal(h.responses[0].error, "bad_version");

  h.request({ feature: "ui.modal" });
  assert.equal(h.responses[1].error, "unsupported_feature");

  const bad: Array<Record<string, unknown>> = [
    { payload: {} }, // no caption
    { payload: { caption: "" } },
    { payload: { caption: "x".repeat(MAX_CAPTION_CHARS + 1) } },
    { payload: { caption: "c", actions: [] } },
    { payload: { caption: "c", actions: [{ id: "a", label: "A" }, { id: "a", label: "B" }] } }, // dup ids
    { payload: { caption: "c", actions: [{ id: "", label: "A" }] } },
    { payload: { caption: "c", actions: [{ id: "a", label: "" }] } },
    { payload: { caption: "c", actions: "nope" } },
    { payload: { caption: "c", actions: [{ id: "a", label: "A" }], timeoutMs: -5 } },
    { payload: { caption: "c", actions: [{ id: "a", label: "A" }], title: 42 } },
  ];
  for (const over of bad) {
    h.request(over);
  }
  for (const r of h.responses.slice(2)) {
    assert.equal(r.ok, false);
    assert.equal(r.error, "invalid_request");
  }
  assert.equal(h.frames.length, 0);

  // A valid request still goes through after the refusals.
  h.request({ payload: { caption: "ok", actions: [{ id: "go", label: "Go" }] } });
  assert.equal(h.frames.length, 1);
});

test("duplicate request id while pending is refused", () => {
  const h = setup();
  h.request();
  h.request();
  assert.equal(h.frames.length, 1);
  const refusals = h.responses.filter((r) => r.error === "duplicate_request");
  assert.equal(refusals.length, 1);
});

test("timeoutMs: timer settles with actionId null and closes client modals", () => {
  const h = setup();
  h.request({ payload: { caption: "c", actions: [{ id: "a", label: "A" }], timeoutMs: 50 } });
  assert.equal(h.timers.length, 1);
  assert.equal(h.timers[0].ms, 50);
  h.fireAll();
  assert.equal(h.timers.length, 0); // settled: timer cleared
  assert.deepEqual(h.responses[0], {
    v: PT_PROTOCOL_VERSION,
    id: "planloop:approve:tc1",
    feature: "ui.confirm",
    ok: true,
    payload: { actionId: null },
  });
  assert.deepEqual(h.frames[1], { type: "ui_confirm_gone", request_id: "planloop:approve:tc1" });
});

test("cancel channel closes a pending modal (extension won the race elsewhere)", () => {
  const h = setup();
  h.request();
  h.bus.emit(PT_CANCEL_CHANNEL, { v: PT_PROTOCOL_VERSION, id: "planloop:approve:tc1" });
  assert.deepEqual(h.responses[0], {
    v: PT_PROTOCOL_VERSION,
    id: "planloop:approve:tc1",
    feature: "ui.confirm",
    ok: false,
    error: "cancelled",
  });
  assert.deepEqual(h.frames[1], { type: "ui_confirm_gone", request_id: "planloop:approve:tc1" });
  // Malformed cancels are ignored.
  h.bus.emit(PT_CANCEL_CHANNEL, { v: 99, id: "x" });
  h.bus.emit(PT_CANCEL_CHANNEL, "nope");
  assert.equal(h.responses.length, 1);
});

test("reset/dispose: session teardown settles pending and unsubscribes", () => {
  const h = setup();
  h.request();
  h.relay.reset();
  assert.equal(h.responses[0].error, "session_shutdown");
  // Frames so far: ui_confirm + ui_confirm_gone from the reset.
  assert.equal(h.frames.length, 2);
  // Bus is still attached after reset; a fresh request works again.
  h.request();
  assert.equal(h.frames.length, 3);

  // dispose() settles the new pending modal (gone + session_shutdown),
  // then unsubscribes: a later request does nothing.
  h.relay.dispose();
  assert.equal(h.frames.length, 4);
  assert.equal(h.responses.length, 2);
  h.request(); // detached: nothing happens
  assert.equal(h.frames.length, 4);
  assert.equal(h.responses.length, 2);
});

test("ui.input: relays, round-trips, cancel is null text, cross-feature settle ignored", () => {
  const h = setup();
  h.bus.emit(PT_REQUEST_CHANNEL, {
    v: PT_PROTOCOL_VERSION,
    id: "planloop:feedback:tc1",
    feature: "ui.input",
    payload: { title: "Plan rejected — what should change?", placeholder: "Type a reason…" },
  });
  assert.equal(h.frames.length, 1);
  assert.deepEqual(h.frames[0], {
    type: "ui_input",
    request_id: "planloop:feedback:tc1",
    title: "Plan rejected — what should change?",
    placeholder: "Type a reason…",
  });

  h.relay.handleInputResult("planloop:feedback:tc1", "make phase 2 shorter");
  assert.deepEqual(h.frames[1], { type: "ui_input_gone", request_id: "planloop:feedback:tc1" });
  assert.deepEqual(h.responses[0], {
    v: PT_PROTOCOL_VERSION,
    id: "planloop:feedback:tc1",
    feature: "ui.input",
    ok: true,
    payload: { text: "make phase 2 shorter" },
  });

  // A confirm result can never settle an input request, and vice versa.
  h.bus.emit(PT_REQUEST_CHANNEL, {
    v: PT_PROTOCOL_VERSION,
    id: "x2",
    feature: "ui.input",
    payload: { placeholder: "p" },
  });
  h.relay.handleConfirmResult("x2", "approve");
  assert.equal(h.responses.length, 1);
  h.relay.handleInputResult("x2", null); // cancel
  assert.deepEqual(h.responses[1].payload, { text: null });
});

test("ui.input: validation + zero clients stay pending", () => {
  const bad: Array<Record<string, unknown>> = [
    { placeholder: 42 },
    { placeholder: "x".repeat(MAX_PLACEHOLDER_CHARS + 1) },
    { placeholder: "" },
    { title: 42 },
    { timeoutMs: -1 },
    { caption: "x".repeat(MAX_CAPTION_CHARS + 1) },
  ];
  const h = setup();
  for (const over of bad) {
    h.bus.emit(PT_REQUEST_CHANNEL, {
      v: PT_PROTOCOL_VERSION,
      id: "a",
      feature: "ui.input",
      payload: over,
    });
  }
  assert.equal(h.frames.length, 0);
  assert.equal(h.responses.length, bad.length);
  for (const r of h.responses) assert.equal(r.error, "invalid_request");

  // A bare {} payload is valid for input (no required fields).
  h.bus.emit(PT_REQUEST_CHANNEL, {
    v: PT_PROTOCOL_VERSION,
    id: "ok",
    feature: "ui.input",
    payload: {},
  });
  assert.equal(h.frames.length, 1);

  const h0 = setup(0);
  h0.bus.emit(PT_REQUEST_CHANNEL, {
    v: PT_PROTOCOL_VERSION,
    id: "b",
    feature: "ui.input",
    payload: { placeholder: "p" },
  });
  assert.equal(h0.frames.length, 0);
  assert.equal(h0.relay.pendingFrames().length, 1);
});