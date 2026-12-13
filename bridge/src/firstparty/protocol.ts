/**
 * PiTether first-party interop protocol (the extension-facing surface).
 *
 * This module defines the vocabulary extensions use to talk to the
 * PiTether bridge over Pi's shared `pi.events` bus. It is types +
 * constants ONLY — no runtime behavior. The bridge's relay of these
 * requests to the PWA (and answers back) is implemented additively on
 * top of it; see README.md in this folder for the full spec, the trust
 * model, and the `ui.confirm` reference feature.
 *
 * Channel names are reserved under the `pi-tether:` namespace
 * (owner decision — see the repo AGENTS.md).
 */

/** Protocol version. Bump only on breaking changes (MAJOR per semver). */
export const PT_PROTOCOL_VERSION = 1;

/** Extension → bridge. Payload: {@link PtRequest}. */
export const PT_REQUEST_CHANNEL = "pi-tether:request";

/** Bridge → extension (broadcast on the shared bus). Payload: {@link PtResponse}. */
export const PT_RESPONSE_CHANNEL = "pi-tether:response";

/**
 * Extension → bridge: cancel a pending request — e.g. the user answered
 * somewhere else first (native terminal dialog won the race) and the remote
 * modal should close. Fire-and-forget: the bridge closes the client-side
 * modal (`ui_confirm_gone`) and emits no response.
 */
export const PT_CANCEL_CHANNEL = "pi-tether:cancel";

/** Payload for {@link PT_CANCEL_CHANNEL}. */
export interface PtCancel {
  /** Protocol version (see {@link PT_PROTOCOL_VERSION}). */
  v: number;
  /** The request id to cancel (the modal id). */
  id: string;
}

/** Envelope for a request from an extension to the PiTether bridge. */
export interface PtRequest<P = unknown> {
  /** Protocol version (see {@link PT_PROTOCOL_VERSION}). */
  v: number;
  /**
   * Extension-chosen id for this interaction — for `"ui.confirm"` it is
   * the **modal id**. Must be unique across extensions (prefix with your
   * extension name, e.g. `"planloop:approve"`); echoed back on the
   * response.
   */
  id: string;
  /** Feature discriminator, e.g. `"ui.confirm"`. */
  feature: string;
  /** Feature-specific payload. Treated as untrusted (see README). */
  payload: P;
  /** Advisory sender name. Forgeable — the bus has no sender identity. */
  from?: string;
}

/** Envelope for a response correlated to a {@link PtRequest}. */
export interface PtResponse<P = unknown> {
  /** Protocol version (see {@link PT_PROTOCOL_VERSION}). */
  v: number;
  /** Echoes the request's id. */
  id: string;
  /** Echoes the request's feature. */
  feature: string;
  /** False when the request was refused, cancelled, or timed out. */
  ok: boolean;
  /** Feature-specific result when `ok`. */
  payload?: P;
  /** Human-readable reason when `!ok`. */
  error?: string;
}

/** One button of a {@link UiConfirmPayload}. */
export interface UiConfirmAction {
  /** Stable id reported back in {@link UiConfirmResult.actionId}. */
  id: string;
  /** Button label, e.g. `"Approve plan"`. */
  label: string;
  /** Visual emphasis; the client defaults to `"default"`. */
  kind?: "primary" | "default" | "danger";
}

/**
 * Payload for the `"ui.confirm"` feature: a confirmation-style modal in
 * the PWA with a markdown caption and buttons. Motivating example: a
 * plan-loop extension showing the plan and Approve/Reject on the phone.
 * The modal is identified by the request's `id` (the extension-chosen
 * modal id); each button carries its own `UiConfirmAction.id`, and the
 * response event reports which button id was clicked.
 */
export interface UiConfirmPayload {
  /** Modal heading, e.g. `"Approve plan?"`. */
  title?: string;
  /** Markdown body (the plan text, etc.). Rendered as untrusted content. */
  caption: string;
  /** Buttons to show; the client always offers an implicit cancel. */
  actions: UiConfirmAction[];
  /** Optional auto-cancel after this many milliseconds. */
  timeoutMs?: number;
}

/** Result payload for the `"ui.confirm"` feature. */
export interface UiConfirmResult {
  /** The clicked button's id (one of `UiConfirmAction.id`), or `null` when
   * cancelled / timed out / refused. */
  actionId: string | null;
}

/**
 * Payload for the `"ui.input"` feature: a free-text input modal (e.g.
 * plan-loop's rejection feedback). Same envelope rules as `ui.confirm`;
 * the response carries the typed text or `null` for cancel.
 */
export interface UiInputPayload {
  /** Modal heading, e.g. `"Plan rejected — what should change?"`. */
  title?: string;
  /** Optional markdown caption above the field (e.g. the rejected plan). */
  caption?: string;
  /** Textarea placeholder / field hint. */
  placeholder?: string;
  /** Optional auto-cancel after this many milliseconds. */
  timeoutMs?: number;
}

/** Result payload for the `"ui.input"` feature. */
export interface UiInputResult {
  /** The typed text, or `null` when cancelled / timed out / refused. */
  text: string | null;
}