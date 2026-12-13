# First-party interop protocol

The protocol PiTether and cooperating extensions use to talk to each other.
This folder holds **no extensions** — only the protocol definition
(`protocol.ts`: types + channel constants) and this spec. Extensions that
adopt it are *first-party*: ours to change (today: plan-loop, the
plan-approval extension). Third-party extensions we don't control live in
`../thirdparty/` instead (read-only adapters — see its README).

PiTether's namespace is `pi-tether:` (owner decision; repo `AGENTS.md` and
`README.md` § Interop). Two surfaces:

## 1. Notices — ephemeral toasts (implemented)

Any cooperating extension may post a status notification by sending a custom
session message whose `customType` ends in `-notice` (e.g.
`planloop-notice`):

```typescript
pi.sendMessage(
  {
    customType: "planloop-notice",
    content: text,
    display: true,
    details: { level: "info" | "warning" | "error" },
  },
  { triggerTurn: false },
);
```

The bridge mirrors these to clients as ephemeral `ui_notice` toasts and
strips them from the LLM context and from replay history (canonical
constants: `NOTICE_SUFFIX` / `isNoticeMessage` in `../history.ts`).
Fire-and-forget: no answer comes back.

## 2. Requests — request/response over the shared bus (spec'd)

`protocol.ts` defines the envelopes. The bus (`pi.events`) is fire-and-forget
with no return values, so request/response is correlated by an
**extension-chosen id**:

| Channel            | Direction                          | Payload      |
| ------------------ | ---------------------------------- | ------------ |
| `pi-tether:request`  | extension → bridge                 | `PtRequest`  |
| `pi-tether:response` | bridge → extension (broadcast)     | `PtResponse` |
| `pi-tether:cancel`   | extension → bridge                 | `PtCancel`   |

The extension picks the id — for `ui.confirm` it is the **modal id** — and
listens on `pi-tether:response` for the matching id. Prefix ids with your
extension name (e.g. `"planloop:approve"`) so they stay unique across
extensions; the bus broadcasts to everyone. `v` carries the protocol
version: breaking changes bump it (MAJOR per semver), additive ones don't.

### Reference feature: `ui.confirm`

A confirmation-style modal in the PWA: markdown caption + buttons. The
motivating example is plan-loop: it shows the plan (the markdown string it
already passes as the `plan_approval` tool arg) with **Approve / Reject**
buttons on the phone, so the waiting state shows in both places — today the
web UI is unaware that Pi is waiting for a message.

```
plan-loop                PiTether bridge                     PWA
   |  pi-tether:request      |                                |
   |  { id: "planloop:approve",         |                               |
   |    feature: "ui.confirm",          |                               |
   |    payload: { title,               |                               |
   |      caption, actions:[{id,label,kind}] }                 |
   |                                 |--- wire frame (additive) --->|
   |                                 |  modal: markdown caption     |
   |                                 |  + buttons; user clicks one  |
   |                                 |<--------- action id ---------|
   |  pi-tether:response      |                                |
   |  { id: "planloop:approve", ok: true,                     |
   |    payload: { actionId: "approve" } }                    |
```

Rules:

- The extension specifies the **modal id** (the request `id`) and each
  **button id** (`actions[].id`); PiTether sends back an event carrying the
  **clicked button's id** (`payload.actionId`, `null` when cancelled / timed
  out / refused).
- The client always adds an implicit cancel; `timeoutMs` optionally
  auto-cancels.
- **Fallback:** with no clients connected the bridge keeps the request
  pending and silent (no answer). The extension races its native dialog
  (plan-loop's `ctx.ui.confirm`) against the remote promise, and silence is
  never a signal: whichever side settles first wins — even if the web
  answer arrives minutes later. When the prompt settles, the extension
  emits `pi-tether:cancel` so a resolved approval never leaves a stale
  modal for late joiners. An extension must never treat "no web answer"
  as approval.
- **Survives reconnects:** pending modals are session-scoped, not
  socket-scoped — they are snapshotted to clients that connect or reconnect
  mid-wait (late tab, F5), so the question never disappears when the page
  reloads. A transient disconnect never settles a modal; settling happens on
  answer, cancel, timeout, or session replacement/shutdown.
- **Both places, first answer wins:** when the extension learns the user
  answered somewhere else first (the native terminal dialog won the race),
  it emits on `pi-tether:cancel` with the modal id and the bridge closes
  every client's modal. Conversely, a modal resolved elsewhere (timeout, last
  client gone, session shutdown) is closed on the clients via a
  `ui_confirm_gone` wire frame. A client whose probe for the bridge times out
  (PiTether not loaded) behaves exactly like before the protocol existed.

### Reference feature: `ui.input`

The same envelope for free-text answers: a modal with a textarea, **Send**
and **Cancel** (cancel = "no reason given"). The reference consumer is again
plan-loop, which mirrors the native rejection-feedback prompt so a
phone-only user can type the reason instead of the loop stalling on a
terminal dialog:

```typescript
pi.events.emit(PT_REQUEST_CHANNEL, {
  v: PT_PROTOCOL_VERSION,
  id: "planloop:feedback:tc1",
  feature: "ui.input",
  payload: {
    title: "Plan rejected — what should change?",
    placeholder: "Type a reason (optional)…",
  },
});
// answer: pi-tether:response { id, ok: true, payload: { text } }
// (text null on cancel)
```

Same rules as `ui.confirm`: modal id = request id, first answer wins,
cancel-on-settle, snapshot-on-connect, optional timeouts, same trust model.

## Trust model

The bus has **no sender identity**: any extension can emit on either channel
and forge `from`/`id`. Therefore:

- The bridge treats every request payload as **untrusted**: whitelist
  features, validate shapes, and enforce size caps on `caption`/labels
  before relaying to clients.
- The bridge only answers ids it issued to clients itself; a forged
  `pi-tether:response` from another extension is ignored for those ids.
- `caption` is markdown rendered client-side — the same trust class as agent
  output already shown in the PWA; never interpolate it into anything
  executable.

## Relationship to the wire protocol

`protocol.ts` is the **extension-facing** surface. The **client-facing**
surface is the relay wire protocol (`../wire.ts`, mirrored by the Rust
`protocol/` crate). When the bridge implements relaying, new wire frames are
added **additively** (MINOR per semver) and kept in sync with this folder;
the bus envelope is not sent verbatim over the wire (the wire has its own
envelope and the sealed `ct` payload).

## Status / roadmap

- Notices: implemented (bridge side).
- `ui.confirm`: spec'd here; the bridge → relay → PWA relaying and the modal
  UI are **not implemented yet** (next MINOR).
- `ui.input` (free-text answer, e.g. plan-loop's rejection-feedback prompt):
  implemented on the protocol side (types + relay + PWA modal); plan-loop
  races it against the native input with the same first-answer-wins rule.