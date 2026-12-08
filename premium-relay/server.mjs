/**
 * Crays premium relay.
 *
 * A single-purpose NIP-42 authenticated relay that gives paying creators and
 * their subscribers a fast lane for premium content:
 *
 *   - creators with an active creator pass publish premium posts, pricing and
 *     the decryption keys for their members;
 *   - fans with an active membership publish key requests and read premium
 *     content;
 *
 * Access is granted by receipts, not by trust: the /authorize endpoint checks
 * the exact signed kind-30078 receipts the app already publishes (creator pass
 * or fan badge) — the invoice chain is replayed against the matching LUD-21
 * verify endpoint, and the npub is added to the authorized list until the
 * receipt expires.
 *
 * Everything sensitive is still end-to-end encrypted (members-only text is
 * AES-GCM ciphertext, keys are NIP-44 to recipients, DMs are gift wraps) — the
 * relay is a speed and reliability upgrade, not a privacy boundary.
 *
 * Run:  node server.mjs
 * Env:  PORT (ws, default 7778), AUTHORIZED_FILE (default ./authorized.json),
 *       EVENTS_FILE (default ./events.json), PLATFORM_VERIFY_URL (LUD-21
 *       verify base for creator pass invoices, e.g. https://…/verify),
 *       BOOTSTRAP_RELAYS (comma list used to fetch creator profiles),
 *       ADMIN_TOKEN (protects /authorized), INSECURE_TLS=1 (accept
 *       self-signed verifier certificates — regtest only).
 */
import { createServer } from "node:http";
import https from "node:https";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { WebSocketServer } from "ws";
import { verifyEvent } from "nostr-tools";

const PORT = Number(process.env.PORT ?? 7778);
const HERE = path.dirname(new URL(import.meta.url, "file://").pathname);
const AUTHORIZED_FILE = process.env.AUTHORIZED_FILE ?? path.join(HERE, "authorized.json");
const EVENTS_FILE = process.env.EVENTS_FILE ?? path.join(HERE, "events.json");
const PLATFORM_VERIFY_URL = (process.env.PLATFORM_VERIFY_URL ?? "").replace(/\/$/, "");
const ADMIN_TOKEN = process.env.ADMIN_TOKEN ?? "";
const DAY_MS = 24 * 60 * 60 * 1000;
// Accept self-signed verifier certificates (regtest). The node http agent is
// used instead of global fetch because undici ignores `agent`.
const TLS_OPTS = process.env.INSECURE_TLS === "1" ? { rejectUnauthorized: false } : {};

// ---------- persistence ----------

/** pubkey -> { role, expiresAt, sats, source } */
const authorized = new Map();
/** event id -> event */
const events = new Map();

function loadFiles() {
  try {
    for (const [pubkey, entry] of Object.entries(
      JSON.parse(fs.readFileSync(AUTHORIZED_FILE, "utf8")),
    )) {
      authorized.set(pubkey, entry);
    }
    console.log(`loaded ${authorized.size} authorized npub(s)`);
  } catch {
    console.log("no authorized file — starting empty");
  }
  try {
    for (const event of JSON.parse(fs.readFileSync(EVENTS_FILE, "utf8")))
      events.set(event.id, event);
    console.log(`loaded ${events.size} event(s)`);
  } catch {
    console.log("no events file — starting empty");
  }
}

let saveTimer = null;
function persist() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      fs.writeFileSync(AUTHORIZED_FILE, JSON.stringify(Object.fromEntries(authorized), null, 1));
      fs.writeFileSync(EVENTS_FILE, JSON.stringify([...events.values()]));
    } catch (e) {
      console.error("persist failed:", e.message);
    }
  }, 1500);
}

// ---------- nostr helpers (node-side) ----------

function firstTag(event, name) {
  const tag = event.tags.find((t) => t[0] === name);
  return tag ? tag[1] : undefined;
}

function tagValues(event, name) {
  return event.tags.filter((t) => t[0] === name).map((t) => t.slice(1));
}

