import { useSyncExternalStore } from "react";
import type { EventTemplate, NostrEvent } from "nostr-tools";
import { queryEvents } from "./relays";
import { amountFromInvoice } from "./zaps";
import type { FeedNote } from "./social";

/**
 * Memberships are the only way into members-only content, and readers have two
 * ways to buy in:
 *
 *   - a membership (the creator's "badge"): one payment unlocks every
 *     members-only post from that creator for 30 days, like a monthly
 *     subscription that has to be renewed by hand.
 *   - a single-post unlock: pay once for one members-only post, keep it
 *     forever.
 *
 * A creator joins the program by publishing a members-only post, which sets
 * the monthly price (and, per post, the single-post price).
 *
 * Purchases are kept on this device and also announced as signed kind-30078
 * events, so a creator can count members and a reader can restore what they
 * bought on another device. The BOLT-11 invoice that settled the purchase
 * rides along in the `pr` tag, which doubles as payment proof when the reader
 * asks the creator for an exclusive post's decryption key. Payments go
 * straight to the creator's Lightning address, so Crays never holds the sats.
 */
export type CreatorBadge = {
  creator: string;
  /** Price paid for the badge, in sats. */
  sats: number;
  purchasedAt: number;
  expiresAt: number;
  /** Newest settled BOLT-11 invoice; the proof the membership was paid. */
  invoice?: string;
  /**
   * Older invoices this membership renewed on top of, oldest first. Together
   * with `invoice` this is the chain every verifier replays to check that
   * `expiresAt` is honest: each settled invoice extends the membership 30
   * days from the later of the previous expiry and its own timestamp.
   */
  priorInvoices?: string[];
};

export const BADGE_DAYS = 30;
export const DEFAULT_BADGE_SATS = 5000;
/** Addressable app-data event that records a badge purchase. */
export const BADGE_ANNOUNCE_KIND = 30078;
const BADGE_ANNOUNCE_TAG = "crays-badge";

const STORAGE_PREFIX = "crays.badges.v2";
const LEGACY_STORAGE_KEY = "crays.badges.v1";
const DAY_MS = 24 * 60 * 60 * 1000;

/** Purchases belong to the signed-in account, not the device. */
let owner: string | null = null;
let cache: CreatorBadge[] | null = null;
const listeners = new Set<() => void>();

function canUseStorage() {
  return typeof window !== "undefined" && !!window.localStorage;
}

function storageKey(pubkey: string) {
  return `${STORAGE_PREFIX}.${pubkey}`;
}

function isBadge(value: unknown): value is CreatorBadge {
  if (!value || typeof value !== "object") return false;
  const badge = value as Partial<CreatorBadge>;
  return (
    typeof badge.creator === "string" &&
    typeof badge.sats === "number" &&
    typeof badge.purchasedAt === "number" &&
    typeof badge.expiresAt === "number" &&
    (badge.priorInvoices === undefined ||
      (Array.isArray(badge.priorInvoices) &&
        badge.priorInvoices.every((item) => typeof item === "string")))
  );
}

function parseBadges(raw: string | null): CreatorBadge[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter(isBadge) : [];
  } catch {
    return [];
  }
}

function load(pubkey: string): CreatorBadge[] {
  if (!canUseStorage()) return [];
  try {
    const scoped = window.localStorage.getItem(storageKey(pubkey));
    if (scoped) return parseBadges(scoped);
    // Move purchases saved before they were scoped to an account.
    const legacy = window.localStorage.getItem(LEGACY_STORAGE_KEY);
    if (!legacy) return [];
    const badges = parseBadges(legacy);
    window.localStorage.removeItem(LEGACY_STORAGE_KEY);
    if (badges.length) window.localStorage.setItem(storageKey(pubkey), JSON.stringify(badges));
    return badges;
  } catch {
    return [];
  }
}

/**
 * Point the store at the signed-in account's purchases. Memberships and
 * single-post unlocks are per-account, so switching accounts must not leak
 * them across.
 */
export function setPurchaseOwner(pubkey: string | null) {
  if (owner === pubkey) return;
  owner = pubkey;
  cache = pubkey ? load(pubkey) : null;
  unlockCache = pubkey ? loadUnlocks(pubkey) : null;
  listeners.forEach((listener) => listener());
  unlockListeners.forEach((listener) => listener());
}

function persist(badges: CreatorBadge[]) {
  cache = badges;
  if (owner && canUseStorage()) {
    try {
      window.localStorage.setItem(storageKey(owner), JSON.stringify(badges));
    } catch {
      // ignore quota errors
    }
  }
  listeners.forEach((listener) => listener());
}

