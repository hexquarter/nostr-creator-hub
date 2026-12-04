// Protocol-level test of the gateway: LNURL → invoice → NWC pay → verify → zap receipt.
// Mirrors exactly what the app's NwcClient and zaps.ts do.
import { WebSocket } from "ws";
import { finalizeEvent, generateSecretKey, getPublicKey, nip04, SimplePool } from "nostr-tools";
import crypto from "node:crypto";
if (!globalThis.crypto) globalThis.crypto = crypto.webcrypto;

const state = (await import("node:fs")).readFileSync(
  new URL("../regtest/state.json", import.meta.url),
  "utf8",
);
const { nwc } = JSON.parse(state);
const RELAY = nwc.relay; // ws://localhost:7777
const walletSk = Buffer.from(nwc.secret, "hex");

async function nwcRequest(method, params = {}, timeout = 30000) {
  const sk = generateSecretKey();
  const clientPk = getPublicKey(sk);
  const content = nip04.encrypt(sk, nwc.pubkey, JSON.stringify({ method, params }));
  const request = finalizeEvent(
    { kind: 23194, created_at: Math.floor(Date.now() / 1000), content, tags: [["p", nwc.pubkey]] },
    sk,
  );
  return new Promise((resolve, reject) => {
    const pool = new SimplePool();
    const t = setTimeout(() => reject(new Error(`NWC timeout on ${method}`)), timeout);
    const sub = pool.subscribe(
      [RELAY],
      {
        kinds: [23195],
        authors: [nwc.pubkey],
        "#p": [clientPk],
      },
      {
        onevent: (reply) => {
          let payload;
          try {
            payload = JSON.parse(nip04.decrypt(sk, nwc.pubkey, reply.content));
          } catch {
            return;
          }
          clearTimeout(t);
          setTimeout(() => pool.close([RELAY]), 50);
          if (payload.error) reject(new Error(payload.error.message));
          else resolve(payload.result);
        },
      },
    );
    void Promise.resolve(pool.publish([RELAY], request)).catch((e) => {
      clearTimeout(t);
      reject(e);
    });
  });
}

// 1. get_info / get_balance
const info = await nwcRequest("get_info", {}, 10000);
console.log("get_info:", info.alias, info.network);
const bal = await nwcRequest("get_balance", {}, 10000);
console.log("get_balance:", Number(bal.balance) / 1000, "sats");

// 2. LNURL resolve (like requestPaymentDetails)
const meta = await (await fetch("https://localhost:3777/.well-known/lnurlp/aurora")).json();
const callback = new URL(meta.callback);
const amountMsat = 21000; // 21 sats
callback.searchParams.set("amount", String(amountMsat));
const invRes = await (await fetch(callback)).json();
console.log("invoice head:", invRes.pr.slice(0, 16), "verify:", invRes.verify);

// 3. pay via NWC
const pay = await nwcRequest("pay_invoice", { invoice: invRes.pr }, 60000);
console.log("paid, preimage:", pay.preimage?.slice(0, 16));

// 4. verify (LUD-21)
await new Promise((r) => setTimeout(r, 3000));
const v = await (await fetch(invRes.verify)).json();
console.log("verify:", JSON.stringify(v).slice(0, 140));
if (!v.settled) throw new Error("verify did not report settled");

// 5. zap flow: callback with nostr param
const zapReq = finalizeEvent(
  {
    kind: 9734,
    created_at: Math.floor(Date.now() / 1000),
    content: "great post!",
    tags: [
      ["p", "a".repeat(64)],
      ["amount", "50000"],
    ],
  },
  generateSecretKey(),
);
const cb2 = new URL(meta.callback);
cb2.searchParams.set("amount", "50000");
cb2.searchParams.set("nostr", JSON.stringify(zapReq));
const inv2 = await (await fetch(cb2)).json();
await nwcRequest("pay_invoice", { invoice: inv2.pr }, 60000);
console.log("zap invoice paid");
// wait for receipt publication (gateway polls every 2s)
for (let i = 0; i < 8; i++) {
  await new Promise((r) => setTimeout(r, 2000));
  const pool = new SimplePool();
  const events = await pool.querySync([RELAY], {
    kinds: [9735],
    "#p": ["a".repeat(64)],
    limit: 5,
  });
  await pool.close([RELAY]);
  if (events.length > 0) {
    const receipt = events[0];
    console.log(
      "zap receipt received! amount tag:",
      receipt.tags.find(([t]) => t === "amount")?.[1],
    );
    break;
  }
  if (i === 7) throw new Error("zap receipt never published");
}
console.log("GATEWAY E2E PASS");
process.exit(0);