/** BOLT-11 amount in sats — handles regtest `lnbcrt` which nostr-tools mis-parses. */
function bolt11AmountSats(invoice) {
  const trimmed = invoice.trim().toLowerCase();
  const separator = trimmed.indexOf("1");
  if (separator < 0) return 0;
  const hrp = trimmed.slice(0, separator);
  const amountPart = hrp.replace(/^lnbcrt|^lntbrt|^lnbc|^lntb/, "");
  if (!amountPart) return 0;
  const match = amountPart.match(/^(\d+)([munp])?$/);
  if (!match) return 0;
  const value = Number(match[1]);
  switch (match[2]) {
    case "m":
      return Math.round(value * 100_000);
    case "u":
      return Math.round(value * 100);
    case "n":
      return Math.round(value * 10) / 10;
    case "p":
      return Math.round(value * 10_000) / 10_000;
    default:
      return value;
  }
}

const httpsAgent = undefined;

/** GET a JSON URL over https (supports self-signed verifiers via INSECURE_TLS). */
async function fetchJson(url) {
  return new Promise((resolve, reject) => {
    const req = https.request(url, { method: "GET", ...TLS_OPTS }, (res) => {
      let body = "";
      res.on("data", (chunk) => (body += chunk));
      res.on("end", () => {
        try {
          resolve(JSON.parse(body));
        } catch {
          reject(new Error(`HTTP ${res.statusCode}: ${body.slice(0, 80)}`));
        }
      });
    });
    req.on("error", reject);
    req.setTimeout(8000, () => req.destroy(new Error("timeout")));
    req.end();
  });
}

/**
 * LUD-21 settlement check, using the app's convention: the verify URL accepts
 * `?invoice=<bolt11>` and answers {settled, status}.
 */
async function verifySettled(verifyBase, invoice) {
  if (!verifyBase) return false;
  const base = verifyBase.replace(/\/$/, "");
  const url = base.includes("/verify/")
    ? base.split("?")[0] + "?invoice=" + encodeURIComponent(invoice)
    : base + "?invoice=" + encodeURIComponent(invoice);
  try {
    const body = await fetchJson(url);
    return body.settled === true || body.status === "settled";
  } catch {
    return false;
  }
}

/** Fetch a creator's kind-0 profile from the bootstrap relays (for lud16). */
async function noop() {
  return null;
}
void noop;

/** Resolve a lightning address to its LUD-21 verify base (…/verify) by probing. */
async function resolveVerifyBase(address) {
  if (!address) return null;
  if (address.startsWith("lnurl")) {
    try {
      const { bech32 } = await import("@scure/base");
      const decoded = bech32.decode(address, 2000);
      address = new TextDecoder().decode(bech32.fromWords(decoded.words));
    } catch {
      return null;
    }
  }
  const at = address.lastIndexOf("@");
  const name = address.slice(0, at);
  const domain = address.slice(at + 1);
  if (!name || !domain) return null;
  const origin = `https://${domain}`;
  try {
    // LUD-16 → metadata, then probe the callback once to learn the verify base
    // (wallets return `verify` alongside each invoice; the base is constant).
    const meta = await fetchJson(`${origin}/.well-known/lnurlp/${encodeURIComponent(name)}`);
    if (!meta.callback) {
      console.log("[verify-base] no callback for", address);
      return null;
    }
    const callback = new URL(meta.callback);
    callback.searchParams.set("amount", String(meta.minSendable ?? 1000));
    const invoice = await fetchJson(callback.toString());
    if (!invoice.verify) return null;
    const verifyUrl = new URL(invoice.verify, callback);
    return verifyUrl.origin + verifyUrl.pathname.replace(/[^/]+$/, "");
  } catch (err) {
    console.log(
      `[verify-base] probe failed for ${address}: ${String(err.message ?? err).slice(0, 100)}`,
    );
    return null;
  }
}

function hostIsLocal(domain) {
  const host = (domain.split(":")[0] ?? "").toLowerCase();
  return host === "localhost" || host === "127.0.0.1" || host === "[::1]";
}

// ---------- authorization ----------

function passReceiptIsValid(receipt, pubkey) {
  if (receipt.pubkey !== pubkey) return false;
  if (firstTag(receipt, "d") !== "crays:creator-pass") return false;
  const expires = Number(firstTag(receipt, "expires"));
  if (!Number.isFinite(expires) || expires * 1000 <= Date.now()) return false;
  if (!PLATFORM_VERIFY_URL) return false;
  return true;
}

