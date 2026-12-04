import { createFileRoute, Link } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { PageShell } from "@/components/page-shell";
import { CreatorToolsHero } from "@/components/creator-tools-hero";
import { CreatorDashboard } from "@/components/creator-dashboard";
import { useUI } from "@/components/modals/ui-provider";
import { useNostr } from "@/components/nostr-provider";
import { fetchFeed, fetchProfileStats } from "@/lib/nostr/social";
import {
  BADGE_DAYS,
  DEFAULT_BADGE_SATS,
  badgePriceFromNotes,
  fetchCreatorMembers,
} from "@/lib/nostr/badges";
import {
  CREATOR_PASS_DAYS,
  CREATOR_PASS_USD,
  creatorPassDaysLeft,
  isCreatorPassActive,
  useCreatorPass,
} from "@/lib/nostr/creator-pass";
import { usdToSats, useBtcPrice } from "@/lib/nostr/price";
import { compactNumber } from "@/lib/format";
import {
  Zap,
  Users,
  Link as LinkIcon,
  FileText,
  KeyRound,
  MessageCircle,
  Crown,
  Wallet,
  Loader2,
  Check,
  ArrowRight,
} from "lucide-react";

export const Route = createFileRoute("/premium")({
  head: () => ({
    meta: [
      { title: "Creator tools — Crays" },
      {
        name: "description",
        content:
          "Crays for creators: keep 100% of your earnings with a link-in-bio page, memberships, content gating, analytics and instant payouts — €49/mo Verified Creator Badge.",
      },
    ],
  }),
  component: Premium,
});

const features = [
  {
    icon: LinkIcon,
    title: "Link-in-bio page",
    desc: "A public page where fans can discover you, subscribe and pay in one place.",
  },
  {
    icon: FileText,
    title: "Content & gating",
    desc: "Publish notes and articles, and show or hide posts based on subscription.",
  },
  {
    icon: Zap,
    title: "Instant payouts",
    desc: "Get paid directly with 0% platform fees. Earnings go to you — no 30-day waits.",
  },
  {
    icon: Users,
    title: "Audience you own",
    desc: "Your identity, follows and subscribers live on open Nostr keys — no lock-in.",
  },
  {
    icon: KeyRound,
    title: "Easy fan checkout",
    desc: "Fans can pay with Apple Pay or credit card. No crypto, wallet or seed phrase needed.",
  },
  {
    icon: MessageCircle,
    title: "Encrypted DMs",
    desc: "Private messages with your fans, decrypted only on your device.",
  },
];

const premiumBenefits = [
  "Keep 100% of earnings — 0% platform/content fees (flat €49/mo badge)",
  "Public link-in-bio page for fans to subscribe and pay",
  "Monthly memberships, single-post unlocks & basic content gating",
  "Simple analytics: subscribers, total earnings, subs per day",
  "Free trial link generator to bring in new fans",
  "Fans pay with Apple Pay or credit card — no crypto needed",
];

