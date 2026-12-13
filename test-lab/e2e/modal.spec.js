// First-party `ui.confirm` modal E2E (pi-tether protocol): live display,
// survival across F5 and late join (snapshot-on-connect), and the answer
// round trip (PWA click → wire → bridge → pi.events → lab-modal log).
//
// Prereq: the lab is up with the lab-modal extension linked
// (`test-lab/run.sh` after `lab-ctl.sh setup` links it).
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
  // The relay rate-limits logins (~5/60s per IP — a product feature, not a
  // bug), so retry through the window instead of assuming one shot.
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

/** After a reload the saved token resumes the session; wait for the dot. */
async function waitConnected(page) {
  for (let attempt = 0; ; attempt += 1) {
    const ok = await page
      .locator(".dot.ok")
      .waitFor({ state: "visible", timeout: 5_000 })
      .then(() => true)
      .catch(() => false);
    if (ok) return;
    if (attempt >= 4) throw new Error("not connected after reload");
    const loginBtn = page.getByRole("button", { name: "Login" });
    if ((await loginBtn.count()) > 0) {
      await login(page);
      return;
    }
    await page.waitForTimeout(1_000);
  }
}

test("ui.confirm: live, survives F5, survives late join, round-trips", async ({ page, browser }) => {
  await login(page);
  await freshSession(page);
  rmSync(LOG, { force: true });

  const overlay = page.locator(".confirm-overlay");

  // 1. Live display while the socket is alive.
  await sendPrompt(page, "/lab-modal");
  await expect(overlay).toBeVisible({ timeout: 10_000 });
  await expect(overlay.locator(".confirm-title")).toHaveText("Lab modal");
  await expect(overlay).toContainText("Does this survive a refresh?");

  // 2. F5: the pending modal must be re-delivered on reconnect.
  await page.reload();
  await waitConnected(page);
  await expect(overlay).toBeVisible({ timeout: 10_000 });

  // 3. The answer round-trips: click approve → modal closes on the client
  //    and the bridge's bus answer lands in the lab-modal log.
  await overlay.getByRole("button", { name: "Yes, approve" }).click();
  await expect(overlay).toHaveCount(0, { timeout: 10_000 });
  await expect
    .poll(() => (existsSync(LOG) ? readFileSync(LOG, "utf8") : ""), { timeout: 10_000 })
    .toContain('"actionId":"approve"');

  // 4. Late join: a second context logs in while another request is pending;
  //    it gets the snapshot on connect, and its answer closes the first
  //    page's modal (first answer wins).
  await sendPrompt(page, "/lab-modal");
  await expect(overlay).toBeVisible({ timeout: 10_000 });

  const page2 = await browser.newPage();
  await login(page2);
  const overlay2 = page2.locator(".confirm-overlay");
  await expect(overlay2).toBeVisible({ timeout: 10_000 });

  await overlay2.getByRole("button", { name: "No, reject" }).click();
  await expect(overlay2).toHaveCount(0, { timeout: 10_000 });
  await expect(overlay).toHaveCount(0, { timeout: 10_000 });

  // 5. The real-world scenario: the request is made with NO clients
  //    connected, then the webui is opened later — the snapshot must show
  //    the modal, and answering it settles the round trip.
  await sendPrompt(page2, "/lab-modal");
  await expect(overlay2).toBeVisible({ timeout: 10_000 });
  await page.close();
  await page2.close();

  const page3 = await browser.newPage();
  await login(page3);
  const overlay3 = page3.locator(".confirm-overlay");
  await expect(overlay3).toBeVisible({ timeout: 10_000 });
  await overlay3.getByRole("button", { name: "Yes, approve" }).click();
  await expect(overlay3).toHaveCount(0, { timeout: 10_000 });
});