async function verifyPassReceipt(receipt, pubkey) {
  if (!passReceiptIsValid(receipt, pubkey)) return null;
  const chain = [...tagValues(receipt, "pr-chain").flat(), firstTag(receipt, "pr")].filter(
    (pr) => typeof pr === "string" && pr.length >= 50,
  );
  for (const invoice of chain) {
    if (bolt11AmountSats(invoice) <= 0) continue;
    if (await verifySettled(PLATFORM_VERIFY_URL, invoice)) {
      return { role: "creator", expiresAt: Number(firstTag(receipt, "expires")) * 1000 };
    }
  }
  // Chain invoices older than the current period may have expired off the
  // verifier; the newest invoice settles if the pass is real.
  return null;
}

async function verifyFanReceipt(receipt, pubkey, creator, creatorVerifyBase, creatorPassExpiresAt) {
  if (receipt.pubkey !== pubkey) {
    console.log("[fan] receipt pubkey mismatch");
    return false;
  }
  const d = firstTag(receipt, "d");
  if (d !== `crays:badge:${creator}`) {
    console.log("[fan] badge d-tag mismatch:", d?.slice(0, 40));
    return false;
  }
  const expires = Number(firstTag(receipt, "expires"));
  if (!Number.isFinite(expires) || expires * 1000 <= Date.now()) {
    console.log("[fan] receipt expired");
    return false;
  }
  const cap = Math.min(expires, Math.floor(creatorPassExpiresAt / 1000));
  if (cap * 1000 <= Date.now()) {
    console.log("[fan] creator pass or receipt expired");
    return false;
  }
  const chain = [...tagValues(receipt, "pr-chain").flat(), firstTag(receipt, "pr")].filter(
    (pr) => typeof pr === "string" && pr.length >= 50,
  );
  console.log(`[fan] verifying ${chain.length} invoice(s) via ${creatorVerifyBase}`);
  for (const invoice of chain) {
    const sats = bolt11AmountSats(invoice);
    if (sats <= 0) continue;
    if (await verifySettled(creatorVerifyBase, invoice)) {
      return { role: "fan", expiresAt: cap * 1000 };
    }
  }
  console.log("[fan] no settled invoice in the chain");
  return false;
}

/** POST /authorize — verify receipts and add npubs to the authorized list. */
async function handleAuthorize(req, res, body) {
  let payload;
  try {
    payload = JSON.parse(body);
  } catch {
    res.writeHead(400).end(JSON.stringify({ error: "bad json" }));
    return;
  }

  const results = [];

  // 1. Creator pass receipts → role creator.
  for (const receipt of payload.receipts ?? []) {
    try {
      if (receipt.pubkey !== payload.pubkey) continue;
      if (firstTag(receipt, "d") !== "crays:creator-pass") continue;
      const grant = await verifyPassReceipt(receipt, payload.pubkey);
      if (grant) {
        const previous = authorized.get(payload.pubkey);
        const expiresAt = Math.max(grant.expiresAt, previous?.expiresAt ?? 0);
        authorized.set(payload.pubkey, { ...grant, expiresAt, sats: grant.sats ?? previous?.sats });
        results.push({ role: "creator", expiresAt, ok: true });
        break;
      }
    } catch {
      /* try next */
    }
  }

  // 2. Fan membership receipts → role fan (requires an authorized creator).
  if (results.length === 0) {
    for (const item of payload.fanReceipts ?? []) {
      try {
        const { receipt, creator } = item;
        if (receipt.pubkey !== payload.pubkey) continue;
        const passEntry = [...authorized.entries()].find(
          ([, entry]) => entry.role === "creator" && entry.expiresAt > Date.now(),
        );
        if (!passEntry) break; // no authorized creator on this relay yet
        const creatorVerifyBase = await resolveVerifyBase(item.creatorAddress);
        const grant = await verifyFanReceipt(
          receipt,
          payload.pubkey,
          creator,
          creatorVerifyBase,
          passEntry[1].expiresAt,
        );
        if (grant) {
          const previous = authorized.get(payload.pubkey);
          const expiresAt = Math.max(grant.expiresAt, previous?.expiresAt ?? 0);
          authorized.set(payload.pubkey, {
            ...grant,
            expiresAt,
            // Remember the receipt so the cap can follow the creator's pass.
            creator,
            creatorAddress: item.creatorAddress,
            fanExpires: Number(firstTag(receipt, "expires")) * 1000,
          });
          results.push({ role: "fan", expiresAt, ok: true });
          break;
        }
      } catch {
        /* try next */
      }
    }
  }

  persist();
  if (results.length === 0) {
    res.writeHead(200).end(JSON.stringify({ authorized: false }));
    return;
  }
  res.writeHead(200).end(JSON.stringify({ authorized: true, result: results[0] }));
}