export function isBadgeActive(badge: CreatorBadge | null | undefined) {
  return Boolean(badge && badge.expiresAt > Date.now());
}

export function getBadges(): CreatorBadge[] {
  if (!cache) cache = owner ? load(owner) : [];
  return cache;
}

export function getCreatorBadge(creator: string): CreatorBadge | null {
  return getBadges().find((badge) => badge.creator === creator) ?? null;
}

export function hasCreatorBadge(creator: string | undefined): boolean {
  if (!creator) return false;
  return isBadgeActive(getCreatorBadge(creator));
}

/** A membership may carry at most this many invoices in its renewal chain. */
const MAX_INVOICE_CHAIN = 24;

export function grantCreatorBadge(
  creator: string,
  sats: number,
  days = BADGE_DAYS,
  invoice?: string,
): CreatorBadge {
  const now = Date.now();
  const existing = getCreatorBadge(creator);
  // Renewing extends the current badge instead of losing the remaining days.
  const start = existing && isBadgeActive(existing) ? existing.expiresAt : now;
  // Each payment joins the renewal chain, so verifiers can replay expiry.
  const priorInvoices =
    invoice && invoice !== existing?.invoice
      ? [
          ...(existing?.priorInvoices ?? []),
          ...(existing?.invoice ? [existing.invoice] : []),
        ].slice(-MAX_INVOICE_CHAIN + 1)
      : existing?.priorInvoices;
  const badge: CreatorBadge = {
    creator,
    sats,
    purchasedAt: now,
    expiresAt: start + days * DAY_MS,
    invoice: invoice ?? existing?.invoice,
    priorInvoices,
  };
  persist([...getBadges().filter((item) => item.creator !== creator), badge]);
  return badge;
}

export function revokeCreatorBadge(creator: string) {
  persist(getBadges().filter((badge) => badge.creator !== creator));
}

export function badgeAnnouncementDTag(creator: string) {
  return `crays:badge:${creator}`;
}

function tagValue(event: NostrEvent, name: string) {
  return event.tags.find((tag) => tag[0] === name)?.[1];
}

/**
 * Publish the signed proof of a badge purchase. Best-effort: the badge is
 * already active on this device, so a relay hiccup must not lose it.
 */
export async function announceCreatorBadge(input: {
  creator: string;
  sats: number;
  expiresAt: number;
  invoice?: string;
  /** Older invoices this membership renewed on top of. */
  priorInvoices?: string[];
  signAndPublish: (template: EventTemplate) => Promise<NostrEvent>;
}): Promise<void> {
  const tags: string[][] = [
    ["d", badgeAnnouncementDTag(input.creator)],
    ["p", input.creator],
    ["t", BADGE_ANNOUNCE_TAG],
    ["amount", String(input.sats)],
    ["expires", String(Math.floor(input.expiresAt / 1000))],
  ];
  // The settled invoice(s) let the creator's key server and the keybox verify
  // the payment — and replay the renewal chain — before handing over keys.
  if (input.invoice) tags.push(["pr", input.invoice]);
  if (input.priorInvoices?.length) tags.push(["pr-chain", ...input.priorInvoices]);
  await input.signAndPublish({
    kind: BADGE_ANNOUNCE_KIND,
    created_at: Math.floor(Date.now() / 1000),
    tags,
    content: "",
  });
}

/** How many readers currently hold a creator's badge. */
export async function fetchCreatorMembers(creator: string, timeout = 5000): Promise<number> {
  if (typeof window === "undefined") return 0;
  const { members } = await fetchCreatorReceipts(creator, timeout);
  const now = Math.floor(Date.now() / 1000);
  return members.filter((member) => member.expiresAt > now).length;
}

export type MemberReceipt = {
  member: string;
  /** Sats paid by the newest invoice on the membership. */
  sats: number;
  /** Sats paid across the whole renewal chain. */
  earnedSats: number;
  /** Newest receipt timestamp (unix seconds). */
  purchasedAt: number;
  /** Expiry from the receipt's `expires` tag (unix seconds). */
  expiresAt: number;
  invoiceChain: string[];
};

export type UnlockReceipt = {
  fan: string;
  postId: string;
  sats: number;
  purchasedAt: number;
};

export type CreatorReceipts = {
  /** One entry per member: their newest badge receipt. */
  members: MemberReceipt[];
  /** Single-post unlock proofs fans published against this creator. */
  unlocks: UnlockReceipt[];
};

