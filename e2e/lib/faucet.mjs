// Fund a regtest address through the Lightspark faucet web page (reCAPTCHA v3
// runs invisibly in the real browser session). Logs the GraphQL exchange.
import { chromium } from "playwright";
import fs from "node:fs";

const [address, amountSats] = process.argv.slice(2);
if (!address || !amountSats) {
  console.error("usage: node faucet.mjs <bcrt1...|sparkrt1...> <sats>");
  process.exit(1);
}

const browser = await chromium.launch({
  headless: true,
  args: ["--disable-blink-features=AutomationControlled"],
});
const page = await browser.newPage({
  userAgent:
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36",
  viewport: { width: 1440, height: 900 },
  locale: "en-US",
});
page.on("console", (m) => {
  const t = m.text();
  if (/error|captcha|faucet/i.test(t)) console.log("[console]", t.slice(0, 200));
});
let gqlResp = "";
page.on("response", async (r) => {
  if (r.url().includes("graphql") && r.request().method() === "POST") {
    try {
      gqlResp = await r.text();
      console.log("[gql]", r.url(), "=>", gqlResp.slice(0, 300));
    } catch {}
  }
});
page.on("requestfinished", (r) => {
  if (r.url().includes("graphql") && r.method() === "POST")
    console.log("[gql req]", r.url(), (r.postData() ?? "").slice(0, 200));
});

await page.goto("https://app.lightspark.com/regtest-faucet", {
  waitUntil: "domcontentloaded",
  timeout: 60000,
});

const amountInput = page.getByPlaceholder("500", { exact: false }).first();
await amountInput.waitFor({ timeout: 30000 });
await amountInput.fill(String(amountSats));
const addrInput = page.getByPlaceholder(/bcrt1|sparkrt1/).first();
await addrInput.fill(address);

// Give reCAPTCHA v3 time to initialize.
await page.waitForTimeout(4000);
const send = page.getByRole("button", { name: /send funds/i });
await send.click();
await page.waitForTimeout(12000);

const text = await page.evaluate(() => document.body.innerText);
const done = /transaction\/transfer id/i.test(text);
console.log(
  done
    ? "FAUCET OK: " + text.replace(/\s+/g, " ").slice(0, 250)
    : "FAUCET FAILED: " + text.replace(/\s+/g, " ").slice(0, 250),
);
if (!done) {
  fs.writeFileSync("/tmp/faucet-fail.png", await page.screenshot());
  process.exitCode = 1;
}
await browser.close();
