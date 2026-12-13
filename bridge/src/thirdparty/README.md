# Third-party extension adapters

Adapters for Pi extensions **we don't control** (today: pi-subagents).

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