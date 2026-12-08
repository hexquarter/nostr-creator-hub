import { useEffect, useMemo, useState } from "react";
import { Link } from "@tanstack/react-router";
import { Bar, BarChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { Skeleton } from "@/components/ui/skeleton";
import { useUI } from "@/components/modals/ui-provider";
import { useNostr } from "@/components/nostr-provider";
import {
  BADGE_DAYS,
  DEFAULT_BADGE_SATS,
  badgePriceFromNotes,
  fetchCreatorReceipts,
  type MemberReceipt,
  type UnlockReceipt,
} from "@/lib/nostr/badges";
import {
  CREATOR_PASS_DAYS,
  creatorPassDaysLeft,
  isCreatorPassActive,
  useCreatorPass,
} from "@/lib/nostr/creator-pass";
import { emptyProfile, fetchProfiles, type Profile } from "@/lib/nostr/profiles";
import { fetchProfileStats } from "@/lib/nostr/social";
import { fetchFeed, type FeedNote } from "@/lib/nostr/social";
import { fetchZapReceipts, type ZapReceiptSummary } from "@/lib/nostr/zaps";
import { useBtcPrice, formatUsd, satsToUsd } from "@/lib/nostr/price";
import { compactNumber, timeAgo } from "@/lib/format";
import { usePremiumRelayStatus } from "@/lib/nostr/premium-relay";
import { Crown, Loader2, Wallet, Zap } from "lucide-react";

type DashboardStats = { posts: number; followers: number; following: number };

type ActivityItem = {
  at: number;
  sats: number;
  icon: "member" | "unlock" | "zap";
  title: string;
  detail: string;
};

/**
 * Creator dashboard: headline stats, who is paying, what they did recently and
 * how the sats arrived. Everything is read from public Nostr events the fans
 * publish (badge receipts, unlock proofs, zap receipts), so it works with the
 * same self-custodial, no-backend model as the rest of the app.
 */
export function CreatorDashboard() {
  const ui = useUI();
  const nostr = useNostr();
  const creatorPass = useCreatorPass();
  const passActive = isCreatorPassActive(creatorPass);
  const price = useBtcPrice();
  const [stats, setStats] = useState<DashboardStats | null>(null);
  const [notes, setNotes] = useState<FeedNote[] | null>(null);
  const [members, setMembers] = useState<MemberReceipt[] | null>(null);
  const [unlocks, setUnlocks] = useState<UnlockReceipt[] | null>(null);
  const [zaps, setZaps] = useState<ZapReceiptSummary[] | null>(null);
  const [names, setNames] = useState<Record<string, Profile>>({});
  const [loading, setLoading] = useState(false);

  const pubkey = nostr.account?.pubkey;
  const lud16 = nostr.account?.profile.lud16;

  useEffect(() => {
    if (!pubkey) {
      setStats(null);
      setNotes(null);
      setMembers(null);
      setUnlocks(null);
      setZaps(null);
      return;
    }
    let cancelled = false;
    setLoading(true);
    Promise.all([
      fetchProfileStats(pubkey),
      fetchFeed({ authors: [pubkey], includeReplies: false, limit: 100, timeout: 6500 }).catch(
        () => [] as FeedNote[],
      ),
      fetchCreatorReceipts(pubkey, 7000).catch(() => ({ members: [], unlocks: [] })),
      fetchZapReceipts(pubkey, 7000).catch(() => [] as ZapReceiptSummary[]),
    ])
      .then(async ([result, feed, receipts, zapReceipts]) => {
        if (cancelled) return;
        setStats(result);
        setNotes(feed);
        setMembers(receipts.members);
        setUnlocks(receipts.unlocks);
        setZaps(zapReceipts);
        const people = [
          ...receipts.members.map((m) => m.member),
          ...receipts.unlocks.map((u) => u.fan),
          ...zapReceipts.map((z) => z.sender),
        ].filter(Boolean);
        if (people.length > 0) {
          const profileMap = await fetchProfiles(people).catch(() => new Map());
          if (!cancelled && profileMap instanceof Map) {
            const record: Record<string, Profile> = {};
            for (const [key, profile] of profileMap) record[key] = profile;
            setNames(record);
          }
        }
      })
      .catch(() => undefined)
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [pubkey]);

  const premiumPosts = useMemo(() => (notes ?? []).filter((note) => note.premium).length, [notes]);
  const badgePrice = useMemo(() => (notes ? badgePriceFromNotes(notes) : null), [notes]);
  const latestPremium = useMemo(
    () => (notes ?? []).filter((note) => note.premium).sort((a, b) => b.createdAt - a.createdAt)[0],
    [notes],
  );
  const unlockPrice = latestPremium
    ? (latestPremium.premiumUnlockSats ??
      Math.max(21, Math.round((badgePrice ?? DEFAULT_BADGE_SATS) / 10)))
    : null;

  const activeMembers = useMemo(() => {
    const now = Math.floor(Date.now() / 1000);
    return (members ?? []).filter((member) => member.expiresAt > now);
  }, [members]);

  const earnedMemberships = useMemo(
    () => (members ?? []).reduce((sum, member) => sum + member.earnedSats, 0),
    [members],
  );
  const earnedUnlocks = useMemo(
    () => (unlocks ?? []).reduce((sum, unlock) => sum + unlock.sats, 0),
    [unlocks],
  );
  const earnedZaps = useMemo(
    () => (zaps ?? []).reduce((sum, zap) => sum + zap.amountSats, 0),
    [zaps],
  );
  const earnedTotal = earnedMemberships + earnedUnlocks + earnedZaps;

  const daily = useMemo(() => {
    // One bucket per day; membership receipts land on the day their newest
    // invoice was paid.
    const fmt = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });
    const days: {
      label: string;
      memberships: number;
      unlocks: number;
      zaps: number;
    }[] = [];
    const midnight = new Date();
    midnight.setHours(0, 0, 0, 0);
    const start = (i: number) => {
      const d = new Date(midnight);
      d.setDate(d.getDate() - i);
      return d;
    };
    const inDay = (tsSeconds: number, i: number) => {
      const s = start(i).getTime() / 1000;
      const e = s + 86_400;
      return tsSeconds >= s && tsSeconds < e;
    };
    for (let i = 29; i >= 0; i--) {
      const bucket = { memberships: 0, unlocks: 0, zaps: 0 };
      for (const member of members ?? []) {
        if (inDay(member.purchasedAt, i)) bucket.memberships += member.sats || member.earnedSats;
      }
      for (const unlock of unlocks ?? []) {
        if (inDay(unlock.purchasedAt, i)) bucket.unlocks += unlock.sats;
      }
      for (const zap of zaps ?? []) {
        if (inDay(zap.receivedAt, i)) bucket.zaps += zap.amountSats;
      }
      days.push({ label: i % 5 === 0 || i === 0 ? fmt.format(start(i)) : "", ...bucket });
    }
    return days;
  }, [members, unlocks, zaps]);

  const activity = useMemo<ActivityItem[]>(() => {
    const items: ActivityItem[] = [];
    for (const member of (members ?? []).slice(0, 30)) {
      const name = nameFor(names, member.member);
      items.push({
        at: member.purchasedAt,
        sats: member.sats,
        icon: "member",
        title: `${name} joined your membership`,
        detail: `${BADGE_DAYS} days · renews ${new Date(member.expiresAt * 1000).toLocaleDateString()}`,
      });
    }
    for (const unlock of (unlocks ?? []).slice(0, 30)) {
      const name = nameFor(names, unlock.fan);
      items.push({
        at: unlock.purchasedAt,
        sats: unlock.sats,
        icon: "unlock",
        title: `${name} unlocked a post`,
        detail: "One-time purchase",
      });
    }
    for (const zap of (zaps ?? []).slice(0, 30)) {
      const name = zap.sender ? nameFor(names, zap.sender) : "Someone";
      items.push({
        at: zap.receivedAt,
        sats: zap.amountSats,
        icon: "zap",
        title: `${name} zapped you`,
        detail: "Lightning zap",
      });
    }
    return items.sort((a, b) => b.at - a.at).slice(0, 12);
  }, [members, unlocks, zaps, names]);

  if (!nostr.account) {
    return (
      <section className="rounded-2xl bg-white p-5 shadow-card ring-1 ring-black/5 sm:p-6">
        <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between sm:gap-8">
          <div className="min-w-0">
            <h3 className="text-[10px] font-semibold uppercase tracking-wider text-zinc-400">
              Creator dashboard
            </h3>
            <p className="mt-2 text-[15px] font-semibold text-zinc-900">
              Activity, plan and earnings — one place.
            </p>
            <p className="mt-1 max-w-xl text-[12.5px] leading-relaxed text-zinc-500">
              Sign in to see your posts, followers, zaps earned and the Lightning address tied to
              your Nostr key.
            </p>
          </div>
          <div className="shrink-0 sm:w-44">
            <button
              onClick={() => ui.openAuth({ intent: "open your creator dashboard" })}
              className="w-full rounded-xl bg-zinc-100 py-3 text-[13px] font-semibold text-zinc-700 transition-colors hover:bg-zinc-200"
            >
              Sign in
            </button>
            <p className="mt-2 text-center text-[11px] text-zinc-400">
              €49 / month · badge + analytics · 0% platform fees
            </p>
          </div>
        </div>
      </section>
    );
  }

  const chartMax = Math.max(1, ...daily.map((d) => d.memberships + d.unlocks + d.zaps));

  return (
    <section className="rounded-2xl bg-white p-5 shadow-card ring-1 ring-black/5 sm:p-6">
      <div className="flex items-center justify-between">
        <h3 className="text-[10px] font-semibold uppercase tracking-wider text-zinc-400">
          Creator dashboard
        </h3>
        {loading ? (
          <Loader2 className="size-3.5 animate-spin text-zinc-400" />
        ) : (
          <span className="inline-flex items-center gap-1.5 text-[10.5px] font-semibold text-emerald-600">
            <span className="size-1.5 rounded-full bg-emerald-500" /> Live
          </span>
        )}
      </div>

      {/* Earnings headline */}
      <div className="mt-4 flex flex-wrap items-end justify-between gap-3 rounded-xl bg-gradient-to-br from-zinc-900 to-zinc-800 p-4 text-white">
        <div>
          <p className="text-[10px] font-semibold uppercase tracking-wider text-zinc-400">
            Sats earned · all time
          </p>
          <p className="mt-1 text-[26px] font-bold leading-none tracking-tight">
            {loading && members == null ? "—" : compactNumber(earnedTotal)}
            <span className="ml-1.5 text-[13px] font-semibold text-zinc-400">sats</span>
          </p>
          {price && earnedTotal > 0 && (
            <p className="mt-1 text-[11px] text-zinc-400">
              ≈ {formatUsd(satsToUsd(earnedTotal, price))}
            </p>
          )}
        </div>
        <div className="flex gap-5 text-right">
          <MiniStat label="Memberships" sats={earnedMemberships} />
          <MiniStat label="Unlocks" sats={earnedUnlocks} />
          <MiniStat label="Zaps" sats={earnedZaps} />
        </div>
      </div>

      {/* Activity */}
      <div className="mt-4 grid grid-cols-2 gap-2 sm:grid-cols-4">
        <DashboardStat
          label="Members"
          value={members == null ? "—" : compactNumber(activeMembers.length)}
          hint={activeMembers.length > 0 ? "active now" : undefined}
        />
        <DashboardStat label="Followers" value={stats ? compactNumber(stats.followers) : "—"} />
        <DashboardStat label="Posts" value={stats ? compactNumber(stats.posts) : "—"} />
        <DashboardStat label="Members-only" value={compactNumber(premiumPosts)} />
      </div>

      <div className="mt-5 grid grid-cols-1 gap-5 border-t border-zinc-100 pt-4 lg:grid-cols-2">
        {/* Chart */}
        <div>
          <p className="text-[10px] font-semibold uppercase tracking-wider text-zinc-400">
            Sats per day · last 30 days
          </p>
          <div className="mt-2 h-36">
            {loading && members == null ? (
              <Skeleton className="h-full w-full" />
            ) : (
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={daily} margin={{ top: 4, right: 0, bottom: 0, left: -28 }}>
                  <XAxis dataKey="label" tick={{ fontSize: 9 }} tickLine={false} axisLine={false} />
                  <YAxis
                    tick={{ fontSize: 9 }}
                    tickLine={false}
                    axisLine={false}
                    domain={[0, chartMax]}
                  />
                  <Tooltip
                    formatter={(value: number | string, name: string) => [`${value} sats`, name]}
                    contentStyle={{ fontSize: 11, borderRadius: 8, border: "none" }}
                  />
                  <Bar dataKey="memberships" stackId="s" fill="#f59e0b" />
                  <Bar dataKey="unlocks" stackId="s" fill="#0ea5e9" />
                  <Bar dataKey="zaps" stackId="s" fill="#a1a1aa" radius={[2, 2, 0, 0]} />
                </BarChart>
              </ResponsiveContainer>
            )}
          </div>
          <div className="mt-1 flex gap-3 text-[10px] text-zinc-500">
            <Legend color="#f59e0b" label="Memberships" />
            <Legend color="#0ea5e9" label="Post unlocks" />
            <Legend color="#a1a1aa" label="Zaps" />
          </div>
        </div>

        {/* Subscribers */}
        <div>
          <div className="flex items-baseline justify-between">
            <p className="text-[10px] font-semibold uppercase tracking-wider text-zinc-400">
              Subscribers
            </p>
            {activeMembers.length > 0 && (
              <span className="text-[10.5px] text-zinc-400">
                {compactNumber(activeMembers.length)} active
              </span>
            )}
          </div>
          {loading && members == null ? (
            <div className="mt-2 space-y-2">
              <Skeleton className="h-10 w-full" />
              <Skeleton className="h-10 w-full" />
            </div>
          ) : activeMembers.length === 0 ? (
            <p className="mt-2 text-[12px] leading-relaxed text-zinc-400">
              No members yet. Publish members-only content and your first subscribers show up here.
            </p>
          ) : (
            <ul className="mt-2 divide-y divide-zinc-100">
              {activeMembers.slice(0, 5).map((member) => (
                <li key={member.member} className="flex items-center gap-2.5 py-2">
                  <Avatar className="size-8">
                    <AvatarFallback className="bg-brand/10 text-[11px] font-semibold text-brand">
                      {initials(nameFor(names, member.member))}
                    </AvatarFallback>
                  </Avatar>
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-[12.5px] font-semibold text-zinc-900">
                      {nameFor(names, member.member)}
                    </p>
                    <p className="text-[10.5px] text-zinc-400">
                      joined {timeAgo(member.purchasedAt)} ·{" "}
                      {member.sats > 0 ? `${compactNumber(member.sats)} sats` : "renewal"}
                    </p>
                  </div>
                  <div className="text-right">
                    <p className="text-[11px] font-semibold text-emerald-600">
                      {daysLeftIn(member.expiresAt)}d left
                    </p>
                    <p className="text-[10px] text-zinc-400">
                      {compactNumber(member.earnedSats)} sats earned
                    </p>
                  </div>
                </li>
              ))}
            </ul>
          )}
          {activeMembers.length > 5 && (
            <p className="mt-1 text-[10.5px] text-zinc-400">and {activeMembers.length - 5} more</p>
          )}
        </div>
      </div>

      {/* Recent activity */}
      <div className="mt-5 border-t border-zinc-100 pt-4">
        <p className="text-[10px] font-semibold uppercase tracking-wider text-zinc-400">
          Recent activity
        </p>
        {loading && members == null ? (
          <div className="mt-2 space-y-2">
            <Skeleton className="h-9 w-full" />
            <Skeleton className="h-9 w-full" />
            <Skeleton className="h-9 w-full" />
          </div>
        ) : activity.length === 0 ? (
          <p className="mt-2 text-[12px] leading-relaxed text-zinc-400">
            Nothing yet. When someone subscribes, unlocks a post or zaps you, it shows up here.
          </p>
        ) : (
          <ul className="mt-2 divide-y divide-zinc-100">
            {activity.map((item, index) => (
              <li key={`${item.at}-${index}`} className="flex items-center gap-3 py-2">
                <span
                  className={`grid size-7 shrink-0 place-items-center rounded-lg ${
                    item.icon === "zap" ? "bg-amber-100 text-amber-600" : "bg-brand/10 text-brand"
                  }`}
                >
                  {item.icon === "member" ? (
                    <Crown className="size-3.5" />
                  ) : (
                    <Zap className="size-3.5" />
                  )}
                </span>
                <div className="min-w-0 flex-1">
                  <p className="truncate text-[12.5px] font-medium text-zinc-900">{item.title}</p>
                  <p className="truncate text-[10.5px] text-zinc-400">{item.detail}</p>
                </div>
                <div className="shrink-0 text-right">
                  {item.sats > 0 && (
                    <p className="text-[12px] font-semibold text-zinc-900">
                      +{compactNumber(item.sats)} sats
                    </p>
                  )}
                  <p className="text-[10px] text-zinc-400">{timeAgo(item.at)}</p>
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>

      {/* Plan and receiving */}
      <div className="mt-5 grid grid-cols-1 gap-4 border-t border-zinc-100 pt-4 sm:grid-cols-2 sm:gap-x-8">
        <PremiumRelayRow />
        <DashboardRow
          icon={Crown}
          label="Crays premium"
          value={
            passActive && creatorPass
              ? `Active · ${creatorPassDaysLeft(creatorPass)} days left`
              : "Not active"
          }
          hint={
            passActive
              ? `€49 / month · renews in ${CREATOR_PASS_DAYS} days`
              : "€49 / month badge + analytics · required to sell memberships"
          }
          action={
            <button
              onClick={() => ui.openUpgrade()}
              className="shrink-0 rounded-full bg-amber-500 px-3 py-1.5 text-[11px] font-semibold text-white transition-colors hover:bg-amber-600"
            >
              {passActive ? "Renew" : "Upgrade"}
            </button>
          }
        />
        <DashboardRow
          icon={Wallet}
          label="Lightning address"
          value={lud16 ?? "Not set"}
          hint={
            !lud16
              ? "Add your own address in your profile — other apps pay you there"
              : "Ready to receive zaps"
          }
          mono={!!lud16}
        />
      </div>

      <div className="mt-5 flex flex-col gap-2 sm:flex-row">
        <button
          onClick={() => ui.openCompose({ mode: "post" })}
          className="rounded-xl bg-zinc-900 px-5 py-2.5 text-[12.5px] font-semibold text-white transition-colors hover:bg-black"
        >
          Write a post
        </button>
        <Link
          to="/wallet"
          className="rounded-xl bg-zinc-100 px-5 py-2.5 text-center text-[12.5px] font-semibold text-zinc-700 transition-colors hover:bg-zinc-200"
        >
          Open wallet
        </Link>
      </div>
    </section>
  );
}

// ---------- helpers ----------

function nameFor(names: Record<string, Profile>, pubkey: string) {
  const profile = names[pubkey] ?? emptyProfile(pubkey);
  return profile.displayName || profile.name || profile.handle;
}

function initials(name: string) {
  return name.slice(0, 1).toUpperCase();
}

function daysLeftIn(expiresAt: number) {
  return Math.max(0, Math.ceil((expiresAt * 1000 - Date.now()) / 86_400_000));
}

function MiniStat({ label, sats }: { label: string; sats: number }) {
  return (
    <div>
      <p className="text-[9.5px] font-semibold uppercase tracking-wider text-zinc-500">{label}</p>
      <p className="mt-0.5 text-[13px] font-semibold">{compactNumber(sats)}</p>
    </div>
  );
}

function Legend({ color, label }: { color: string; label: string }) {
  return (
    <span className="inline-flex items-center gap-1">
      <span className="size-2 rounded-sm" style={{ background: color }} /> {label}
    </span>
  );
}

function PremiumRelayRow() {
  const { status, expiresAt } = usePremiumRelayStatus();
  if (status === "disabled") return null;
  const value =
    status === "authorized"
      ? `Authorized · ${new Date(expiresAt).toLocaleDateString()}`
      : status === "connecting"
        ? "Checking…"
        : status === "unauthorized"
          ? "Not authorized"
          : "Offline";
  const hint =
    status === "authorized"
      ? "Premium content flows through the fast lane"
      : status === "unauthorized"
        ? "Buy the badge or a membership to use the fast lane"
        : "The premium relay is unreachable right now";
  return (
    <DashboardRow
      icon={Zap}
      label="Premium relay"
      value={value}
      hint={hint}
      action={
        status === "authorized" ? (
          <span className="inline-flex items-center gap-1 rounded-full bg-emerald-100 px-2.5 py-1 text-[10px] font-semibold text-emerald-700">
            <span className="size-1.5 rounded-full bg-emerald-500" /> fast lane
          </span>
        ) : undefined
      }
    />
  );
}

function DashboardStat({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="rounded-xl bg-zinc-50 p-3 ring-1 ring-zinc-100">
      <p className="text-[10px] font-medium uppercase tracking-wide text-zinc-400">{label}</p>
      <p className="mt-0.5 text-[15px] font-semibold tracking-tight text-zinc-900">{value}</p>
      {hint && <p className="text-[10px] text-emerald-600">{hint}</p>}
    </div>
  );
}

function DashboardRow({
  icon: Icon,
  label,
  value,
  hint,
  mono,
  action,
}: {
  icon: React.ComponentType<{ className?: string }>;
  label: string;
  value: string;
  hint?: string;
  mono?: boolean;
  action?: React.ReactNode;
}) {
  return (
    <div className="flex min-w-0 items-start gap-3">
      <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-brand/10 text-brand">
        <Icon className="size-4" />
      </span>
      <div className="min-w-0 flex-1">
        <p className="text-[10px] font-medium uppercase tracking-wide text-zinc-400">{label}</p>
        <p
          className={`truncate text-[13px] font-semibold text-zinc-900 ${mono ? "font-mono text-[12px]" : ""}`}
        >
          {value}
        </p>
        {hint && <p className="truncate text-[11px] text-zinc-400">{hint}</p>}
      </div>
      {action}
    </div>
  );
}
