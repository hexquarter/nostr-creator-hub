// Smoke test: publish + read an event on the local relay.
import { WebSocket } from "ws";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools";
import crypto from "node:crypto";

if (!globalThis.crypto) globalThis.crypto = crypto.webcrypto;

const RELAY = process.env.RELAY ?? "ws://localhost:7777";
const ws = new WebSocket(RELAY);
let subId = "smoke";

const sk = generateSecretKey();
const pk = getPublicKey(sk);
const ev = finalizeEvent(
  {
    kind: 1,
    content: `smoke test ${Date.now()}`,
    tags: [],
    created_at: Math.floor(Date.now() / 1000),
  },
  sk,
);

ws.on("open", () => {
  ws.send(JSON.stringify(["EVENT", ev]));
  ws.send(JSON.stringify(["REQ", subId, { ids: [ev.id] }]));
});

let got = false;
ws.on("message", (data) => {
  const msg = JSON.parse(data.toString());
  const [type] = msg;
  if (type === "OK" && msg[1] === ev.id) {
    console.log("publish OK:", msg[2], msg[3] ?? "");
  } else if (type === "EVENT" && msg[2] === subId) {
    got = true;
    console.log("read back:", msg[3].id === ev.id);
    ws.close();
  }
});
ws.on("close", () => {
  if (!got) console.log("FAILED: could not read event back");
  process.exit(got ? 0 : 1);
});
setTimeout(() => process.exit(1), 5000);
