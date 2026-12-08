// Crays E2E payment gateway.
//
// Hosts the Lightning side of the journey against the local CLN regtest nodes:
// - an LNURL-pay server (lightning addresses, LUD-21 verify) for the creator
//   node (receives: subscriptions, post unlocks, zaps, creator pass),
// - a NIP-47 Nostr Wallet Connect service for the fan node (pays),
// - NIP-57 zap receipts published when incoming zap invoices settle.
//
// Run from the repo root: node e2e/regtest/gateway.mjs
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import https from "node:https";
import { execFile } from "node:child_process";
import { WebSocket } from "ws";
import { finalizeEvent, generateSecretKey, getPublicKey, nip04 } from "nostr-tools";

const HERE = path.dirname(new URL(import.meta.url, "file://").pathname);
const state = JSON.parse(fs.readFileSync(path.join(HERE, "state.json"), "utf8"));

const HTTP_PORT = 3777;
const LOCAL_RELAY = "ws://localhost:7777";
// Public relays for events that should be visible to the app (zap receipts).
const PUBLIC_RELAYS = [
  "wss://relay.damus.io",
  "wss://nos.lol",
  "wss://relay.primal.net",
  "ws://localhost:7777",
];
const LNURL_NAMES = ["aurora", "crays", "fan"];

// ---------- CLN access ----------
function cln(node, ...args) {
  return new Promise((resolve, reject) => {
    execFile(
      "docker",
      ["exec", `crays-lightning-${node}`, "lightning-cli", ...args],
      { encoding: "utf8", maxBuffer: 8 * 1024 * 1024 },
      (err, stdout) => {
        if (err) return reject(err);
        try {
          resolve(JSON.parse(stdout));
        } catch {
          // lightning-cli prefixes some results with human-readable lines
          // (e.g. "# ->peer: Success: preimage=...") — parse from the first brace.
          const i = stdout.indexOf("{");
          try {
            if (i > 0) return resolve(JSON.parse(stdout.slice(i)));
          } catch {
            /* fall through */
          }
          reject(new Error(`bad JSON from lightning-cli: ${stdout.slice(0, 200)}`));
        }
      },
    );
  });
}

// ---------- state ----------
const invoices = new Map(); // paymentHash -> {label, bolt11, zapRequest, msat, settled, preimage, nodeId}
const receiptsToPublish = []; // settled zap invoices awaiting receipt publication

const zapKey = (() => {
  if (state.zapKey) return { secret: state.zapKey, pubkey: state.zapPubkey };
  const sk = generateSecretKey();
  state.zapKey = Buffer.from(sk).toString("hex");
  state.zapPubkey = getPublicKey(sk);
  fs.writeFileSync(path.join(HERE, "state.json"), JSON.stringify(state, null, 2));
  return { secret: state.zapKey, pubkey: state.zapPubkey };
})();

// ---------- LNURL server (creator node receives) ----------
function lnurlMetadata(name) {
  return JSON.stringify([
    ["text/plain", `Lightning address of ${name} (Crays regtest)`],
    ["text/identifier", `${name}@localhost:${HTTP_PORT}`],
  ]);
}

