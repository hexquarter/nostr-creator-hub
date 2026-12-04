// Smoke: sign in with a private key through the real UI.
import { chromium } from "playwright";
import fs from "node:fs";

const ids = JSON.parse(fs.readFileSync(new URL("./identities.json", import.meta.url), "utf8"));
const APP = "http://localhost:8082";

const browser = await chromium.launch();
const ctx = await browser.newContext({
  ignoreHTTPSErrors: true,
  viewport: { width: 1440, height: 900 },
});
const page = await ctx.newPage();
page.on("console", (m) => {
  if (/error/i.test(m.type())) console.log("[console]", m.text().slice(0, 160));
});

await page.goto(APP, { waitUntil: "domcontentloaded" });
await page.waitForTimeout(2500);

// Find a sign-in trigger on the signed-out home page.
const triggers = [
  page.getByRole("button", { name: /sign in|get started/i }),
  page.getByText(/sign in/i).first(),
];
let opened = false;
for (const t of triggers) {
  if (await t.count()) {
    try {
      await t.click({ timeout: 3000 });
      opened = true;
      break;
    } catch {}
  }
}
console.log("auth trigger clicked:", opened);
await page.waitForTimeout(1000);
console.log(
  "dialog visible:",
  await page.getByText(/Welcome back|Create your Crays account/i).count(),
);

// "Other sign-in options" -> "Private key"
const other = page.getByRole("button", { name: /other sign-in options/i });
if (await other.count()) await other.click();
await page.getByRole("button", { name: "Private key", exact: false }).first().click();
await page.waitForTimeout(500);
await page.getByPlaceholder("nsec1…").fill(ids.bolt.nsec);
await page.getByRole("button", { name: "Sign in with private key" }).click();

// Success: the modal closes and the signed-in UI appears.
try {
  await page
    .getByText(/Signed in/i)
    .first()
    .waitFor({ timeout: 12000 });
  console.log("TOAST: signed in");
} catch {
  console.log("no signed-in toast");
}
await page.waitForTimeout(3000);
const body = await page.evaluate(() => document.body.innerText);
console.log("--- body snippet:", body.replace(/\s+/g, " ").slice(0, 500));
await browser.close();
