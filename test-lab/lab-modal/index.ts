/**
 * Lab-only extension for the PiTether E2E suite: `/lab-modal` emits a
 * first-party `ui.confirm` request and `/lab-input` a `ui.input` request on
 * the pi.events bus (the same protocol plan-loop uses), appending the
 * bridge's answer to a JSONL log in the Pi workdir so tests can assert the
 * full round trip (PWA modal interaction → wire → bridge → bus → back).
 *
 * Never linked outside the test lab (lab-ctl.sh setup links it into the
 * isolated agent dir).
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { appendFileSync } from "node:fs";
import { join } from "node:path";

const PT_REQUEST_CHANNEL = "pi-tether:request";
const PT_RESPONSE_CHANNEL = "pi-tether:response";

/** Same cwd as the lab Pi (lab-ctl runs it in $ART/workdir). */
const LOG = join(process.cwd(), "lab-modal-log.jsonl");

export default function (pi: ExtensionAPI) {
  pi.registerCommand("lab-modal", {
    description: "Lab: emit a pi-tether ui.confirm request (E2E)",
    handler: async (_args, _ctx) => {
      const id = `lab:modal:${Date.now()}`;
      pi.events.on(PT_RESPONSE_CHANNEL, (data) => {
        const res = data as
          | { id?: unknown; ok?: unknown; payload?: { actionId?: unknown } }
          | null;
        if (!res || res.id !== id) return;
        try {
          appendFileSync(
            LOG,
            JSON.stringify({
              id,
              ok: res.ok === true,
              actionId: typeof res.payload?.actionId === "string" ? res.payload.actionId : null,
            }) + "\n",
          );
        } catch {
          /* lab only: never break the session over the log */
        }
      });
      pi.events.emit(PT_REQUEST_CHANNEL, {
        v: 1,
        id,
        feature: "ui.confirm",
        payload: {
          title: "Lab modal",
          caption: "# Lab modal\n\nDoes this survive a refresh?",
          actions: [
            { id: "approve", label: "Yes, approve", kind: "primary" },
            { id: "reject", label: "No, reject", kind: "danger" },
          ],
        },
      });
    },
  });

  pi.registerCommand("lab-input", {
    description: "Lab: emit a pi-tether ui.input request (E2E)",
    handler: async (_args, _ctx) => {
      const id = `lab:input:${Date.now()}`;
      pi.events.on(PT_RESPONSE_CHANNEL, (data) => {
        const res = data as
          | { id?: unknown; ok?: unknown; payload?: { text?: unknown } }
          | null;
        if (!res || res.id !== id) return;
        try {
          appendFileSync(
            LOG,
            JSON.stringify({
              id,
              ok: res.ok === true,
              text: typeof res.payload?.text === "string" ? res.payload.text : null,
            }) + "\n",
          );
        } catch {
          /* lab only: never break the session over the log */
        }
      });
      pi.events.emit(PT_REQUEST_CHANNEL, {
        v: 1,
        id,
        feature: "ui.input",
        payload: {
          title: "Plan rejected — what should change?",
          caption: "# Lab\n\nfeedback round trip?",
          placeholder: "Type a reason…",
        },
      });
    },
  });
}