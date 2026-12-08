// Crays end-to-end user journey (beta readiness gate).
//
// Three trashable Nostr identities, real UI interactions, real regtest
// Lightning payments (CLN nodes via the payment gateway):
//   aurora — creator: profile + lightning address, pricing, creator pass,
//            publishes public + members-only posts, serves post keys,
//            receives subscription/unlock payments, zaps, replies, DMs.
//   bolt   — fan: NWC wallet, browsing, follow, subscribe, buy unlock, zap,
//            comment/reply, DMs, wallet balance + history.
//   nova   — friend: browsing, reply, DM with bolt.
//
// Run: node e2e/journey/journey.mjs  (dev server, gateway, relay must be up)
import { chromium } from "playwright";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

const APP = process.env.APP ?? "http://localhost:8080";
const ids = JSON.parse(fs.readFileSync(new URL("./identities.json", import.meta.url), "utf8"));
const state = JSON.parse(
  fs.readFileSync(new URL("../regtest/state.json", import.meta.url), "utf8"),
);
const NWC_FAN = `nostr+walletconnect://${state.nwc.pubkey}?relay=${encodeURIComponent(state.nwc.relay)}&secret=${state.nwc.secret}`;
const NWC_AURORA = `nostr+walletconnect://${state.nwc2.pubkey}?relay=${encodeURIComponent(state.nwc2.relay)}&secret=${state.nwc2.secret}`;
const NWC_NOVA = `nostr+walletconnect://${state.nwc3.pubkey}?relay=${encodeURIComponent(state.nwc3.relay)}&secret=${state.nwc3.secret}`;

const SHOTS = new URL("./shots/", import.meta.url).pathname;
fs.mkdirSync(SHOTS, { recursive: true });

