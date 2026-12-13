/**
 * First-party UI relay: bridges the extension-facing bus protocol
 * (`pi-tether:request` / `pi-tether:response` / `pi-tether:cancel`, see
 * ./protocol.ts) to the client-facing wire frames (`ui_confirm` /
 * `ui_input` + their `_gone` / `_result` counterparts, see ../wire.ts).
 *
 * Two features share the machinery (pending set, snapshot-on-connect,
 * first-answer-wins, timeouts, cancel):
 * - `ui.confirm`: confirmation modal with buttons.
 * - `ui.input`: free-text input modal (with cancel).
 *
 * The bus has no sender identity and payloads are untrusted, so everything
 * arriving here is validated and size-capped before it reaches clients.
 * Pure logic with injected deps (bus, broadcast, client count, timer)
 * so it is unit-testable without a live Pi session or relay.
 */

import {
  PT_CANCEL_CHANNEL,
  PT_PROTOCOL_VERSION,
  PT_REQUEST_CHANNEL,
  PT_RESPONSE_CHANNEL,
  type PtCancel,
  type PtRequest,
} from "./protocol.ts";
import type { AgentMsg, WireConfirmAction } from "../wire.ts";

/** Size caps for untrusted payloads (the bus has no sender identity). */
export const MAX_TITLE_CHARS = 200;
export const MAX_CAPTION_CHARS = 8000;
export const MAX_LABEL_CHARS = 100;
export const MAX_PLACEHOLDER_CHARS = 200;
export const MAX_ACTIONS = 6;
export const MAX_ID_CHARS = 200;
/** Sanity ceiling for `timeout_ms` (24 h). */
export const MAX_TIMEOUT_MS = 24 * 60 * 60 * 1000;

const VALID_KINDS = new Set(["primary", "default", "danger"]);

/** The slice of `pi.events` we use (same shape as the subagents viewer's). */
export interface ConfirmBus {
  on(channel: string, handler: (data: unknown) => void): () => void;
  emit(channel: string, data: unknown): void;
}

export interface UiRelayDeps {
  /** Number of currently connected clients. */
  clientCount(): number;
  /** Broadcast a client-facing wire frame. */
  broadcast(frame: AgentMsg): void;
  /** Timer factory (injectable for tests; defaults to Node globals). */
  setTimer(fn: () => void, ms: number): { clear(): void };
  log?: (level: "info" | "warn" | "error", msg: string) => void;
}

interface Pending {
  feature: string;
  /** The wire frame clients render for this modal (snapshot on connect). */
  frame: AgentMsg;
  /** The frame that closes it client-side when it settles. */
  gone: AgentMsg;
  timer?: { clear(): void };
}

interface ValidatedCommon {
  title?: string;
  timeoutMs?: number;
}

export class UiRelay {
  private bus: ConfirmBus | null = null;
  private unsubs: Array<() => void> = [];
  private pending = new Map<string, Pending>();

  constructor(private readonly deps: UiRelayDeps) {}

  /** Subscribe to the session's bus; re-attaching replaces the old one. */
  attach(bus: ConfirmBus): void {
    for (const un of this.unsubs) un();
    this.unsubs = [
      bus.on(PT_REQUEST_CHANNEL, (data) => this.onRequest(data)),
      bus.on(PT_CANCEL_CHANNEL, (data) => this.onCancel(data)),
    ];
    this.bus = bus;
  }

  /** Session replacement: pending modals belonged to the outgoing session. */
  reset(): void {
    for (const id of [...this.pending.keys()]) {
      this.settle(id, { ok: false, error: "session_shutdown" });
    }
    this.pending.clear();
  }

  /** Full teardown: also unsubscribe from the dying bus. */
  dispose(): void {
    this.reset();
    for (const un of this.unsubs) un();
    this.unsubs = [];
    this.bus = null;
  }

  /**
   * Wire frames for all currently pending modals. Clients that connect or
   * reconnect mid-wait (late join, F5) get them as a snapshot on connect,
   * so the terminal's question is visible on the phone too.
   */
  pendingFrames(): AgentMsg[] {
    return [...this.pending.values()].map((p) => p.frame);
  }