async function createCreatorInvoice(amountMsat, description, zapRequestJson) {
  const label = `gw-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const res = await cln("creator", "invoice", String(amountMsat), label, description, "3600");
  const paymentHash = res.payment_hash;
  const entry = {
    label,
    bolt11: res.bolt11,
    paymentHash,
    msat: amountMsat,
    zapRequest: zapRequestJson ?? null,
    settled: false,
    preimage: null,
  };
  invoices.set(paymentHash, entry);
  return entry;
}

async function invoiceSettled(paymentHash) {
  const res = await cln("creator", "listinvoices", `payment_hash=${paymentHash}`);
  const inv = res.invoices?.[0];
  if (!inv) return null;
  if (inv.status === "paid") {
    const entry = invoices.get(paymentHash);
    if (entry && !entry.settled) {
      entry.settled = true;
      entry.preimage = inv.payment_preimage;
      if (entry.zapRequest) receiptsToPublish.push(entry);
    }
    return { settled: true, preimage: inv.payment_preimage, pr: entry?.bolt11 };
  }
  return { settled: false, pr: invoices.get(paymentHash)?.bolt11 };
}

// ---------- NIP-57 zap receipts ----------
async function publishToRelays(event, relays) {
  for (const relay of relays) {
    try {
      const ws = new WebSocket(relay);
      await new Promise((resolve, reject) => {
        ws.on("open", resolve);
        ws.on("error", reject);
        setTimeout(() => reject(new Error("timeout")), 4000);
      });
      ws.send(JSON.stringify(["EVENT", event]));
      await new Promise((resolve) => {
        ws.on("message", (d) => {
          const msg = JSON.parse(d.toString());
          if (msg[0] === "OK" && msg[1] === event.id) resolve(msg[2]);
        });
        setTimeout(() => resolve(false), 3000);
      });
      ws.close();
      console.log(`receipt published to ${relay}`);
    } catch (e) {
      console.log(`receipt publish to ${relay} failed: ${e.message}`);
    }
  }
}

async function publishZapReceipt(entry) {
  let zapRequest;
  try {
    zapRequest = JSON.parse(entry.zapRequest);
  } catch {
    return;
  }
  // NIP-57: the receipt's `p` tag is the zap recipient (the zap request's own
  // `p` tag), `P` is the sender's pubkey, `e` is the zapped note.
  const recipient = zapRequest.tags?.find(([t]) => t === "p")?.[1] ?? zapRequest.pubkey;
  const tags = [["p", recipient]];
  const eTag = zapRequest.tags?.find(([t]) => t === "e");
  if (eTag) tags.push(["e", eTag[1]]);
  tags.push(["P", zapRequest.pubkey]);
  tags.push(["bolt11", entry.bolt11]);
  tags.push(["description", entry.zapRequest]);
  if (entry.preimage) tags.push(["preimage", entry.preimage]);
  tags.push(["amount", String(entry.msat)]);

  const sk = Buffer.from(zapKey.secret, "hex");
  const receipt = finalizeEvent(
    { kind: 9735, content: "", tags, created_at: Math.floor(Date.now() / 1000) },
    sk,
  );
  await publishToRelays(receipt, PUBLIC_RELAYS);
}

// Settlement watcher: poll CLN for unpaid invoices we created.
async function pollSettlement() {
  for (const entry of invoices.values()) {
    if (entry.settled) continue;
    try {
      const res = await cln("creator", "listinvoices", `payment_hash=${entry.paymentHash}`);
      const inv = res.invoices?.[0];
      if (inv?.status === "paid") {
        entry.settled = true;
        entry.preimage = inv.payment_preimage;
        if (entry.zapRequest) receiptsToPublish.push(entry);
        else console.log(`invoice ${entry.paymentHash.slice(0, 8)} settled (${entry.msat} msat)`);
      }
    } catch {
      // node busy; next round
    }
  }
  while (receiptsToPublish.length > 0) {
    const entry = receiptsToPublish.shift();
    try {
      await publishZapReceipt(entry);
    } catch (e) {
      console.log("receipt publish error:", e.message);
    }
  }
}
setInterval(pollSettlement, 2000);

// ---------- NIP-47 NWC wallet service (fan node pays; one service per user) ----------
const walletSk = Buffer.from(state.nwc.secret, "hex");
const walletPubkey = state.nwc.pubkey;
// A second service for the creator's own outgoing payments (creator pass),
// backed by the same regtest node.
const wallet2Sk = (() => {
  if (state.nwc2?.secret) return Buffer.from(state.nwc2.secret, "hex");
  const sk = generateSecretKey();
  state.nwc2 = {
    secret: Buffer.from(sk).toString("hex"),
    pubkey: getPublicKey(sk),
    relay: state.nwc.relay,
  };
  fs.writeFileSync(path.join(HERE, "state.json"), JSON.stringify(state, null, 2));
  return sk;
})();
const wallet2Pubkey = getPublicKey(wallet2Sk);
// A third service for Nova (single-post unlock buyer).
const wallet3Sk = (() => {
  if (state.nwc3?.secret) return Buffer.from(state.nwc3.secret, "hex");
  const sk = generateSecretKey();
  state.nwc3 = {
    secret: Buffer.from(sk).toString("hex"),
    pubkey: getPublicKey(sk),
    relay: state.nwc.relay,
  };
  fs.writeFileSync(path.join(HERE, "state.json"), JSON.stringify(state, null, 2));
  return sk;
})();
const wallet3Pubkey = getPublicKey(wallet3Sk);

function respondFor(serviceSk, requestEvent, resultType, result, error) {
  const clientPk = requestEvent.pubkey;
  const payload = { result_type: resultType };
  if (error) payload.error = error;
  else payload.result = result;
  const reply = finalizeEvent(
    {
      kind: 23195,
      created_at: Math.floor(Date.now() / 1000),
      content: nip04.encrypt(serviceSk, clientPk, JSON.stringify(payload)),
      tags: [
        ["p", clientPk],
        ["e", requestEvent.id],
      ],
    },
    serviceSk,
  );
  wsSend(["EVENT", reply]);
  console.log(`NWC reply sent for ${resultType} (req ${requestEvent.id.slice(0, 8)})`);
}

async function nwcBalanceMsat() {
  const funds = await cln("fan", "listfunds");
  let total = 0;
  for (const ch of funds.channels ?? []) {
    total += Number(ch.spendable_msat ?? ch.amount_msat ?? 0);
  }
  for (const out of funds.outputs ?? []) {
    if (out.status === "confirmed") total += Number(out.amount_msat);
  }
  return total;
}

async function handleNwcRequest(event, serviceSk) {
  const respond = (resultType, result, error) =>
    respondFor(serviceSk, event, resultType, result, error);
  let req;
  try {
    req = JSON.parse(nip04.decrypt(serviceSk, event.pubkey, event.content));
  } catch {
    return;
  }
  const { method, params = {} } = req;
  console.log(`NWC request: ${method}`);
  try {
    if (method === "get_info") {
      const info = await cln("fan", "getinfo");
      respond("get_info", {
        alias: info.alias,
        color: info.color,
        pubkey: info.id,
        network: "regtest",
        block_height: info.blockheight,
        block_hash: null,
        methods: ["get_info", "get_balance", "pay_invoice", "make_invoice", "list_transactions"],
        notifications: [],
      });
    } else if (method === "get_balance") {
      respond("get_balance", { balance: await nwcBalanceMsat() });
    } else if (method === "pay_invoice") {
      const res = await cln("fan", "pay", params.invoice);
      respond("pay_invoice", { preimage: res.payment_preimage });
    } else if (method === "make_invoice") {
      const label = `nwc-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      const res = await cln(
        "fan",
        "invoice",
        String(params.amount),
        label,
        params.description ?? "Crays",
      );
      respond("make_invoice", {
        invoice: res.bolt11,
        payment_hash: res.payment_hash,
        expires_at: Math.floor(Date.now() / 1000) + 3600,
      });
    } else if (method === "list_transactions") {
      const limit = Math.min(params.limit ?? 25, 100);
      const invs = await cln("fan", "listinvoices");
      const txs = (invs.invoices ?? [])
        .filter((i) => i.status === "paid")
        .slice(0, limit)
        .map((i) => ({
          type: "incoming",
          invoice: i.bolt11,
          description: i.description,
          payment_hash: i.payment_hash,
          preimage: i.payment_preimage,
          amount: i.amount_received_msat ?? i.amount_msat,
          created_at: i.paid_at ?? i.created_at ?? Math.floor(Date.now() / 1000),
          settled_at: i.paid_at ?? Math.floor(Date.now() / 1000),
        }));
      const pays = await cln("fan", "listpays");
      const outgoing = (pays.pays ?? [])
        .filter((p) => p.status === "complete")
        .slice(0, limit)
        .map((p) => ({
          type: "outgoing",
          invoice: p.bolt11 ?? undefined,
          description: p.description,
          payment_hash: p.payment_hash,
          preimage: p.preimage,
          amount: Number(p.amount_sent_msat ?? 0),
          fees_paid: Math.max(0, Number(p.amount_sent_msat ?? 0) - Number(p.amount_msat ?? 0)),
          created_at: p.created_at ?? Math.floor(Date.now() / 1000),
          settled_at: Math.floor(Date.now() / 1000),
        }));
      respond("list_transactions", { transactions: [...txs, ...outgoing] });
    } else {
      respond(method, undefined, {
        code: "NOT_IMPLEMENTED",
        message: `Unsupported method: ${method}`,
      });
    }
  } catch (e) {
    console.log(`NWC error for ${method}: ${String(e.message ?? e).slice(0, 300)}`);
    respond(method, undefined, { code: "INTERNAL", message: String(e.message ?? e).slice(0, 300) });
  }
}