function Premium() {
  const nostr = useNostr();
  const pass = useCreatorPass();
  const active = isCreatorPassActive(pass);

  return (
    <PageShell wide title="Creator tools">
      {!nostr.account ? (
        <CreatorToolsHero />
      ) : (
        <section className="rounded-2xl bg-zinc-900 p-5 text-white shadow-card sm:p-6">
          <p className="text-[10px] font-semibold uppercase tracking-wider text-amber-200/90">
            Crays for creators
          </p>
          <h2 className="mt-2 text-balance text-[22px] font-semibold leading-tight tracking-tight">
            Your link-in-bio, memberships and earnings — in one place.
          </h2>
          <p className="mt-2 max-w-2xl text-[13px] leading-relaxed text-zinc-300">
            Keep 100% of what you earn. Fans can subscribe or unlock posts (and pay with Apple Pay
            or card — no crypto needed), while you manage subscribers, content gating and analytics
            from this dashboard. Flat €49/mo for your Verified Creator Badge.
          </p>
          {!active && (
            <p className="mt-2 text-[12px] text-zinc-400">
              If you earn €500/mo you save ~€100 in platform fees — pay €49, keep €451. The badge
              pays for itself after 3 fans.
            </p>
          )}
        </section>
      )}

      <PremiumBadgeCard />

      <CreatorDashboard />

      <section>
        <h3 className="text-[10px] font-semibold uppercase tracking-wider text-zinc-400">
          Built for creators (and their fans)
        </h3>
        <div className="mt-3 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {features.map((f) => (
            <div
              key={f.title}
              className="flex items-start gap-3 rounded-xl bg-white p-4 shadow-card ring-1 ring-black/5"
            >
              <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-brand/10 text-brand">
                <f.icon className="size-4" strokeWidth={2.2} />
              </span>
              <div className="min-w-0">
                <h4 className="text-[12.5px] font-semibold text-zinc-900">{f.title}</h4>
                <p className="mt-0.5 text-[11.5px] leading-relaxed text-zinc-500">{f.desc}</p>
              </div>
            </div>
          ))}
        </div>
      </section>

      <section className="rounded-2xl bg-white p-5 shadow-card ring-1 ring-black/5 sm:p-6">
        <h3 className="text-[10px] font-semibold uppercase tracking-wider text-zinc-400">
          Why creators switch
        </h3>
        <ul className="mt-3 grid gap-2 text-[12.5px] leading-relaxed text-zinc-600 sm:grid-cols-2">
          <li>
            <span className="font-semibold text-zinc-900">0% platform fees.</span> Most fan
            platforms take ~20%. On Crays you keep everything except a flat €49/mo badge.
          </li>
          <li>
            <span className="font-semibold text-zinc-900">Instant payouts.</span> No 30-day waiting
            period — earnings go straight to you.
          </li>
          <li>
            <span className="font-semibold text-zinc-900">Own your audience.</span> Your identity
            and follows live on Nostr keys, not inside a walled garden.
          </li>
          <li>
            <span className="font-semibold text-zinc-900">Fans don’t need crypto.</span> They can
            subscribe with Apple Pay or credit card. We handle Bitcoin behind the scenes.
          </li>
        </ul>
      </section>

      <p className="flex items-center justify-center gap-1.5 text-center text-[11.5px] text-zinc-400">
        <LinkIcon className="size-3" />
        {nostr.account
          ? `Signed in as ${nostr.account.npub.slice(0, 12)}…`
          : "Your public link-in-bio & creator dashboard on Nostr"}
      </p>
    </PageShell>
  );
}

/**
 * The Crays premium badge is the platform entitlement that makes a creator
 * able to sell memberships. Until it is active this card is the main thing on
 * the page: what the badge unlocks, the price (free in beta) and one button.
 */