/**
 * Everything fans have published against this creator: badge receipts
 * (`crays:badge:`) and single-post unlock proofs (`crays:unlock:`). Requests
 * and key deliveries share the kind and are filtered out by d-tag.
 */
export async function fetchCreatorReceipts(
  creator: string,
  timeout = 6000,
): Promise<CreatorReceipts> {
  const empty: CreatorReceipts = { members: [], unlocks: [] };
  if (typeof window === "undefined") return empty;
  const events = await queryEvents(
    { kinds: [BADGE_ANNOUNCE_KIND], "#p": [creator], limit: 500 },
    { timeout, fresh: true },
  );

  const badgeDTag = badgeAnnouncementDTag(creator);
  const newestBadge = new Map<string, NostrEvent>();
  const unlockByFanPost = new Map<string, NostrEvent>();
  for (const event of events) {
    const d = tagValue(event, "d") ?? "";
    if (d === badgeDTag) {
      const current = newestBadge.get(event.pubkey);
      if (!current || current.created_at < event.created_at) newestBadge.set(event.pubkey, event);
    } else if (d.startsWith("crays:unlock:")) {
      const postId = d.slice("crays:unlock:".length);
      if (!postId) continue;
      const slot = `${event.pubkey}:${postId}`;
      const current = unlockByFanPost.get(slot);
      if (!current || current.created_at < event.created_at) unlockByFanPost.set(slot, event);
    }
  }

  const members: MemberReceipt[] = [];
  for (const event of newestBadge.values()) {
    const chain = [
      ...event.tags.filter((tag) => tag[0] === "pr-chain").flatMap((tag) => tag.slice(1)),
      tagValue(event, "pr"),
    ].filter((value): value is string => typeof value === "string" && value.length >= 50);
    const amounts = chain.map((invoice) => amountFromInvoice(invoice)).filter((sats) => sats > 0);
    members.push({
      member: event.pubkey,
      sats: amounts.length ? amounts[amounts.length - 1] : Number(tagValue(event, "amount")) || 0,
      earnedSats: amounts.reduce((sum, sats) => sum + sats, 0),
      purchasedAt: event.created_at,
      expiresAt: Number(tagValue(event, "expires")) || 0,
      invoiceChain: chain,
    });
  }
  members.sort((a, b) => b.purchasedAt - a.purchasedAt);

  const unlocks: UnlockReceipt[] = [...unlockByFanPost.values()]
    .map((event) => ({
      fan: event.pubkey,
      postId: (tagValue(event, "d") ?? "").slice("crays:unlock:".length),
      sats: Number(tagValue(event, "amount")) || 0,
      purchasedAt: event.created_at,
    }))
    .sort((a, b) => b.purchasedAt - a.purchasedAt);

  return { members, unlocks };
}

/** The badge price is set by the creator's latest members-only post. */
export function badgePriceFromNotes(notes: FeedNote[]): number | null {
  const premium = notes.filter((note) => note.premium).sort((a, b) => b.createdAt - a.createdAt)[0];
  return premium?.premiumSats ?? (premium ? DEFAULT_BADGE_SATS : null);
}

// ---------- Program pricing (the creator's customizable defaults) ----------

export type ProgramPricing = {
  /** Monthly membership price, in sats. */
  badgeSats: number;
  /** Per-post unlock price, in sats; null lets posts fall back to a fraction. */
  unlockSats: number | null;
};

const PROGRAM_TAG = "crays-program";

export function programPricingDTag() {
  return "crays:program";
}

/**
 * Publish the creator's program pricing: the monthly membership and per-post
 * unlock prices they chose on their profile. Posts still carry their own
 * prices — this sets the defaults the composer pre-fills and the price fans
 * see when joining from the creator's profile.
 */
export async function announceProgramPricing(input: {
  badgeSats: number;
  unlockSats?: number | null;
  signAndPublish: (template: EventTemplate) => Promise<NostrEvent>;
}): Promise<void> {
  const tags: string[][] = [
    ["d", programPricingDTag()],
    ["t", PROGRAM_TAG],
    ["premium", String(Math.max(1, Math.round(input.badgeSats)))],
  ];
  if (input.unlockSats != null) {
    tags.push(["premium-unlock", String(Math.max(1, Math.round(input.unlockSats)))]);
  }
  await input.signAndPublish({
    kind: BADGE_ANNOUNCE_KIND,
    created_at: Math.floor(Date.now() / 1000),
    tags,
    content: "",
  });
}