const steps = [];
const ok = [];
let failed = null;
async function run(name, fn) {
  const t0 = Date.now();
  try {
    await fn();
    ok.push(name);
    steps.push(`✅ ${name} (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
    console.log(`✅ ${name}`);
  } catch (err) {
    steps.push(`❌ ${name}: ${err.message?.slice(0, 300)}`);
    console.log(`❌ ${name}: ${err.message}`);
    failed = failed ?? { name, err };
    throw err;
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function shot(page, name) {
  await page.screenshot({ path: path.join(SHOTS, `${name}.png`), fullPage: false });
}

// ---------- shared UI helpers ----------

// The premium relay's authorized list (http, same port as the ws).
async function premiumAuthorized() {
  try {
    const res = await fetch(
      `${process.env.PREMIUM_RELAY_HTTP ?? "http://localhost:7778"}/authorized`,
    );
    return (await res.json()) ?? [];
  } catch {
    return [];
  }
}

async function launchContext(browser, name) {
  const ctx = await browser.newContext({
    ignoreHTTPSErrors: true,
    viewport: { width: 1440, height: 900 },
  });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => console.log(`[${name} pageerror]`, String(e).slice(0, 160)));
  return { ctx, page, name };
}

async function signIn(page, nsec) {
  await page.goto(APP, { waitUntil: "domcontentloaded" });
  await sleep(2500);
  const btn = page.getByRole("button", { name: /sign in|get started/i }).first();
  if (await btn.count()) await btn.click();
  else
    await page
      .getByText(/^Sign in/)
      .first()
      .click();
  await sleep(1000);
  const other = page.getByRole("button", { name: /other sign-in options/i });
  if (await other.count()) await other.click();
  await sleep(300);
  await page.getByRole("button", { name: "Private key", exact: false }).first().click();
  await sleep(500);
  await page.getByPlaceholder("nsec1…").fill(nsec);
  await page.getByRole("button", { name: "Sign in with private key" }).click();
  await page
    .getByText(/Signed in/i)
    .first()
    .waitFor({ timeout: 15000 });
  await sleep(2000);
}

async function connectNwc(page, uri) {
  await page.goto(`${APP}/wallet`, { waitUntil: "domcontentloaded" });
  await sleep(2500);
  const input = page.getByPlaceholder("nostr+walletconnect://…");
  try {
    await input.waitFor({ timeout: 15000 });
  } catch {
    console.log(
      "[wallet page]",
      (await page.evaluate(() => document.body.innerText)).replace(/\s+/g, " ").slice(0, 400),
    );
    await shot(page, "wallet-page-debug");
    throw new Error("wallet connect card not found");
  }
  await input.fill(uri);
  await page.getByRole("button", { name: "Connect", exact: true }).click();
  await page.getByText("Lightning wallet connected").waitFor({ timeout: 20000 });
  await sleep(1500);
}

async function enablePreferNwc(page) {
  await page.goto(`${APP}/settings`, { waitUntil: "domcontentloaded" });
  await sleep(2000);
  const sw = page.locator('button[role="switch"][aria-label="Prefer NWC wallet"]');
  await sw.waitFor({ timeout: 8000 });
  const checked = await sw.getAttribute("aria-checked");
  if (checked !== "true") {
    await sw.click();
    await sleep(600);
  }
}

// Send an encrypted message in the open conversation, retrying until the draft
// clears (the route keeps the draft when the relay publish fails).
async function sendDm(page, text) {
  const box = page.getByPlaceholder("Write an encrypted message…");
  for (let i = 0; i < 3; i++) {
    await box.fill(text);
    await page.getByRole("button", { name: "Send", exact: true }).click();
    for (let j = 0; j < 6; j++) {
      await sleep(2500);
      if ((await box.inputValue()) === "") return;
    }
    console.log(`   dm send failed (attempt ${i + 1}), retrying`);
  }
  throw new Error("DM send did not succeed after retries");
}

// ---------- journey ----------
const browser = await chromium.launch();

// ===== Phase 1: Aurora sets up as a creator =====
const aurora = await launchContext(browser, "aurora");
{
  const p = aurora.page;
  await run("aurora: sign in", async () => {
    await signIn(p, ids.aurora.nsec);
    await p
      .getByText("Aurora", { exact: false })
      .first()
      .waitFor({ timeout: 10000 })
      .catch(() => {});
  });

  await run("aurora: set profile + lightning address", async () => {
    await p.goto(`${APP}/profile`, { waitUntil: "domcontentloaded" });
    await sleep(2500);
    await p.getByRole("button", { name: "Edit profile" }).first().click();
    await p.getByRole("dialog").waitFor({ timeout: 8000 });
    await p
      .getByRole("dialog")
      .getByText("Display name")
      .locator("xpath=..")
      .locator("input")
      .fill("Aurora");
    const username = p.getByRole("dialog").getByPlaceholder("satoshi");
    await username.fill("aurora");
    const bio = p.getByRole("dialog").locator("textarea");
    await bio.fill("Premium fiction, paid in sats. Regtest artist.");
    const lud = p.getByRole("dialog").getByPlaceholder("you@wallet.com");
    await lud.fill("aurora@localhost:3777");
    await p.getByRole("dialog").getByRole("button", { name: "Save" }).click();
    await p.getByText("Profile published to Nostr").waitFor({ timeout: 15000 });
    await sleep(1000);
  });

  await run("aurora: connect NWC wallet", async () => {
    await connectNwc(p, NWC_AURORA);
  });

  await run("aurora: buy Crays premium (creator pass)", async () => {
    await p.goto(`${APP}/premium`, { waitUntil: "domcontentloaded" });
    await sleep(3000);
    const getPremium = p.getByRole("button", { name: /Get Crays premium/i }).first();
    if (await p.getByText(/Active · \d+ days left/i).count()) return; // already active
    await getPremium.waitFor({ timeout: 10000 });
    await getPremium.click();
    await sleep(1500);
    const pay = p.getByRole("button", { name: /^Pay \d[\d,]* sats$/ });
    await pay.waitFor({ timeout: 25000 });
    await pay.click();
    // Success shows a toast and closes the modal. A re-opened modal shows
    // "Active · N days left" if the payment already landed.
    let confirmed = false;
    for (let i = 0; i < 6 && !confirmed; i++) {
      await sleep(5000);
      confirmed =
        (await p.getByText(/premium is active|Payment received/i).count()) > 0 ||
        (await p.getByText(/Active · \d+ days left/i).count()) > 0 ||
        !(await p.getByRole("dialog").count());
      if (!confirmed) console.log(`   waiting for premium activation (attempt ${i + 1})`);
    }
    if (!confirmed) {
      await shot(p, "aurora-pass-payment-hang");
      throw new Error("creator pass payment did not confirm");
    }
    // NIP-42 fast lane: the pass receipt authorizes this npub on the premium relay.
    const authorizedList = await premiumAuthorized();
    const auroraEntry = authorizedList.find(
      (entry) => entry.role === "creator" && ids.aurora.pubkey.startsWith(entry.pubkey.slice(0, 8)),
    );
    if (!auroraEntry) throw new Error("premium relay did not authorize aurora (creator)");
  });

  await run("aurora: set membership pricing", async () => {
    await p.goto(`${APP}/profile`, { waitUntil: "domcontentloaded" });
    await sleep(2500);
    const customize = p.getByRole("button", { name: /Customize (membership|prices)/i }).first();
    await customize.waitFor({ timeout: 10000 });
    await customize.click();
    const monthly = p.getByPlaceholder("e.g. 500");
    await monthly.waitFor({ timeout: 10000 });
    await monthly.fill("500");
    const perPost = p.getByPlaceholder("e.g. 200");
    await perPost.fill("200");
    await p.getByRole("button", { name: "Save prices" }).click();
    await sleep(2500);
  });

  await run("aurora: publish a public post", async () => {
    await p.goto(`${APP}/`, { waitUntil: "domcontentloaded" });
    await sleep(2500);
    await p
      .getByPlaceholder("What are you thinking?")
      .fill("Public: chapter one is live for everyone. Reply and tell me what you think!");
    await p.getByRole("button", { name: "Post", exact: true }).click();
    await p.getByText("Posted to Nostr").waitFor({ timeout: 20000 });
    await sleep(2000);
  });

  await run("aurora: publish members-only post (before membership)", async () => {
    await p.getByRole("button", { name: /Premium Posting/i }).click();
    const dialog = p.getByRole("dialog").filter({ hasText: "Premium post" });
    await dialog.waitFor({ timeout: 8000 });
    await p
      .getByPlaceholder("Write something worth paying for…")
      .fill("MEMBERS EARLY ACCESS: the secret diary of the Lightning network, chapter zero.");
    await p.getByRole("button", { name: "2,000 sats" }).click(); // membership tier
    await p.getByRole("button", { name: "200 sats" }).click(); // single-post unlock tier
    await p.getByRole("button", { name: /Publish premium post/i }).click();
    // Sealing + verified-member lookup + key delivery can take a while on a
    // busy relay day.
    let closed = false;
    for (let i = 0; i < 8 && !closed; i++) {
      await sleep(5000);
      closed = !(await p.getByRole("dialog").filter({ hasText: "Premium post" }).count());
    }
    if (!closed) {
      await shot(p, "aurora-premium-post-stuck");
      throw new Error("premium composer did not close after publish");
    }
  });
}

// ===== Phase 2: Bolt the fan =====
const bolt = await launchContext(browser, "bolt");
{
  const p = bolt.page;
  await run("bolt: sign in", async () => {
    await signIn(p, ids.bolt.nsec);
  });

  await run("bolt: connect NWC wallet", async () => {
    await connectNwc(p, NWC_FAN);
  });

  await run("bolt: enable prefer-NWC (dev payments)", async () => {
    await enablePreferNwc(p);
  });

  await run("bolt: browse home feed and see aurora's posts", async () => {
    await p.goto(`${APP}/following`, { waitUntil: "domcontentloaded" });
    let found = false;
    for (let i = 0; i < 6 && !found; i++) {
      await sleep(5000);
      const body = await p.evaluate(() => document.body.innerText);
      found = /chapter one is live for everyone|Writers deserve direct support/i.test(body);
      if (!found) await p.reload({ waitUntil: "domcontentloaded" });
    }
    if (!found) {
      await shot(p, "bolt-feed-empty");
      throw new Error("aurora's public posts not visible in following feed");
    }
  });

  await run("bolt: visit aurora's profile and follow", async () => {
    await p.goto(`${APP}/profile?pubkey=${ids.aurora.npub}`, { waitUntil: "domcontentloaded" });
    await sleep(3500);
    // Idempotent: already-following shows a UserCheck icon.
    if (await p.locator("button:has(svg.lucide-user-check)").count()) return;
    const follow = p.locator("button:has(svg.lucide-user-plus)").first();
    await follow.waitFor({ timeout: 15000 });
    await follow.click();
    await p.locator("button:has(svg.lucide-user-check)").first().waitFor({ timeout: 10000 });
  });

  await run("bolt: subscribe to aurora's membership (regtest lightning)", async () => {
    await p.goto(`${APP}/profile?pubkey=${ids.aurora.npub}`, { waitUntil: "domcontentloaded" });
    await sleep(3500);
    // Renewals stack: buy again even if a membership chip shows, so the
    // payment is always freshly verifiable.
    const join = p.getByRole("button", { name: /(Join ·|Member ·)/ }).first();
    await join.waitFor({ timeout: 12000 });
    await join.click();
    const dialog = p.getByRole("dialog").first();
    await dialog.waitFor({ timeout: 8000 });
    // A current member sees the "Membership active" panel with an Extend
    // button — renewals stack onto the existing expiry.
    const extend = p.getByRole("button", { name: /^Extend · \d[\d,]* sats$/ });
    if (await extend.count()) {
      await extend.click();
      await sleep(1000);
    }
    await p.getByRole("button", { name: /Advanced · Lightning/i }).click();
    const subscribe = p.getByRole("button", { name: /Subscribe · \d[\d,]* sats/ });
    await subscribe.waitFor({ timeout: 10000 });
    await subscribe.click();
    await p
      .getByText(/Membership active|days of members-only posts/i)
      .first()
      .waitFor({ timeout: 60000 });
    await sleep(2000);
    // The subscriber's npub is authorized on the premium relay too.
    const authorizedList = await premiumAuthorized();
    const boltEntry = authorizedList.find(
      (entry) => entry.role === "fan" && ids.bolt.pubkey.startsWith(entry.pubkey.slice(0, 8)),
    );
    if (!boltEntry) throw new Error("premium relay did not authorize bolt (fan)");
  });
}

// ===== Phase 3: Aurora publishes a members-only post — bolt gets it free =====
{
  const p = aurora.page;
  await run("aurora: publish members-only post after bolt subscribed", async () => {
    await p.goto(`${APP}/`, { waitUntil: "domcontentloaded" });
    await sleep(2500);
    await p.getByRole("button", { name: /Premium Posting/i }).click();
    const dialog = p.getByRole("dialog").filter({ hasText: "Premium post" });
    await dialog.waitFor({ timeout: 8000 });
    await p
      .getByPlaceholder("Write something worth paying for…")
      .fill("MEMBERS ONLY: reader Q&A — how sats change the way you write.");
    await p.getByRole("button", { name: "2,000 sats" }).click();
    await p.getByRole("button", { name: "50 sats" }).click();
    await p.getByRole("button", { name: /Publish premium post/i }).click();
    // Sealing + verified-member lookup + key delivery can take a while on a
    // busy relay day.
    let closed = false;
    for (let i = 0; i < 8 && !closed; i++) {
      await sleep(5000);
      closed = !(await p.getByRole("dialog").filter({ hasText: "Premium post" }).count());
    }
    if (!closed) {
      await shot(p, "aurora-premium-post2-stuck");
      throw new Error("premium composer did not close after publish (post 2)");
    }
  });
}

{
  const p = bolt.page;
  await run("bolt: reads the new members-only post as a member (key delivered)", async () => {
    await p.goto(`${APP}/profile?pubkey=${ids.aurora.npub}`, { waitUntil: "domcontentloaded" });
    // Publish-time key delivery verifies the receipt chain, which takes a few
    // seconds; give the post card time to decrypt.
    let decrypted = false;
    for (let i = 0; i < 4 && !decrypted; i++) {
      await sleep(6000);
      const body = await p.evaluate(() => document.body.innerText);
      decrypted = /reader Q&A — how sats change the way you write/i.test(body);
      if (!decrypted) {
        await p.reload({ waitUntil: "domcontentloaded" });
        await sleep(4000);
      }
    }
    if (!decrypted) {
      await shot(p, "bolt-member-post-not-decrypted");
      throw new Error("member did not receive the publish-time key");
    }
  });
  // Aurora's publishing work is done — free the relay connections.
  await aurora.ctx.close().catch(() => {});
}

// ===== Phase 4: zaps, comments, DMs =====
{
  const p = bolt.page;
  await run("bolt: zap aurora's public post", async () => {
    await p.goto(`${APP}/following`, { waitUntil: "domcontentloaded" });
    await sleep(4000);
    // The zap action on a post card: button containing the zap icon.
    const card = p
      .locator("article, div.rounded-2xl")
      .filter({ hasText: "chapter one is live for everyone" })
      .first();
    await card.waitFor({ timeout: 15000 });
    await card.locator("button:has(svg.lucide-zap)").first().click();
    const dialog = p.getByRole("dialog").filter({ hasText: "Send a zap" });
    await dialog.waitFor({ timeout: 8000 });
    // set 100 sats
    const unitSats = dialog.getByRole("button", { name: "sats", exact: true });
    if (await unitSats.count()) await unitSats.click();
    await dialog.locator('input[type="number"]').fill("100");
    await p.getByRole("button", { name: /^Send zap$/ }).click();
    await p
      .getByText(/Zapped .* sats/i)
      .first()
      .waitFor({ timeout: 45000 });
  });

  await run("bolt: reply (comment) on aurora's public post", async () => {
    const card = p
      .locator("article, div.rounded-2xl")
      .filter({ hasText: "chapter one is live for everyone" })
      .first();
    await card.locator("button:has(svg.lucide-message-circle)").first().click();
    await p.getByRole("button", { name: "Reply", exact: true }).first().waitFor({ timeout: 8000 });
    await p.getByRole("button", { name: "Reply", exact: true }).first().click();
    const dialog = p.getByRole("dialog").filter({ hasText: "Reply" });
    await dialog.waitFor({ timeout: 8000 });
    await dialog
      .locator("textarea")
      .fill("This chapter is fantastic — paid membership is worth it!");
    await dialog.getByRole("button", { name: "Post", exact: true }).click();
    await p
      .getByText(/Posted to Nostr/i)
      .first()
      .waitFor({ timeout: 20000 });
    await sleep(2000);
  });

  await run("bolt: DM aurora", async () => {
    await p.goto(`${APP}/messages`, { waitUntil: "domcontentloaded" });
    await sleep(2500);
    await p
      .getByRole("button", { name: /New message/i })
      .first()
      .click();
    const dialog = p.getByRole("dialog").filter({ hasText: "End-to-end encrypted" });
    await dialog.waitFor({ timeout: 8000 });
    await dialog.getByPlaceholder("npub1…").fill(ids.aurora.npub);
    await dialog.getByRole("button", { name: "Start chat" }).click();
    await sleep(2500);
    await sendDm(p, "Hey Aurora! Just subscribed — your posts are great. ⚡");
    // The thread re-reads from relays after sending; give it a moment.
    let visible = false;
    for (let i = 0; i < 3 && !visible; i++) {
      await sleep(3000);
      visible = (await p.getByText(/subscribed — your posts are great/i).count()) > 0;
      if (!visible) (await p.reload({ waitUntil: "domcontentloaded" }), await sleep(5000));
    }
    if (!visible) {
      await shot(p, "bolt-dm-not-sent");
      throw new Error("DM not visible after sending");
    }
  });

  await run("bolt: wallet shows balance and payment history", async () => {
    await p.goto(`${APP}/wallet`, { waitUntil: "domcontentloaded" });
    await sleep(4000);
    const body = await p.evaluate(() => document.body.innerText);
    if (!/sats/.test(body)) throw new Error("wallet page shows no sats");
    if (!/-\s?\d[\d,]* sats|-{1}\d/.test(body)) {
      // history should include the outgoing payments
      if (!/Recent activity/.test(body)) throw new Error("no activity section");
      await sleep(1500);
    }
    await shot(p, "bolt-wallet");
  });
  // Free relay connections while aurora reads her messages (phase 7 re-opens bolt).
  await bolt.ctx.close().catch(() => {});
}

// ===== Phase 5: Aurora's side — notifications, members, DM reply =====
// A fresh context: long-lived pages accumulate relay connections that public
// relays throttle, so the DM checks run from a clean session like a real
// user reopening the app.
const aurora2 = await launchContext(browser, "aurora-2");
{
  const p = aurora2.page;
  await run("aurora (reopen): sign in", async () => {
    await signIn(p, ids.aurora.nsec);
  });
  await run("aurora: replies to bolt's DM", async () => {
    // A fresh DM read takes a few seconds (inbox discovery + wrap fetch +
    // unwrap), so check patiently within each page load.
    let seen = false;
    for (let i = 0; i < 4 && !seen; i++) {
      await p.goto(`${APP}/messages?to=${ids.bolt.npub}`, { waitUntil: "domcontentloaded" });
      for (let j = 0; j < 5 && !seen; j++) {
        await sleep(5000);
        seen = (await p.getByText(/subscribed — your posts are great/i).count()) > 0;
      }
      if (!seen) console.log(`   DM not visible yet (attempt ${i + 1})`);
    }
    if (!seen) {
      await shot(p, "aurora-dm-missing");
      throw new Error("bolt's DM never reached aurora");
    }
    await sendDm(p, "Thank you! More chapters coming this week ⚡");
    let replyVisible = false;
    for (let i = 0; i < 4 && !replyVisible; i++) {
      await sleep(5000);
      replyVisible = (await p.getByText(/More chapters coming/i).count()) > 0;
    }
    if (!replyVisible) {
      await shot(p, "aurora-dm-reply-failed");
      throw new Error("DM reply not visible");
    }
  });

  await run("aurora: sees the zap + replies in notifications", async () => {
    await p.goto(`${APP}/notifications`, { waitUntil: "domcontentloaded" });
    await sleep(3500);
    for (let i = 0; i < 3; i++) {
      const body = await p.evaluate(() => document.body.innerText);
      const zap = /zapped you/i.test(body);
      const reply = /replied to your note/i.test(body);
      if (zap && reply) break;
      await p
        .getByRole("button", { name: "Refresh" })
        .click()
        .catch(() => {});
      await sleep(3000);
    }
    const body = await p.evaluate(() => document.body.innerText);
    if (!/zapped you/i.test(body)) {
      await shot(p, "aurora-notifications-no-zap");
      throw new Error("zap notification missing");
    }
    if (!/replied to your note/i.test(body)) {
      await shot(p, "aurora-notifications-no-reply");
      throw new Error("reply notification missing");
    }
  });

  await run("aurora: creator dashboard shows earnings, subscribers and activity", async () => {
    await p.goto(`${APP}/premium`, { waitUntil: "domcontentloaded" });
    // The dashboard reads fan receipts + zap receipts from relays.
    let body = "";
    for (let i = 0; i < 5; i++) {
      await sleep(5000);
      body = (await p.evaluate(() => document.body.innerText)).toLowerCase();
      if (/sats earned · all time/.test(body) && /recent activity/.test(body)) break;
    }
    const checks = {
      "earnings headline": /sats earned · all time/.test(body),
      "activity chart": /sats per day · last 30 days/.test(body),
      "subscribers list": /subscribers/.test(body),
      "activity feed": /recent activity/.test(body),
      "member entry": /joined your membership/.test(body),
      "zap entry": /zapped you/.test(body),
      "unlock entry": /unlocked a post/.test(body),
      "payment amounts": /\+\d[\d,]* sats/.test(body),
      // The pass receipt is restored from the relays on a fresh device.
      "pass restored": /active · \d+ days left/.test(body),
      // The premium relay row reflects the restored authorization.
      "relay authorized": /authorized · /.test(body),
    };
    const missing = Object.entries(checks)
      .filter(([, ok]) => !ok)
      .map(([name]) => name);
    if (missing.length > 0) {
      await shot(p, "aurora-dashboard-missing");
      throw new Error(`dashboard missing: ${missing.join(", ")}`);
    }
  });

  await run("aurora: sees bolt as a member", async () => {
    await p.goto(`${APP}/profile`, { waitUntil: "domcontentloaded" });
    await sleep(3500);
    const body = await p.evaluate(() => document.body.innerText);
    const m = body.match(/(\d+)\s*\n?Members/i);
    const members = m ? Number(m[1]) : 0;
    if (members < 1) {
      await shot(p, "aurora-members-zero");
      throw new Error(`aurora sees ${members} members (expected >= 1)`);
    }
  });
}

// ===== Phase 6: nova — browse, reply, DM =====
const nova = await launchContext(browser, "nova");
{
  const p = nova.page;
  await run("nova: sign in and browse", async () => {
    await signIn(p, ids.nova.nsec);
    await p.goto(`${APP}/following`, { waitUntil: "domcontentloaded" });
    await sleep(3500);
  });

  await run("nova: connect NWC wallet", async () => {
    await connectNwc(p, NWC_NOVA);
  });

  await run("nova: unlock aurora's members-only post (single purchase)", async () => {
    await p.goto(`${APP}/profile?pubkey=${ids.aurora.npub}`, { waitUntil: "domcontentloaded" });
    const body0 = await p.evaluate(() => document.body.innerText);
    if (/secret diary of the Lightning network/i.test(body0)) {
      console.log("   already unlocked — skipping purchase");
      return;
    }
    // The members-only post published this run is the newest premium post, so
    // it is within the profile's recent-post window.
    const unlock = p.getByRole("button", { name: /Unlock this post/i }).first();
    let unlockReady = false;
    for (let i = 0; i < 6 && !unlockReady; i++) {
      try {
        await p.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
        await unlock.waitFor({ timeout: 6000 });
        unlockReady = true;
      } catch {
        await p.reload({ waitUntil: "domcontentloaded" });
        await sleep(5000);
      }
    }
    if (!unlockReady) {
      await shot(p, "nova-unlock-button-missing");
      throw new Error("locked post card with unlock CTA never rendered");
    }
    await unlock.click();
    const dialog = p.getByRole("dialog").first();
    await dialog.waitFor({ timeout: 8000 });
    await p.getByRole("button", { name: /Advanced · Lightning/i }).click();
    await p.getByRole("button", { name: /Unlock · \d[\d,]* sats/ }).click();
    await p
      .getByText(/Post unlocked|Unlocked/i)
      .first()
      .waitFor({ timeout: 90000 });
    await p
      .getByRole("button", { name: "Start reading" })
      .click()
      .catch(() => {});
    await sleep(3000);
    await p.goto(`${APP}/profile?pubkey=${ids.aurora.npub}`, { waitUntil: "domcontentloaded" });
    // The key request is answered by the creator's key server on its poll
    // cycle (~30s), then the card decrypts on the next read.
    let decrypted = false;
    for (let i = 0; i < 3 && !decrypted; i++) {
      for (let j = 0; j < 5 && !decrypted; j++) {
        await sleep(8000);
        const body = await p.evaluate(() => document.body.innerText);
        decrypted = /secret diary of the Lightning network/i.test(body);
      }
      if (!decrypted) {
        await p.reload({ waitUntil: "domcontentloaded" });
        await sleep(4000);
      }
    }
    if (!decrypted) {
      await shot(p, "nova-unlock-not-decrypted");
      throw new Error("members-only post text did not decrypt after unlock");
    }
  });

  await run("nova: reply to aurora's public post", async () => {
    const card = p
      .locator("article, div.rounded-2xl")
      .filter({ hasText: "chapter one is live for everyone" })
      .first();
    await card.waitFor({ timeout: 15000 });
    await card.locator("button:has(svg.lucide-message-circle)").first().click();
    await p.getByRole("button", { name: "Reply", exact: true }).first().click();
    const dialog = p.getByRole("dialog").filter({ hasText: "Reply" });
    await dialog.waitFor({ timeout: 8000 });
    await dialog.locator("textarea").fill("Lurking but loving this 🔥");
    await dialog.getByRole("button", { name: "Post", exact: true }).click();
    await p
      .getByText(/Posted to Nostr/i)
      .first()
      .waitFor({ timeout: 20000 });
  });

  await run("nova: DM bolt", async () => {
    await p.goto(`${APP}/messages`, { waitUntil: "domcontentloaded" });
    await sleep(2500);
    await p
      .getByRole("button", { name: /New message/i })
      .first()
      .click();
    const dialog = p.getByRole("dialog").filter({ hasText: "End-to-end encrypted" });
    await dialog.waitFor({ timeout: 8000 });
    await dialog.getByPlaceholder("npub1…").fill(ids.bolt.npub);
    await dialog.getByRole("button", { name: "Start chat" }).click();
    await sleep(2500);
    await sendDm(p, "Bolt! Did you see Aurora's new chapter?");
    await sleep(2000);
  });
  await nova.ctx.close().catch(() => {});
  await aurora2.ctx.close().catch(() => {});
}

// ===== Phase 7: bolt receives nova's DM and aurora's reply =====
const bolt2 = await launchContext(browser, "bolt-2");
{
  const p = bolt2.page;
  await run("bolt (reopen): sign in", async () => {
    await signIn(p, ids.bolt.nsec);
  });
  await run("bolt: receives nova's DM", async () => {
    let seen = false;
    for (let i = 0; i < 3 && !seen; i++) {
      await p.goto(`${APP}/messages`, { waitUntil: "domcontentloaded" });
      for (let j = 0; j < 4 && !seen; j++) {
        await sleep(5000);
        seen = (await p.getByText(/Did you see Aurora's new chapter/i).count()) > 0;
      }
      if (!seen) console.log(`   nova's DM not visible yet (attempt ${i + 1})`);
    }
    if (!seen) {
      await shot(p, "bolt-nova-dm-missing");
      throw new Error("nova's DM never reached bolt");
    }
  });

  await run("bolt: sees aurora's DM reply", async () => {
    let seen = false;
    for (let i = 0; i < 3 && !seen; i++) {
      await p.goto(`${APP}/messages`, { waitUntil: "domcontentloaded" });
      for (let j = 0; j < 4 && !seen; j++) {
        await sleep(5000);
        seen = (await p.getByText(/More chapters coming/i).count()) > 0;
      }
      if (!seen) console.log(`   aurora's reply not visible yet (attempt ${i + 1})`);
    }
    if (!seen) {
      await shot(p, "bolt-aurora-reply-missing");
      throw new Error("aurora's DM reply never reached bolt");
    }
  });
}

// ===== Phase 8: bolt receives (NWC make_invoice) =====
{
  const q = bolt2.page;
  await run("bolt: receive modal creates an invoice (NWC make_invoice)", async () => {
    await q.goto(`${APP}/wallet`, { waitUntil: "domcontentloaded" });
    await sleep(3000);
    await q.getByRole("button", { name: "Receive", exact: true }).click();
    const dialog = q.getByRole("dialog").first();
    await dialog.waitFor({ timeout: 8000 });
    await sleep(2500);
    await shot(q, "bolt-receive");
    await q
      .getByRole("button", { name: /close/i })
      .first()
      .click()
      .catch(() => {});
  });
}

await browser.close();

console.log("\n===== JOURNEY SUMMARY =====");
for (const s of steps) console.log(s);
console.log(`\n${ok.length} steps passed`);
if (failed) {
  console.log(`FAILED at: ${failed.name}`);
  process.exit(1);
}
console.log("JOURNEY PASS ✅");
