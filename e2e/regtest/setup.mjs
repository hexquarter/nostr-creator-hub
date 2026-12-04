// One-time regtest setup: fund both lightning nodes, open a channel
// fan -> creator, and record node identities + NWC keys in state.json.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { generateSecretKey, getPublicKey } from "nostr-tools";

const ROOT = path.dirname(new URL(import.meta.url, "file://").pathname);
const LIB = path.join(ROOT, "..", "lib", "node_modules");

function cln(node, ...args) {
  const out = execFileSync(
    "docker",
    ["exec", `crays-lightning-${node}`, "lightning-cli", ...args],
    { encoding: "utf8" },
  );
  return JSON.parse(out);
}

function btc(...args) {
  const out = execFileSync(
    "docker",
    [
      "exec",
      "crays-bitcoind",
      "bitcoin-cli",
      "-regtest",
      "-rpcuser=crays",
      "-rpcpassword=crays",
      ...args,
    ],
    { encoding: "utf8" },
  );
  return JSON.parse(out);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitForRpc(node) {
  for (let i = 0; i < 30; i++) {
    try {
      cln(node, "getinfo");
      return;
    } catch {
      await sleep(1000);
    }
  }
  throw new Error(`lightning-${node} RPC never came up`);
}

const creator = cln("creator", "getinfo");
const fan = cln("fan", "getinfo");
console.log("creator:", creator.id);
console.log("fan:", fan.id);

// 1. Seed fan with on-chain sats (it pays for the channel).
const fanAddr = cln("fan", "newaddr", "bech32").bech32 ?? cln("fan", "newaddr", "bech32").address;
const mined = btc("generatetoaddress", 108, fanAddr);
console.log("mined", mined.length, "blocks to fan");

// 2. Wait for fan to see spendable funds.
for (let i = 0; i < 30; i++) {
  const f = cln("fan", "listfunds");
  const spendable = f.outputs
    .filter((o) => o.status === "confirmed")
    .reduce((sum, o) => sum + Number(o.amount_msat), 0);
  if (spendable > 100_000) {
    console.log("fan spendable msat:", spendable);
    break;
  }
  await sleep(1000);
}

// 3. Open channel fan -> creator.
let channelOk = false;
try {
  const funds = cln("fan", "listfunds");
  const confirmed = funds.outputs
    .filter((o) => o.status === "confirmed")
    .reduce((sum, o) => sum + Number(o.amount_msat), 0);
  if (confirmed > 1_000_000) {
    cln("fan", "connect", `${creator.id}@crays-lightning-creator:9735`);
    const res = cln("fan", "fundchannel", creator.id, "1000000");
    console.log("fundchannel tx:", res.tx);
    btc("generatetoaddress", 6, fanAddr);
    channelOk = true;
  }
} catch (err) {
  console.log("fundchannel step failed (may already exist):", err.message);
}

// 4. Wait for the channel to become active.
for (let i = 0; i < 45 && channelOk; i++) {
  const peers = cln("fan", "listpeers");
  const ch = peers.peers.find((p) => p.id === creator.id)?.channels?.[0];
  if (ch?.state === "CHANNELD_NORMAL") {
    console.log("channel active");
    break;
  }
  await sleep(2000);
}

// 5. Give the creator some on-chain funds too (unused, but realistic).
try {
  const creatorAddr =
    cln("creator", "newaddr", "bech32").bech32 ?? cln("creator", "newaddr", "bech32").address;
  btc("generatetoaddress", 6, creatorAddr);
} catch {
  /* ignore */
}

// 6. Derive the NWC wallet service key for the fan's wallet.
const stateFile = path.join(ROOT, "state.json");
let state = {};
try {
  state = JSON.parse(fs.readFileSync(stateFile, "utf8"));
} catch {
  /* fresh */
}
if (!state.nwc) {
  const sk = generateSecretKey();
  state.nwc = {
    secret: Buffer.from(sk).toString("hex"),
    pubkey: getPublicKey(sk),
    relay: "ws://localhost:7777",
    gatewayPort: 3777,
  };
}
state.creatorNode = creator.id;
state.fanNode = fan.id;
fs.writeFileSync(stateFile, JSON.stringify(state, null, 2));

const uri = `nostr+walletconnect://${state.nwc.pubkey}?relay=${encodeURIComponent(state.nwc.relay)}&secret=${state.nwc.secret}`;
fs.writeFileSync(path.join(ROOT, "nwc-uri.txt"), uri + "\n");
console.log("\nNWC URI:\n" + uri);
console.log("\nState written to", stateFile);