  /** A client answered a confirm modal (`ui_confirm_result` frame). */
  handleConfirmResult(requestId: string, actionId: string | null): void {
    const p = this.pending.get(requestId);
    if (!p || p.feature !== "ui.confirm") return; // unknown, settled, or forged
    this.settle(requestId, { ok: true, payload: { actionId } });
  }

  /** A client answered an input modal (`ui_input_result` frame). */
  handleInputResult(requestId: string, text: string | null): void {
    const p = this.pending.get(requestId);
    if (!p || p.feature !== "ui.input") return;
    this.settle(requestId, { ok: true, payload: { text } });
  }

  private onRequest(data: unknown): void {
    const req = (data ?? null) as Partial<PtRequest> | null;
    if (!req || typeof req !== "object") return this.refuse(null, "ui.confirm", "invalid_request");
    const id = typeof req.id === "string" ? req.id : null;
    const feature = typeof req.feature === "string" ? req.feature : "";
    if (req.v !== PT_PROTOCOL_VERSION) return this.refuse(id, feature, "bad_version");
    if (!id || id.length === 0 || id.length > MAX_ID_CHARS) {
      return this.refuse(id, feature, "invalid_request");
    }
    if (feature !== "ui.confirm" && feature !== "ui.input") {
      return this.refuse(id, feature, "unsupported_feature");
    }
    if (this.pending.has(id)) return this.refuse(id, feature, "duplicate_request");

    const built =
      feature === "ui.confirm" ? this.buildConfirm(id, req.payload) : this.buildInput(id, req.payload);
    if (!built) return this.refuse(id, feature, "invalid_request");
    const { frame, gone, timeoutMs } = built;

    // Zero connected clients is NOT a refusal: the request stays pending so
    // a client that joins later gets the snapshot on connect (the whole
    // point of "open the phone after the prompt appeared"). The requesting
    // extension gets no answer within its probe window and falls back to
    // its native UI; it cancels on settle so a resolved question never
    // leaves a stale modal behind.
    if (this.deps.clientCount() > 0) {
      this.deps.broadcast(frame);
    }
    const entry: Pending = { feature, frame, gone };
    if (timeoutMs !== undefined) {
      entry.timer = this.deps.setTimer(() => {
        // Timeout = implicit cancel: the extension falls back / proceeds
        // with an empty answer, clients close via the gone frame.
        this.settle(id, {
          ok: true,
          payload: feature === "ui.confirm" ? { actionId: null } : { text: null },
        });
      }, timeoutMs);
    }
    this.pending.set(id, entry);
    this.deps.log?.(
      "info",
      `${feature} pending (${this.deps.clientCount()} client(s)): ${id}`,
    );
  }

  private onCancel(data: unknown): void {
    const cancel = (data ?? null) as Partial<PtCancel> | null;
    if (!cancel || cancel.v !== PT_PROTOCOL_VERSION) return;
    if (typeof cancel.id !== "string" || !this.pending.has(cancel.id)) return;
    // The requesting extension won the race elsewhere: close the modal.
    this.settle(cancel.id, { ok: false, error: "cancelled" });
  }

  /** Resolve a pending request: close client modals + answer on the bus. */
  private settle(id: string, resp: { ok: boolean; payload?: unknown; error?: string }): void {
    const entry = this.pending.get(id);
    if (!entry) return;
    this.pending.delete(id);
    entry.timer?.clear();
    this.deps.broadcast(entry.gone);
    this.bus?.emit(PT_RESPONSE_CHANNEL, {
      v: PT_PROTOCOL_VERSION,
      id,
      feature: entry.feature,
      ok: resp.ok,
      ...(resp.payload !== undefined ? { payload: resp.payload } : {}),
      ...(resp.error !== undefined ? { error: resp.error } : {}),
    });
  }

  private refuse(id: string | null, feature: string, error: string): void {
    this.deps.log?.("warn", `${feature || "?"} request refused (${error})`);
    if (!id) return;
    this.bus?.emit(PT_RESPONSE_CHANNEL, {
      v: PT_PROTOCOL_VERSION,
      id,
      feature,
      ok: false,
      error,
    });
  }

