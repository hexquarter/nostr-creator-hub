import { useSyncExternalStore } from "react";
import type { EventTemplate, NostrEvent } from "nostr-tools";
import { queryEvents } from "./relays";

/**
 * The Crays badge is the platform subscription a creator pays for, monthly, to
 * unlock the paid side of Crays: selling memberships, publishing members-only
 * posts and getting paid by fans.
 *
 * It is separate from the memberships readers buy from a creator, so the two
 * prices never get mixed up: Crays bills the creator, the creator bills their
 * audience.
 */
export type CreatorPass = {
  active: boolean;
  activatedAt: number;
  expiresAt: number;
  plan: "monthly";
  /** Sats actually paid for the current period, when known. */
  sats?: number;
  /** Newest settled BOLT-11 invoice for the current period, when known. */
  invoice?: string;
  /** Older invoices this pass renewed on top of, oldest first. */
  priorInvoices?: string[];
};

export const CREATOR_PASS_DAYS = 30;
/** Crays' monthly price, billed in sats at the live BTC rate. */
export const CREATOR_PASS_USD = 49;

/**
 * Where creators pay for the Crays badge. Point this at the real Crays
 * Lightning address (or LNURL) with `VITE_CRAYS_LIGHTNING_ADDRESS`. There is
 * no default: the platform's own address must be configured explicitly.
 */
export const CREATOR_PASS_ADDRESS =
  (import.meta.env.VITE_CRAYS_LIGHTNING_ADDRESS as string | undefined)?.trim() || "";

/**
 * False while checkout still points at the placeholder address, which cannot
 * issue invoices. The modal shows a setup notice instead of pretending a
 * payment went through.
 */
export const CREATOR_PASS_CONFIGURED = Boolean(
  (import.meta.env.VITE_CRAYS_LIGHTNING_ADDRESS as string | undefined)?.trim(),
);

const STORAGE_PREFIX = "crays.creator-pass.v2";
const LEGACY_STORAGE_KEY = "crays.creator-pass.v1";
const DAY_MS = 24 * 60 * 60 * 1000;

/** The badge belongs to a creator account, not to the device. */
let owner: string | null = null;
let cache: CreatorPass | null | undefined;
const listeners = new Set<() => void>();

function canUseStorage() {
  return typeof window !== "undefined" && !!window.localStorage;
}

function storageKey(pubkey: string) {
  return `${STORAGE_PREFIX}.${pubkey}`;
}

function isPass(value: unknown): value is CreatorPass {
  if (!value || typeof value !== "object") return false;
  const pass = value as Partial<CreatorPass>;
  return (
    pass.active === true &&
    typeof pass.activatedAt === "number" &&
    typeof pass.expiresAt === "number"
  );
}

function parsePass(raw: string | null): CreatorPass | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return isPass(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function load(pubkey: string): CreatorPass | null {
  if (!canUseStorage()) return null;
  try {
    const scoped = window.localStorage.getItem(storageKey(pubkey));
    if (scoped) return parsePass(scoped);
    // Move a badge saved before it was scoped to an account.
    const legacy = window.localStorage.getItem(LEGACY_STORAGE_KEY);
    if (!legacy) return null;
    window.localStorage.removeItem(LEGACY_STORAGE_KEY);
    const pass = parsePass(legacy);
    if (pass) window.localStorage.setItem(storageKey(pubkey), JSON.stringify(pass));
    return pass;
  } catch {
    return null;
  }
}

/** Point the store at the signed-in creator's badge. */
export function setCreatorPassOwner(pubkey: string | null) {
  if (owner === pubkey) return;
  owner = pubkey;
  cache = pubkey ? load(pubkey) : null;
  listeners.forEach((listener) => listener());
}

function persist(pass: CreatorPass | null) {
  cache = pass;
  if (owner && canUseStorage()) {
    try {
      if (pass) window.localStorage.setItem(storageKey(owner), JSON.stringify(pass));
      else window.localStorage.removeItem(storageKey(owner));
    } catch {
      // ignore quota errors
    }
  }
  listeners.forEach((listener) => listener());
}

export function getCreatorPass(): CreatorPass | null {
  if (cache === undefined) cache = owner ? load(owner) : null;
  return cache;
}

export function isCreatorPassActive(pass: CreatorPass | null = getCreatorPass()): boolean {
  return Boolean(pass && pass.active && pass.expiresAt > Date.now());
}

/**
 * Start (or extend) the monthly subscription. Renewing keeps whatever days are
 * left instead of throwing them away.
 *
 * When a signing callback is provided and real sats were paid, a signed
 * receipt (kind 30078, `crays:creator-pass`) is published best-effort so any
 * device — or any client — can pick the pass up from the relays.
 */
export function activateCreatorPass(
  sats?: number,
  opts: {
    invoice?: string;
    signAndPublish?: (template: EventTemplate) => Promise<NostrEvent>;
  } = {},
): CreatorPass {
  const now = Date.now();
  const current = getCreatorPass();
  const start = isCreatorPassActive(current) && current ? current.expiresAt : now;
  const priorInvoices = [
    ...(current?.priorInvoices ?? []),
    ...(current?.invoice ? [current.invoice] : []),
    ...(opts.invoice ? [opts.invoice] : []),
  ]
    .filter(
      (invoice, index, all) => invoice && invoice.length >= 50 && all.indexOf(invoice) === index,
    )
    .slice(-24);
  const pass: CreatorPass = {
    active: true,
    activatedAt: now,
    expiresAt: start + CREATOR_PASS_DAYS * DAY_MS,
    plan: "monthly",
    sats,
    ...(opts.invoice ? { invoice: opts.invoice } : {}),
    ...(priorInvoices.length ? { priorInvoices } : {}),
  };
  persist(pass);
  if (sats && opts.signAndPublish && opts.invoice) {
    void announceCreatorPassReceipt({
      pass,
      signAndPublish: opts.signAndPublish,
    }).catch(() => undefined);
  }
  return pass;
}

export function deactivateCreatorPass() {
  persist(null);
}

export function creatorPassDaysLeft(pass: CreatorPass): number {
  return Math.max(0, Math.ceil((pass.expiresAt - Date.now()) / DAY_MS));
}

const getServerSnapshot = (): CreatorPass | null => null;

export function useCreatorPass(): CreatorPass | null {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getCreatorPass,
    getServerSnapshot,
  );
}