function PremiumBadgeCard() {
  const ui = useUI();
  const nostr = useNostr();
  const pass = useCreatorPass();
  const btc = useBtcPrice();
  const active = isCreatorPassActive(pass);
  const daysLeft = pass ? creatorPassDaysLeft(pass) : CREATOR_PASS_DAYS;
  const sats = usdToSats(CREATOR_PASS_USD, btc);

  return (
    <section className="relative overflow-hidden rounded-2xl bg-gradient-to-br from-zinc-900 via-zinc-900 to-amber-950 text-white shadow-card ring-1 ring-white/10">
      <div
        aria-hidden
        className="pointer-events-none absolute -right-20 -top-24 size-72 rounded-full bg-amber-500/20 blur-3xl"
      />
      <div
        aria-hidden
        className="pointer-events-none absolute -bottom-24 -left-16 size-64 rounded-full bg-brand/20 blur-3xl"
      />

      <div className="relative grid gap-6 p-5 sm:p-6 lg:grid-cols-[1.05fr_1fr] lg:items-center lg:gap-10 lg:p-8">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <span className="inline-flex items-center gap-1.5 rounded-full bg-white/10 px-2.5 py-1 text-[10px] font-bold uppercase tracking-wider text-amber-200 ring-1 ring-white/15">
              <Crown className="size-3" /> Crays premium
            </span>
            {active ? (
              <span className="inline-flex items-center gap-1 rounded-full bg-emerald-400/15 px-2.5 py-1 text-[10px] font-bold uppercase tracking-wider text-emerald-300 ring-1 ring-emerald-400/30">
                <Check className="size-3" /> Active
              </span>
            ) : (
              <span className="text-[10.5px] font-semibold text-white/50">Creator plan</span>
            )}
          </div>

          <h3 className="mt-4 text-balance text-[23px] font-semibold leading-tight tracking-tight sm:text-[26px]">
            {active
              ? "Your Verified Creator Badge is live."
              : "Keep 100% of your earnings — not 80%."}
          </h3>
          <p className="mt-2 max-w-md text-[12.5px] leading-relaxed text-zinc-300">
            {active
              ? "Your link-in-bio, memberships and members-only posts are ready. Fans can pay with Apple Pay or card, and payouts are instant — Crays never takes a cut."
              : "Get the Crays Verified Creator Badge for €49/mo: a public link-in-bio page, memberships, content gating, analytics and instant payouts with 0% platform fees. Fans can pay by card — no crypto needed."}
          </p>

          <div className="mt-5 flex flex-wrap items-end gap-x-2 gap-y-1">
            <span className="text-[28px] font-bold leading-none tracking-tight">
              {active ? `${daysLeft} days` : "€49 / month"}
            </span>
            <span className="pb-0.5 text-[11px] text-zinc-400">
              {active
                ? "left on your badge"
                : sats != null
                  ? `≈ ${sats.toLocaleString()} sats · billed at the live BTC rate`
                  : "flat badge + analytics · no content fees"}
            </span>
          </div>

          <div className="mt-5 flex flex-col gap-2 sm:flex-row sm:items-center">
            {active ? (
              <>
                <button
                  onClick={() => ui.openCompose({ mode: "post" })}
                  className="rounded-xl bg-white px-5 py-3 text-[13px] font-semibold text-zinc-900 transition-colors hover:bg-zinc-100"
                >
                  Write a members-only post
                </button>
                <button
                  onClick={() => ui.openUpgrade()}
                  className="inline-flex items-center justify-center gap-1.5 rounded-xl px-4 py-2 text-[12px] font-semibold text-white/70 transition-colors hover:text-white"
                >
                  Renew badge <ArrowRight className="size-3.5" />
                </button>
              </>
            ) : nostr.account ? (
              <button
                onClick={() => ui.openUpgrade()}
                className="inline-flex items-center justify-center gap-1.5 rounded-xl bg-amber-500 px-5 py-3 text-[13px] font-semibold text-white transition-colors hover:bg-amber-600"
              >
                <Crown className="size-4" /> Get Crays premium
              </button>
            ) : (
              <button
                onClick={() => ui.openAuth({ intent: "activate your Crays premium badge" })}
                className="rounded-xl bg-amber-500 px-5 py-3 text-[13px] font-semibold text-white transition-colors hover:bg-amber-600"
              >
                Create your account
              </button>
            )}
          </div>
          <p className="mt-3 text-[10.5px] text-white/40">
            €49/mo badge · 0% platform fees · instant payouts · your keys stay on your device
          </p>
        </div>

        <ul className="grid gap-2.5 rounded-2xl bg-white/5 p-4 ring-1 ring-white/10 lg:p-5">
          <li className="text-[10px] font-semibold uppercase tracking-wider text-white/50">
            {active ? "Included in your badge" : "What the badge unlocks"}
          </li>
          {premiumBenefits.map((benefit) => (
            <li key={benefit} className="flex items-start gap-2 text-[12.5px] text-zinc-200">
              <Check
                className={`mt-0.5 size-3.5 shrink-0 ${active ? "text-emerald-300" : "text-amber-300"}`}
              />
              <span className="leading-relaxed">{benefit}</span>
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}