  /** Build the confirm frame + gone frame from an untrusted payload. */
  private buildConfirm(
    id: string,
    payload: unknown,
  ): { frame: AgentMsg; gone: AgentMsg; timeoutMs?: number } | null {
    const p = (payload ?? null) as Record<string, unknown> | null;
    if (!p) return null;

    const caption = p.caption;
    if (typeof caption !== "string" || caption.length === 0 || caption.length > MAX_CAPTION_CHARS) {
      return null;
    }
    const common = this.commonFields(p);
    if (!common) return null;

    const rawActions = p.actions;
    if (!Array.isArray(rawActions) || rawActions.length === 0 || rawActions.length > MAX_ACTIONS) {
      return null;
    }
    const actions: WireConfirmAction[] = [];
    const seen = new Set<string>();
    for (const raw of rawActions) {
      const a = (raw ?? null) as Record<string, unknown> | null;
      if (!a) return null;
      const aid = a.id;
      const label = a.label;
      if (
        typeof aid !== "string" ||
        aid.length === 0 ||
        aid.length > MAX_ID_CHARS ||
        typeof label !== "string" ||
        label.length === 0 ||
        label.length > MAX_LABEL_CHARS ||
        seen.has(aid)
      ) {
        return null;
      }
      seen.add(aid);
      const kind =
        typeof a.kind === "string" && VALID_KINDS.has(a.kind) ? a.kind : "default";
      actions.push({ id: aid, label, kind });
    }

    const frame: AgentMsg = {
      type: "ui_confirm",
      request_id: id,
      ...(common.title !== undefined ? { title: common.title } : {}),
      caption,
      actions,
      ...(common.timeoutMs !== undefined ? { timeout_ms: common.timeoutMs } : {}),
    };
    return { frame, gone: { type: "ui_confirm_gone", request_id: id }, timeoutMs: common.timeoutMs };
  }

  /** Build the input frame + gone frame from an untrusted payload. */
  private buildInput(
    id: string,
    payload: unknown,
  ): { frame: AgentMsg; gone: AgentMsg; timeoutMs?: number } | null {
    const p = (payload ?? null) as Record<string, unknown> | null;
    if (!p) return null;
    if (p.caption !== undefined) {
      if (
        typeof p.caption !== "string" ||
        p.caption.length === 0 ||
        p.caption.length > MAX_CAPTION_CHARS
      ) {
        return null;
      }
    }
    const common = this.commonFields(p);
    if (!common) return null;

    let placeholder: string | undefined;
    if (p.placeholder !== undefined) {
      if (
        typeof p.placeholder !== "string" ||
        p.placeholder.length === 0 ||
        p.placeholder.length > MAX_PLACEHOLDER_CHARS
      ) {
        return null;
      }
      placeholder = p.placeholder;
    }

    const frame: AgentMsg = {
      type: "ui_input",
      request_id: id,
      ...(common.title !== undefined ? { title: common.title } : {}),
      ...(typeof p.caption === "string" ? { caption: p.caption } : {}),
      ...(placeholder !== undefined ? { placeholder } : {}),
      ...(common.timeoutMs !== undefined ? { timeout_ms: common.timeoutMs } : {}),
    };
    return { frame, gone: { type: "ui_input_gone", request_id: id }, timeoutMs: common.timeoutMs };
  }

  /** Shared optional fields: title + timeout_ms (strict validation). */
  private commonFields(p: Record<string, unknown>): ValidatedCommon | null {
    let title: string | undefined;
    if (p.title !== undefined) {
      if (typeof p.title !== "string" || p.title.length > MAX_TITLE_CHARS) return null;
      title = p.title;
    }
    let timeoutMs: number | undefined;
    if (p.timeoutMs !== undefined) {
      if (
        typeof p.timeoutMs !== "number" ||
        !Number.isFinite(p.timeoutMs) ||
        p.timeoutMs <= 0 ||
        p.timeoutMs > MAX_TIMEOUT_MS
      ) {
        return null;
      }
      timeoutMs = Math.floor(p.timeoutMs);
    }
    return { ...(title !== undefined ? { title } : {}), ...(timeoutMs !== undefined ? { timeoutMs } : {}) };
  }
}