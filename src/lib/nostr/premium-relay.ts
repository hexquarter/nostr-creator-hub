import { useSyncExternalStore } from "react";
import type { EventTemplate, NostrEvent } from "nostr-tools";
import type { AppSigner } from "./signer";

/**
 * Crays premium relay — a NIP-42 authenticated fast lane for premium content.
 *
 * Creators with an active creator pass and fans with an active membership get
 * their npub added to the relay's authorized list (via its /authorize endpoint,
 * which verifies the same signed receipts the app publishes). Once authorized,
 * the relay joins the account's relay set: premium posts, key deliveries, key
 * requests and discovery queries all flow through it with normal pool
 * semantics, and everything degrades gracefully to the public relays.
 */

const RELAY_URL = (import.meta.env.VITE_PREMIUM_RELAY as string | undefined)?.trim() ?? "";

export type PremiumRelayStatus =
  | "disabled"
  | "connecting"
  | "authorized"
  | "unauthorized"
  | "offline";

type State = {
  signer: AppSigner | null;
  status: PremiumRelayStatus;
  expiresAt: number;
};

const state: State = { signer: null, status: RELAY_URL ? "offline" : "disabled", expiresAt: 0 };
const listeners = new Set<() => void>();
// useSyncExternalStore needs a referentially stable snapshot.
let snapshot: { status: PremiumRelayStatus; expiresAt: number } = {
  status: state.status,
  expiresAt: state.expiresAt,
};

function setStatus(patch: Partial<State>) {
  Object.assign(state, patch);
  if (state.status !== snapshot.status || state.expiresAt !== snapshot.expiresAt) {
    snapshot = { status: state.status, expiresAt: state.expiresAt };
  }
  listeners.forEach((listener) => listener());
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function usePremiumRelayStatus(): { status: PremiumRelayStatus; expiresAt: number } {
  return useSyncExternalStore(
    subscribe,
    () => snapshot,
    () => ({ status: "disabled" as PremiumRelayStatus, expiresAt: 0 }),
  );
}

export function premiumRelayUrl() {
  return RELAY_URL;
}

export function premiumRelayConfigured() {
  return RELAY_URL.length > 0;
}

/** The signing callback the pool uses for NIP-42 challenges on our relay. */
export function premiumRelayAuthSigner(
  url: string,
): ((eventTemplate: EventTemplate) => Promise<NostrEvent>) | null {
  if (!RELAY_URL || !sameHost(url, RELAY_URL)) return null;
  const signer = state.signer;
  if (!signer?.signEvent) return null;
  return (template) => signer.signEvent(template);
}

function sameHost(a: string, b: string) {
  try {
    return new URL(a).host === new URL(b).host;
  } catch {
    return false;
  }
}

/** Http(s) base for the relay's authorize/health endpoints. */
function httpBase() {
  return RELAY_URL.replace(/^ws/, "http").replace(/\/$/, "");
}

/**
 * One-time wiring: register the NIP-42 challenge signer with the relay pool
 * and start watching authorization state to join/leave the relay set.
 */
let initialized = false;
let lastSyncAt = 0;
async function ensureInitialized() {
  if (initialized || !RELAY_URL) return;
  initialized = true;
  const { setDynamicRelays, setRelayAuthHook, setRelayBlockedHook, pool, warmRelays } =
    await import("./relays");
  setRelayAuthHook((url) => premiumRelayAuthSigner(url));
  // The relay reported a stale/missing authorization on publish — re-sync the
  // receipts so a renewal (or the post-restart relay) picks it up.
  setRelayBlockedHook((url, reason) => {
    if (!sameHost(url, RELAY_URL)) return;
    if (Date.now() - lastSyncAt < 60_000) return;
    console.info(`[premium-relay] re-syncing after relay rejection: ${reason.slice(0, 60)}`);
    lastSyncAt = Date.now();
    void syncPremiumRelayAuthorization().catch(() => undefined);
  });
  // React to authorization changes: join the relay set when authorized.
  subscribe(() => {
    if (state.status === "authorized") {
      setDynamicRelays([RELAY_URL]);
      void warmRelays([RELAY_URL]);
      // Reconnect so the pool's existing socket re-auths with fresh rights.
      pool.close([RELAY_URL]);
      void warmRelays([RELAY_URL]);
    } else if (state.status === "unauthorized" || state.status === "disabled") {
      setDynamicRelays([]);
      pool.close([RELAY_URL]);
    }
  });
}

/** Called by the nostr provider on sign-in / sign-out. */
export function setPremiumRelaySigner(signer: AppSigner | null) {
  state.signer = signer;
  if (!RELAY_URL) {
    state.status = "disabled";
    return;
  }
  state.status = signer ? "offline" : "disabled";
  listeners.forEach((listener) => listener());
}

/** Small delay helper (receipt propagation, retries). */
export function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * Verify this account's receipts against the relay's /authorize endpoint and
 * add the npub to the authorized list. Safe to call repeatedly.
 */
export async function syncPremiumRelayAuthorization(): Promise<void> {
  if (!RELAY_URL || !state.signer) return;
  if (!navigator.onLine) return;
  await ensureInitialized();
  lastSyncAt = Date.now();
  // Relay reads can be flaky; a paying user shouldn't stay on the slow lane
  // because one attempt failed — or because the fresh receipt hasn't
  // propagated yet. Retry a few times on any not-yet-authorized outcome.
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) await sleep(5000);
    state.status = "connecting";
    listeners.forEach((listener) => listener());
    try {
      const receipts = await fetchOwnReceipts();
      const response = await fetch(`${httpBase()}/authorize`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          pubkey: receipts.pubkey,
          receipts: receipts.pass ? [receipts.pass] : [],
          fanReceipts: receipts.badges.map((item) => ({
            receipt: item.receipt,
            creator: item.creator,
            creatorAddress: item.address,
          })),
        }),
      });
      const body = (await response.json()) as {
        authorized?: boolean;
        result?: { expiresAt?: number };
      };
      if (body.authorized) {
        setStatus({ status: "authorized", expiresAt: body.result?.expiresAt ?? 0 });
        return;
      }
      setStatus({ status: "unauthorized", expiresAt: 0 });
      return; // receipts verified but not entitled — retrying won't change that
    } catch {
      setStatus({ status: "offline", expiresAt: 0 });
    }
  }
}