// ---------- Interoperability: the pass lives on Nostr, not on this device ----------

/** Addressable event that records a creator pass, per creator account. */
export const CREATOR_PASS_D_TAG = "crays:creator-pass";
/** Kind 30078 app-data, same as fan badge receipts. */
export const CREATOR_PASS_KIND = 30078;
/** Recognizable content tag, for clients that scan by tag instead of d-tag. */
const CREATOR_PASS_TAG = "crays:creator-pass";

/** D-tag for the pass receipt query. */
function passDTag() {
  return CREATOR_PASS_D_TAG;
}

/**
 * Publish the signed pass receipt so the subscription restores on any device
 * (and any client can read it). The invoice chain rides along, same as fan
 * badges. Best-effort: a relay hiccup must not fail the purchase.
 */
async function announceCreatorPassReceipt(input: {
  pass: CreatorPass;
  signAndPublish: (template: EventTemplate) => Promise<NostrEvent>;
}): Promise<NostrEvent | null> {
  if (!owner) return null;
  const tags: string[][] = [
    ["d", passDTag()],
    ["p", owner],
    ["t", CREATOR_PASS_TAG],
    ["amount", String(input.pass.sats ?? 0)],
    ["expires", String(Math.floor(input.pass.expiresAt / 1000))],
  ];
  if (input.pass.invoice) tags.push(["pr", input.pass.invoice]);
  for (const invoice of input.pass.priorInvoices ?? []) {
    tags.push(["pr-chain", invoice]);
  }
  const event = await input.signAndPublish({
    kind: CREATOR_PASS_KIND,
    created_at: Math.floor(Date.now() / 1000),
    tags,
    content: "",
  });
  return event;
}

/**
 * Pull the creator's pass receipt back from the relays. Adopted when it shows
 * a longer subscription than the device knows about — the local badge and the
 * relay receipt then agree everywhere.
 */
export async function restoreCreatorPassFromRelay(pubkey: string): Promise<CreatorPass | null> {
  if (!pubkey) return null;
  try {
    const events = await queryEvents(
      { kinds: [CREATOR_PASS_KIND], authors: [pubkey], "#d": [passDTag()], limit: 1 },
      { timeout: 6000, fresh: true },
    );
    const event = events[0];
    if (!event) return null;
    const amountTag = event.tags.find(([name]) => name === "amount")?.[1];
    const expiresTag = event.tags.find(([name]) => name === "expires")?.[1];
    const expiresAt = Number(expiresTag) * 1000;
    if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) return null;
    const relayPass: CreatorPass = {
      active: true,
      activatedAt: event.created_at * 1000,
      expiresAt,
      plan: "monthly",
      sats: Number(amountTag) || undefined,
      invoice: event.tags.find(([name]) => name === "pr")?.[1] || undefined,
      priorInvoices:
        event.tags
          .filter(([name]) => name === "pr-chain")
          .map((tag) => tag[1])
          .filter((value) => typeof value === "string" && value.length >= 50) || undefined,
    };
    const local = load(pubkey);
    if (local && isPass(local) && local.expiresAt >= relayPass.expiresAt) return local;
    if (pubkey === owner) persist(relayPass);
    return relayPass;
  } catch {
    return null;
  }
}
