// Reconnect a saved probe wallet and print a fresh funding address.
import pkg from "@breeztech/breez-sdk-spark/nodejs";
import fs from "node:fs";

const [who, kind] = process.argv.slice(2); // who: fan|creator, kind: bitcoin|spark
const seeds = JSON.parse(fs.readFileSync(new URL("./probe-seeds.json", import.meta.url), "utf8"));
const mnemonic = seeds[`${who.toUpperCase()}_MNEMONIC`];
if (!mnemonic) throw new Error("unknown wallet " + who);

await pkg.start();
const config = pkg.defaultConfig("regtest");
delete config.apiKey;
const sdk = await pkg.connect({
  config,
  seed: { type: "mnemonic", mnemonic },
  storageDir: `/tmp/spark-probe-${who}`,
});
const info = await sdk.getInfo({ ensureSynced: true });
console.error(`balance: ${info.balanceSats}`);
if (kind === "bitcoin") {
  const addr = await sdk.receivePayment({ paymentMethod: { type: "bitcoinAddress" } });
  console.log(String(addr.paymentRequest));
} else {
  const addr = await sdk.receivePayment({ paymentMethod: { type: "sparkAddress" } });
  console.log(String(addr.paymentRequest));
}
process.exit(0);