/** The creator's published program pricing, or null when they haven't set it. */
export async function fetchProgramPricing(
  creator: string,
  timeout = 5000,
): Promise<ProgramPricing | null> {
  if (typeof window === "undefined") return null;
  const events = await queryEvents(
    { kinds: [BADGE_ANNOUNCE_KIND], authors: [creator], "#d": [programPricingDTag()], limit: 1 },
    { timeout, fresh: true },
  );
  const event = [...events].sort((a, b) => b.created_at - a.created_at)[0];
  if (!event) return null;
  const badgeSats = Number.parseInt(tagValue(event, "premium") ?? "", 10);
  if (!Number.isFinite(badgeSats) || badgeSats <= 0) return null;
  const unlockSats = Number.parseInt(tagValue(event, "premium-unlock") ?? "", 10);
  return {
    badgeSats,
    unlockSats: Number.isFinite(unlockSats) && unlockSats > 0 ? unlockSats : null,
  };
}

export function daysLeft(badge: CreatorBadge): number {
  return Math.max(0, Math.ceil((badge.expiresAt - Date.now()) / DAY_MS));
}

// ---------- Single-post unlocks ----------

export type PostUnlock = {
  postId: string;
  creator: string;
  sats: number;
  purchasedAt: number;
  /** Settled BOLT-11 invoice, when the payment flow captured one. */
  invoice?: string;
};

/** One-off purchases never expire: the post stays readable. */
export const POST_UNLOCK_ANNOUNCE_TAG = "crays-unlock";
const UNLOCK_STORAGE_PREFIX = "crays.post-unlocks.v2";
const LEGACY_UNLOCK_STORAGE_KEY = "crays.post-unlocks.v1";

let unlockCache: PostUnlock[] | null = null;
const unlockListeners = new Set<() => void>();

function isPostUnlock(value: unknown): value is PostUnlock {
  if (!value || typeof value !== "object") return false;
  const unlock = value as Partial<PostUnlock>;
  return (
    typeof unlock.postId === "string" &&
    typeof unlock.creator === "string" &&
    typeof unlock.sats === "number" &&
    typeof unlock.purchasedAt === "number"
  );
}

function parseUnlocks(raw: string | null): PostUnlock[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter(isPostUnlock) : [];
  } catch {
    return [];
  }
}

function unlockStorageKey(pubkey: string) {
  return `${UNLOCK_STORAGE_PREFIX}.${pubkey}`;
}

function loadUnlocks(pubkey: string): PostUnlock[] {
  if (!canUseStorage()) return [];
  try {
    const scoped = window.localStorage.getItem(unlockStorageKey(pubkey));
    if (scoped) return parseUnlocks(scoped);
    const legacy = window.localStorage.getItem(LEGACY_UNLOCK_STORAGE_KEY);
    if (!legacy) return [];
    const unlocks = parseUnlocks(legacy);
    window.localStorage.removeItem(LEGACY_UNLOCK_STORAGE_KEY);
    if (unlocks.length) {
      window.localStorage.setItem(unlockStorageKey(pubkey), JSON.stringify(unlocks));
    }
    return unlocks;
  } catch {
    return [];
  }
}

function persistUnlocks(unlocks: PostUnlock[]) {
  unlockCache = unlocks;
  if (owner && canUseStorage()) {
    try {
      window.localStorage.setItem(unlockStorageKey(owner), JSON.stringify(unlocks));
    } catch {
      // ignore quota errors
    }
  }
  unlockListeners.forEach((listener) => listener());
}

export function getPostUnlocks(): PostUnlock[] {
  if (!unlockCache) unlockCache = owner ? loadUnlocks(owner) : [];
  return unlockCache;
}

export function hasUnlockedPost(postId: string | undefined): boolean {
  if (!postId) return false;
  return getPostUnlocks().some((unlock) => unlock.postId === postId);
}

export function grantPostUnlock(input: {
  postId: string;
  creator: string;
  sats: number;
  invoice?: string;
}): PostUnlock {
  const unlock: PostUnlock = {
    postId: input.postId,
    creator: input.creator,
    sats: input.sats,
    purchasedAt: Date.now(),
    invoice: input.invoice,
  };
  persistUnlocks([...getPostUnlocks().filter((item) => item.postId !== input.postId), unlock]);
  return unlock;
}

export function postUnlockAnnouncementDTag(postId: string) {
  return `crays:unlock:${postId}`;
}