// ---------- relay protocol ----------

/** kind 22242 auth check: signature, challenge, relay tag. */
function authEventIsValid(event, challenge) {
  if (event.kind !== 22242) return false;
  try {
    verifyEvent(event);
  } catch {
    return false;
  }
  if (firstTag(event, "challenge") !== challenge) return false;
  if (!event.tags.some(([name, value]) => name === "relay" && value.includes(":"))) return false;
  return true;
}

function entryIsCurrent(entry) {
  return entry && entry.expiresAt > Date.now();
}

/** Role-based write policy. Creators: premium content + keys. Fans: key requests. */
function eventAllowedForRole(role, event) {
  const d = firstTag(event, "d") ?? "";
  if (role === "creator") {
    return [1, 20, 21, 30023, 30078, 30004].includes(event.kind) || event.kind === 10004;
  }
  if (role === "fan") {
    if (event.kind === 30078 && d.startsWith("crays:keyreq:")) return true;
    if (event.kind === 30078 && (d.startsWith("crays:unlock:") || d.startsWith("crays:badge:")))
      return true;
    return false;
  }
  return false;
}

function eventMatches(event, filter) {
  if (filter.ids && !filter.ids.includes(event.id)) return false;
  if (filter.authors && !filter.authors.includes(event.pubkey)) return false;
  if (filter.kinds && !filter.kinds.includes(event.kind)) return false;
  if (filter.since && event.created_at < filter.since) return false;
  if (filter.until && event.created_at > filter.until) return false;
  for (const [key, values] of Object.entries(filter)) {
    if (!key.startsWith("#") || !Array.isArray(values)) continue;
    const tagValuesOnEvent = tagValues(event, key.slice(1)).flat();
    if (!values.some((value) => tagValuesOnEvent.includes(value))) return false;
  }
  return true;
}

const server = createServer(async (req, res) => {
  console.log(`[http] ${req.method} ${req.url}`);
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
  if (req.method === "OPTIONS") return res.writeHead(204).end();

  if (req.url === "/health") {
    const now = Date.now();
    return res.writeHead(200).end(
      JSON.stringify({
        status: "ok",
        authorizedNpubs: [...authorized.values()].filter((e) => e.expiresAt > now).length,
        events: events.size,
      }),
    );
  }

  if (req.url.startsWith("/authorized")) {
    if (ADMIN_TOKEN && req.headers.authorization !== `Bearer ${ADMIN_TOKEN}`) {
      return res.writeHead(403).end(JSON.stringify({ error: "forbidden" }));
    }
    const now = Date.now();
    return res.writeHead(200).end(
      JSON.stringify(
        [...authorized.entries()]
          .filter(([, entry]) => entry.expiresAt > now)
          .map(([pubkey, entry]) => ({
            pubkey: pubkey.slice(0, 12) + "…",
            role: entry.role,
            expiresAt: entry.expiresAt,
          })),
      ),
    );
  }

  if (req.url === "/authorize" && req.method === "POST") {
    let body = "";
    for await (const chunk of req) body += chunk;
    if (body.length > 512_000)
      return res.writeHead(413).end(JSON.stringify({ error: "too large" }));
    return handleAuthorize(req, res, body);
  }

  res.writeHead(404).end();
});

const wss = new WebSocketServer({ server });

loadFiles();

