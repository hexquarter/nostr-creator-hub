# Crays premium relay

A small NIP-42 authenticated relay that gives paying creators and their
subscribers a fast lane for premium content: publishing members-only posts,
serving decryption keys, requesting keys and reading premium content.

## How access works

Access is granted by **receipts**, not by trust:

1. The app publishes the same signed kind-30078 receipts it uses everywhere
   (creator pass `crays:creator-pass`, fan memberships `crays:badge:<creator>`,
   single-post unlocks `crays:unlock:<postId>`).
2. The client POSTs those receipts to `POST /authorize`.
3. The server verifies signatures and replays each invoice chain against the
   matching LUD-21 verify endpoint:
   - creator passes against `PLATFORM_VERIFY_URL` (Crays' own verifier —
     server-configured, so it cannot be spoofed by the client);
   - fan memberships against the **creator's** verify endpoint (resolved from
     the creator's Lightning address), capped by that creator's pass expiry.
4. The verified npub is added to the authorized list until the receipt expires.
5. The client's relay connections authenticate with NIP-42 (kind 22242 signed
   by that npub) and get role-based write access:
   - `creator`: premium posts, pricing, key deliveries;
   - `fan`: key requests, unlock/badge receipts.

Everything sensitive is still end-to-end encrypted (members-only text, keys,
DMs) — the relay is a latency and reliability upgrade, not a privacy boundary.
If the relay is down, the app degrades gracefully to the public relays.

## Running

```bash
npm install
PLATFORM_VERIFY_URL=https://your-verifier.example/verify \
PORT=7778 \
node server.mjs
```

| Env | Purpose |
| --- | --- |
| `PORT` | WS + HTTP port (default 7778) |
| `PLATFORM_VERIFY_URL` | LUD-21 verify base used to settle creator-pass invoices (accepts `?invoice=`). Required to authorize creators. |
| `AUTHORIZED_FILE` | Authorized-npub persistence (default `./authorized.json`) |
| `EVENTS_FILE` | Event persistence (default `./events.json`) |
| `ADMIN_TOKEN` | Optional bearer token for `GET /authorized` |
| `INSECURE_TLS=1` | Accept self-signed verifier certificates (regtest only) |

Put it behind Caddy/nginx with TLS for real deployments:

```
wss://premium.yourdomain.com  ->  localhost:7778
```

## HTTP endpoints

- `GET /health` — status + counters
- `POST /authorize` — verify receipts and authorize an npub
- `GET /authorized` — current authorized npubs (with `ADMIN_TOKEN`)

## Client wiring

The app connects when `VITE_PREMIUM_RELAY` is set at build/dev time:

```bash
VITE_PREMIUM_RELAY=wss://premium.yourdomain.com yarn dev
```

After sign-in (and after every purchase) the app syncs receipts and joins the
relay set; the creator dashboard shows the fast-lane status.