/** Signed proof of a single-post purchase, so it can be restored elsewhere. */
export async function announcePostUnlock(input: {
  postId: string;
  creator: string;
  sats: number;
  invoice?: string;
  signAndPublish: (template: EventTemplate) => Promise<NostrEvent>;
}): Promise<void> {
  const tags: string[][] = [
    ["d", postUnlockAnnouncementDTag(input.postId)],
    ["p", input.creator],
    ["t", POST_UNLOCK_ANNOUNCE_TAG],
    ["e", input.postId],
    ["amount", String(input.sats)],
  ];
  if (input.invoice) tags.push(["pr", input.invoice]);
  await input.signAndPublish({
    kind: BADGE_ANNOUNCE_KIND,
    created_at: Math.floor(Date.now() / 1000),
    tags,
    content: "",
  });
}

/**
 * Restore memberships and single-post unlocks from the announcements this
 * account published, so purchases survive clearing storage or a new device.
 */
export async function syncCreatorPurchases(pubkey: string): Promise<void> {
  if (typeof window === "undefined") return;
  setPurchaseOwner(pubkey);
  const events = await queryEvents(
    {
      kinds: [BADGE_ANNOUNCE_KIND],
      authors: [pubkey],
      "#t": [BADGE_ANNOUNCE_TAG, POST_UNLOCK_ANNOUNCE_TAG],
      limit: 500,
    },
    { timeout: 5000, fresh: true },
  );

  const nextBadges = [...getBadges()];
  const nextUnlocks = [...getPostUnlocks()];
  let badgesChanged = false;
  let unlocksChanged = false;

  for (const event of events) {
    const d = tagValue(event, "d") ?? "";

    if (d.startsWith("crays:unlock:")) {
      const postId = d.slice("crays:unlock:".length);
      const creator = tagValue(event, "p") ?? "";
      if (!postId || !creator) continue;
      const invoice = tagValue(event, "pr") || undefined;
      const index = nextUnlocks.findIndex((unlock) => unlock.postId === postId);
      if (index >= 0) {
        // Backfill the payment proof on a record restored before invoices
        // were recorded, so a later key request can prove the payment.
        if (invoice && !nextUnlocks[index].invoice) {
          nextUnlocks[index] = { ...nextUnlocks[index], invoice };
          unlocksChanged = true;
        }
        continue;
      }
      nextUnlocks.push({
        postId,
        creator,
        sats: Number(tagValue(event, "amount")) || 0,
        purchasedAt: event.created_at * 1000,
        invoice,
      });
      unlocksChanged = true;
      continue;
    }

    if (!d.startsWith("crays:badge:")) continue;
    const creator = d.slice("crays:badge:".length);
    const expiresAt = Number(tagValue(event, "expires")) * 1000;
    if (!creator || !Number.isFinite(expiresAt) || expiresAt <= Date.now()) continue;
    const sats = Number(tagValue(event, "amount")) || 0;
    const index = nextBadges.findIndex((badge) => badge.creator === creator);
    const existing = index >= 0 ? nextBadges[index] : null;
    if (existing && existing.expiresAt >= expiresAt) continue;
    const invoice = tagValue(event, "pr");
    const priorInvoices = event.tags
      .filter((tag) => tag[0] === "pr-chain")
      .flatMap((tag) => tag.slice(1))
      .filter((value) => typeof value === "string" && value.length > 0);
    const badge: CreatorBadge = {
      creator,
      sats,
      purchasedAt: existing?.purchasedAt ?? event.created_at * 1000,
      expiresAt,
      invoice: invoice || existing?.invoice,
      priorInvoices: priorInvoices.length > 0 ? priorInvoices : existing?.priorInvoices,
    };
    if (index >= 0) nextBadges[index] = badge;
    else nextBadges.push(badge);
    badgesChanged = true;
  }

  if (badgesChanged) persist(nextBadges);
  if (unlocksChanged) persistUnlocks(nextUnlocks);
}

// Must be a stable reference: a fresh [] on every render trips React's
// "getServerSnapshot should be cached" warning.
const EMPTY_BADGES: CreatorBadge[] = [];
const getServerSnapshot = (): CreatorBadge[] => EMPTY_BADGES;

export function useCreatorBadges(): CreatorBadge[] {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getBadges,
    getServerSnapshot,
  );
}

const EMPTY_UNLOCKS: PostUnlock[] = [];
const getUnlockServerSnapshot = (): PostUnlock[] => EMPTY_UNLOCKS;

export function usePostUnlocks(): PostUnlock[] {
  return useSyncExternalStore(
    (listener) => {
      unlockListeners.add(listener);
      return () => unlockListeners.delete(listener);
    },
    getPostUnlocks,
    getUnlockServerSnapshot,
  );
}