// Reply events go out on the service socket that received the request, so each
// service keeps its own socket; publishToRelays opens its own.
const sockets = new Map();
function wsSend(data) {
  for (const ws of sockets.values()) {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(data));
  }
}

function connectNwcService(serviceSk, servicePubkey, tag) {
  const socket = new WebSocket(LOCAL_RELAY);
  sockets.set(tag, socket);
  socket.on("open", () => {
    console.log(`NWC service ${tag} connected to relay`);
    socket.send(
      JSON.stringify(["REQ", `nwc-req-${tag}`, { kinds: [23194], "#p": [servicePubkey] }]),
    );
  });
  socket.on("message", (d) => {
    let msg;
    try {
      msg = JSON.parse(d.toString());
    } catch {
      return;
    }
    if (msg[0] === "EVENT" && msg[1] === `nwc-req-${tag}`) {
      void handleNwcRequest(msg[2], serviceSk);
    }
  });
  socket.on("close", () =>
    setTimeout(() => connectNwcService(serviceSk, servicePubkey, tag), 2000),
  );
  socket.on("error", () =>
    setTimeout(() => connectNwcService(serviceSk, servicePubkey, tag), 2000),
  );
}

function connectNwc() {
  connectNwcService(walletSk, walletPubkey, "fan");
  connectNwcService(wallet2Sk, wallet2Pubkey, "aurora");
  connectNwcService(wallet3Sk, wallet3Pubkey, "nova");
}