/** Fetch this account's signed receipts from the relays. */
async function fetchOwnReceipts(): Promise<{
  pubkey: string;
  pass: NostrEvent | null;
  badges: { receipt: NostrEvent; creator: string; address?: string }[];
}> {
  const signer = state.signer;
  if (!signer) return { pubkey: "", pass: null, badges: [] };
  const pubkey = await signer.getPublicKey();
  const { queryEvents } = await import("./relays");
  const events = await queryEvents(
    { kinds: [30078], authors: [pubkey], limit: 200 },
    { timeout: 6500, fresh: true },
  );
  let pass: NostrEvent | null = null;
  const badges: { receipt: NostrEvent; creator: string; address?: string }[] = [];
  for (const event of events) {
    const d = event.tags.find(([name]) => name === "d")?.[1] ?? "";
    if (d === "crays:creator-pass" && (!pass || event.created_at > pass.created_at)) {
      pass = event;
    } else if (d.startsWith("crays:badge:")) {
      const creator = d.slice("crays:badge:".length);
      if (!creator) continue;
      // Resolve the creator's lightning address so the relay can verify the
      // invoice chain against the creator's own LUD-21 endpoint.
      const address = await creatorAddressFor(creator);
      badges.push({ receipt: event, creator, address });
    }
  }
  return { pubkey, pass, badges };
}

const addressCache = new Map<string, string | null>();

async function creatorAddressFor(creator: string): Promise<string | undefined> {
  if (addressCache.has(creator)) return addressCache.get(creator) ?? undefined;
  try {
    const { fetchProfile } = await import("./profiles");
    const profile = await fetchProfile(creator);
    const address = profile.lud16 || profile.lud06 || undefined;
    addressCache.set(creator, address ?? null);
    return address;
  } catch {
    addressCache.set(creator, null);
    return undefined;
  }
}