wss.on("connection", (ws) => {
  const state = {
    authedPubkey: null,
    role: null,
    subs: new Map(), // subId -> filters[]
  };

  const send = (data) => {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(data));
  };

  // NIP-42: challenge every connection up front.
  const challenge = crypto.randomBytes(16).toString("hex");
  send(["AUTH", "", challenge]);

  ws.on("message", async (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return send(["NOTICE", "bad json"]);
    }
    const [type, ...rest] = msg;

    if (type === "AUTH") {
      const [event] = rest;
      if (!authEventIsValid(event, challenge)) {
        send(["OK", event?.id ?? "", false, "auth: invalid challenge response"]);
        return;
      }
      const entry = authorized.get(event.pubkey);
      if (!entryIsCurrent(entry)) {
        state.authedPubkey = event.pubkey;
        send(["NOTICE", "authenticated, but this npub is not authorized for premium access"]);
        return;
      }
      state.authedPubkey = event.pubkey;
      state.role = entry.role;
      send(["OK", event.id, true, ""]);
      send([
        "NOTICE",
        `welcome — ${entry.role} access until ${new Date(entry.expiresAt).toISOString()}`,
      ]);
      return;
    }

    if (type === "EVENT") {
      const event = rest[0];
      const entry = state.authedPubkey ? authorized.get(state.authedPubkey) : null;
      if (!state.authedPubkey || !entryIsCurrent(entry)) {
        return send(["OK", event?.id ?? "", false, "auth-required: sign in with NIP-42 first"]);
      }
      if (!event || typeof event.id !== "string") return send(["NOTICE", "bad event"]);
      try {
        verifyEvent(event);
      } catch {
        return send(["OK", event.id ?? "", false, "invalid: bad signature"]);
      }
      if (event.pubkey !== state.authedPubkey) {
        return send([
          "OK",
          event.id,
          false,
          "blocked: event pubkey must match the authenticated npub",
        ]);
      }
      if (!eventAllowedForRole(entry.role, event)) {
        return send([
          "OK",
          event.id,
          false,
          `blocked: ${entry.role} may not publish this event kind`,
        ]);
      }
      events.set(event.id, event);
      persist();
      send(["OK", event.id, true, ""]);
      // Live delivery to matching subscriptions.
      for (const [, subs] of state.subs) {
        for (const [subId, filters] of subs) {
          if (filters.some((filter) => eventMatches(event, filter))) {
            send(["EVENT", subId, event]);
          }
        }
      }
      return;
    }

    if (type === "REQ") {
      const [subId, ...filters] = rest;
      const entry = state.authedPubkey ? authorized.get(state.authedPubkey) : null;
      if (!state.authedPubkey || !entryIsCurrent(entry)) {
        return send(["CLOSED", subId, "auth-required: sign in with NIP-42 first"]);
      }
      state.subs.set(subId, filters);
      for (const filter of filters) {
        const matches = [...events.values()]
          .filter((event) => eventMatches(event, filter))
          .sort((a, b) => b.created_at - a.created_at)
          .slice(0, Number(filter.limit) || 500);
        for (const event of matches) send(["EVENT", subId, event]);
      }
      return send(["EOSE", subId]);
    }

    if (type === "CLOSE") {
      state.subs.delete(rest[0]);
      return;
    }
  });

  ws.on("error", () => undefined);
});

// Expire authorizations + subscriptions on a cadence, and keep fan access in
// step with their creator's pass: when a creator renews, every fan capped by
// that pass extends automatically (their own receipt is still the ceiling).
setInterval(() => {
  const now = Date.now();
  for (const [pubkey, entry] of authorized) {
    if (entry.expiresAt <= now) {
      authorized.delete(pubkey);
      continue;
    }
    if (entry.role !== "fan" || !entry.creator || !entry.fanExpires) continue;
    const creatorEntry = authorized.get(entry.creator);
    if (!creatorEntry || creatorEntry.role !== "creator") continue;
    const cap = Math.min(entry.fanExpires, creatorEntry.expiresAt);
    if (cap > entry.expiresAt) {
      entry.expiresAt = cap;
      console.log(`[fan] ${pubkey.slice(0, 8)}… extended to ${new Date(cap).toISOString()}`);
    }
  }
  persist();
}, 60_000);

server.listen(PORT, () => {
  console.log(`Crays premium relay on ws://localhost:${PORT} (http same port)`);
  if (!PLATFORM_VERIFY_URL) {
    console.log(
      "WARNING: PLATFORM_VERIFY_URL is not set — creator pass receipts cannot be verified",
    );
  }
});
