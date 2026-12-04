// Rebalance the regtest channel: pays fan->creator or creator->fan until both
// sides have at least minSats spendable. Usage: node rebalance.mjs [minSats]
import { execFileSync } from "node:child_process";

const MIN = Number(process.argv[2] ?? 400000);

function cln(node, ...args) {
  const out = execFileSync(
    "docker",
    ["exec", `crays-lightning-${node}`, "lightning-cli", ...args],
    {
      encoding: "utf8",
    },
  );
  try {
    return JSON.parse(out);
  } catch {
    // lightning-cli prefixes some results with human-readable lines
    const i = out.indexOf("{");
    if (i > 0) return JSON.parse(out.slice(i));
    throw new Error(`bad JSON from lightning-cli: ${out.slice(0, 120)}`);
  }
}

const fanSide = Number(cln("fan", "listfunds").channels[0]?.our_amount_msat ?? 0) / 1000;
const total = Number(cln("fan", "listfunds").channels[0]?.amount_msat ?? 0) / 1000;
const creatorSide = total - fanSide;
const CREATOR_FLOOR = 50_000;

console.log(`channel: fan=${fanSide} sats, creator=${creatorSide} sats`);

async function drain(from, to, amountSats) {
  const inv = cln(
    to,
    "invoice",
    `${amountSats * 1000}`,
    `rebalance-${Date.now()}`,
    "rebalance",
    "3600",
  );
  const res = cln(from, "pay", inv.bolt11);
  console.log(`paid ${amountSats} sats ${from} -> ${to}: ${res.status}`);
}

if (fanSide < MIN && creatorSide > CREATOR_FLOOR) {
  await drain("creator", "fan", Math.min(MIN - fanSide, creatorSide - CREATOR_FLOOR));
} else if (creatorSide < MIN && fanSide > CREATOR_FLOOR) {
  await drain("fan", "creator", Math.min(MIN - creatorSide, fanSide - CREATOR_FLOOR));
} else console.log("both sides healthy");
