// First-party `ui.input` modal E2E: free-text prompt with Send/Cancel,
// full round trip through the bridge into the lab trigger's log.
//
// Prereq: the lab is up with the lab-modal extension linked.
import { test, expect } from "@playwright/test";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const LOG = join(HERE, "..", ".artifacts", "workdir", "lab-modal-log.jsonl");

const relayUrl = `ws://127.0.0.1:${process.env.RELAY_PORT ?? 13075}/ws`;
const user = process.env.LAB_USER ?? "lab";
const password = process.env.LAB_PASS ?? "labpass";

async function login(page) {
  await page.goto(`/?relay=${encodeURIComponent(relayUrl)}`);
  await page.getByLabel("User").fill(user);
  await page.getByLabel("Password").fill(password);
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

async function freshSession(page) {
  // A previous run may have left a pending modal (session-scoped by design):
  // cancel anything on screen first so it doesn't intercept the New click.
  const stale = page.locator(".confirm-overlay");
  if (await stale.count()) {
    await stale.getByRole("button", { name: "Cancel" }).click();
    await page.waitForTimeout(500);
  }
  await page.getByRole("button", { name: "New" }).click();
  await page.waitForTimeout(1_000);
}

async function sendPrompt(page, text) {
  await page.locator(".composer textarea").fill(text);
  await page.getByRole("button", { name: "Send" }).click();
}

test("ui.input: text modal round-trips with Send and Cancel", async ({ page }) => {
  await login(page);
  await freshSession(page);
  rmSync(LOG, { force: true });

  const overlay = page.locator(".confirm-overlay");
  const field = overlay.locator("textarea");

  // Submit: typed text reaches the extension through the bridge.
  await sendPrompt(page, "/lab-input");
  await expect(overlay).toBeVisible({ timeout: 10_000 });
  await expect(overlay.locator(".confirm-title")).toHaveText(
    "Plan rejected — what should change?",
  );
  await field.fill("make phase 2 shorter");
  await overlay.getByRole("button", { name: "Send" }).click();
  await expect(overlay).toHaveCount(0, { timeout: 10_000 });
  await expect
    .poll(() => (existsSync(LOG) ? readFileSync(LOG, "utf8") : ""), { timeout: 10_000 })
    .toContain('"text":"make phase 2 shorter"');

  // Cancel: null text reaches the extension ("no reason given").
  await sendPrompt(page, "/lab-input");
  await expect(overlay).toBeVisible({ timeout: 10_000 });
  await overlay.getByRole("button", { name: "Cancel" }).click();
  await expect(overlay).toHaveCount(0, { timeout: 10_000 });
  await expect
    .poll(() => (existsSync(LOG) ? readFileSync(LOG, "utf8") : ""), { timeout: 10_000 })
    .toContain('"text":null');
});