// ---------- HTTP(S) server ----------
function cors(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Accept, Content-Type");
}

const requestHandler = async (req, res) => {
  console.log(`[http] ${req.method} ${req.url}`);
  cors(res);
  if (req.method === "OPTIONS") {
    res.writeHead(204);
    return res.end();
  }
  const url = new URL(req.url ?? "/", `https://localhost:${HTTP_PORT}`);
  const p = url.pathname;

  try {
    // LNURL-pay metadata for lightning addresses
    const lnurlMatch = p.match(/^\/(?:\.well-known\/)?lnurlp\/([A-Za-z0-9_-]+)$/);
    if (lnurlMatch && req.method === "GET") {
      const name = lnurlMatch[1].toLowerCase();
      if (!LNURL_NAMES.includes(name)) {
        res.writeHead(404, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({ status: "ERROR", reason: "Unknown address" }));
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(
        JSON.stringify({
          tag: "payRequest",
          callback: `https://localhost:${HTTP_PORT}/lnurlp/${name}/callback`,
          minSendable: 1000,
          maxSendable: 1_000_000_000,
          metadata: lnurlMetadata(name),
          allowsNostr: true,
          nostrPubkey: zapKey.pubkey,
          commentAllowed: 200,
        }),
      );
    }

    // LNURL callback: issue an invoice
    const cbMatch = p.match(/^\/lnurlp\/([A-Za-z0-9_-]+)\/callback$/);
    if (cbMatch && req.method === "GET") {
      const amountMsat = Number(url.searchParams.get("amount"));
      const nostrParam = url.searchParams.get("nostr");
      const comment = url.searchParams.get("comment") ?? "";
      if (!Number.isFinite(amountMsat) || amountMsat < 1000) {
        res.writeHead(200, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({ status: "ERROR", reason: "Invalid amount" }));
      }
      const entry = await createCreatorInvoice(
        amountMsat,
        `Crays regtest payment to ${cbMatch[1]}@localhost:${HTTP_PORT}${comment ? `: ${comment.slice(0, 150)}` : ""}`,
        nostrParam,
      );
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(
        JSON.stringify({
          pr: entry.bolt11,
          verify: `https://localhost:${HTTP_PORT}/verify/${entry.paymentHash}`,
        }),
      );
    }

    // LUD-21 verify. Two forms:
    //  - /verify/<payment_hash>            (per-invoice URL from the callback)
    //  - /verify[/anything]?invoice=<bolt11>  (app-side batch verification)
    const verifyMatch = p.match(/^\/verify(?:\/([^/]*))?$/);
    if (verifyMatch && req.method === "GET") {
      let paymentHash = /^[0-9a-f]{64}$/i.test(verifyMatch[1]) ? verifyMatch[1] : null;
      const invoiceParam = url.searchParams.get("invoice");
      let settled = false;
      let preimage = null;
      if (invoiceParam) {
        const entry = [...invoices.values()].find((e) => e.bolt11 === invoiceParam);
        paymentHash = entry?.paymentHash ?? paymentHash;
        if (!paymentHash) {
          try {
            const decoded = await cln("creator", "decode", invoiceParam);
            paymentHash = decoded.payment_hash;
          } catch {
            paymentHash = null;
          }
        }
      }
      if (paymentHash) {
        const info = await invoiceSettled(paymentHash);
        if (info) {
          settled = info.settled;
          preimage = info.preimage ?? null;
        }
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(
        JSON.stringify({ status: settled ? "settled" : "unsettled", settled, preimage }),
      );
    }

    // Health / debug
    if (p === "/health") {
      const creator = await cln("creator", "getinfo");
      const fan = await cln("fan", "getinfo");
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ creator: creator.id, fan: fan.id, invoices: invoices.size }));
    }

    res.writeHead(404);
    res.end("not found");
  } catch (e) {
    console.log("gateway error:", e.message);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ status: "ERROR", reason: String(e.message ?? e) }));
  }
};

const tlsOpts = {
  key: fs.readFileSync(path.join(HERE, "certs", "key.pem")),
  cert: fs.readFileSync(path.join(HERE, "certs", "cert.pem")),
};
https.createServer(tlsOpts, requestHandler).listen(HTTP_PORT, () => {
  console.log(`gateway HTTPS on https://localhost:${HTTP_PORT}`);
});

connectNwc();
console.log(`NWC URI relay: ${state.nwc.relay}`);
console.log("gateway running — names:", LNURL_NAMES.join(", "));
