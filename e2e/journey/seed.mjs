// Seeds dummy profiles and content directly on the public relays, as if the
// accounts had existed for a while. Keeps the UI journey focused on the
// interactive flows (sign-in, publishing, purchases, DMs...).
import { finalizeEvent, generateSecretKey, nip19 } from "nostr-tools";
import { SimplePool } from "nostr-tools";
import crypto from "node:crypto";
if (!globalThis.crypto) globalThis.crypto = crypto.webcrypto;
import fs from "node:fs";

const ids = JSON.parse(fs.readFileSync(new URL("./identities.json", import.meta.url), "utf8"));
const sk = (id) => nip19.decode(id.nsec).data;

const RELAYS = [
  "wss://relay.damus.io",
  "wss://nos.lol",
  "wss://relay.primal.net",
  "wss://relay.nostr.band",
];

const pool = new SimplePool();

async function publish(event) {
  const results = await Promise.allSettled(pool.publish(RELAYS, event));
  const ok = results.filter((r) => r.status === "fulfilled").length;
  if (ok === 0) console.log("publish failed everywhere:", event.id);
  return ok;
}

const now = Math.floor(Date.now() / 1000);

// 1. Profiles for fan and friend (creator sets theirs up through the UI).
const profiles = [
  [ids.bolt, { name: "bolt", display_name: "Bolt", about: "Lightning fan on regtest" }],
  [ids.nova, { name: "nova", display_name: "Nova", about: "Just here for the memes" }],
];
for (const [id, meta] of profiles) {
  const ev = finalizeEvent(
    { kind: 0, content: JSON.stringify(meta), tags: [], created_at: now - 60 },
    sk(id),
  );
  console.log(`profile ${meta.name}: accepted by ${await publish(ev)} relays`);
}

// 2. Follow lists: bolt -> aurora & nova; nova -> aurora.
const follow = async (who, keys) => {
  const ev = finalizeEvent(
    {
      kind: 3,
      content: "",
      tags: keys.map((k) => ["p", k]),
      created_at: now - 30,
    },
    sk(who),
  );
  await publish(ev);
};
await follow(ids.bolt, [ids.aurora.pubkey, ids.nova.pubkey]);
await follow(ids.nova, [ids.aurora.pubkey]);
console.log("follow lists seeded");

// 3. A couple of public notes from aurora so the feeds aren't empty.
const notes = [
  "Introducing Aurora: premium fiction, paid in sats. ⚡ First chapter drops this week.",
  "Writers deserve direct support. No middlemen, no ads — just readers who care.",
];
for (let i = 0; i < notes.length; i++) {
  const ev = finalizeEvent(
    { kind: 1, content: notes[i], tags: [], created_at: now - 120 + i * 10 },
    sk(ids.aurora),
  );
  console.log(`aurora note ${i}: accepted by ${await publish(ev)} relays`);
}

await pool.close(RELAYS);
console.log("seed done");
