import { createFileRoute } from "@tanstack/react-router";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Loader2, Search, Sparkles } from "lucide-react";
import { LeftSidebar } from "@/components/left-sidebar";
import { RightSidebar } from "@/components/right-sidebar";
import { Composer } from "@/components/composer";
import { FeaturedCreators } from "@/components/featured-creators";
import { PostCard, postFromNote } from "@/components/post-card";
import { MobileNav } from "@/components/mobile-nav";
import { MobileTopBar } from "@/components/mobile-topbar";
import { useNostr } from "@/components/nostr-provider";
import { useUI } from "@/components/modals/ui-provider";
import { fetchFeed, type FeedNote } from "@/lib/nostr/social";
import { primalFeaturedAuthorPubkeys } from "@/lib/nostr/primal-cache";
import { invalidateQueries } from "@/lib/nostr/relays";

export const Route = createFileRoute("/")({
  head: () => ({
    meta: [
      { title: "Crays — A premium Nostr social client for Bitcoin creators" },
      {
        name: "description",
        content:
          "Follow creators, unlock premium content with Apple Pay, card or Lightning, and grow a paid audience on the open Nostr protocol.",
      },
      { property: "og:title", content: "Crays — Nostr for Bitcoin creators" },
      {
        property: "og:description",
        content:
          "Follow creators, unlock premium content with Apple Pay, card or Lightning, and grow a paid audience on the open Nostr protocol.",
      },
      { property: "og:type", content: "website" },
    ],
  }),
  ssr: false,
  component: Home,
});

type Tab = "following";

function Home() {
  const nostr = useNostr();
  const ui = useUI();
  const [tab, setTab] = useState<Tab>("following");
  const [notes, setNotes] = useState<FeedNote[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  const signedOut = !nostr.account;

  const load = useCallback(
    async (signal?: { cancelled: boolean }) => {
      setLoading(true);
      setError("");
      try {
        // Picture-first feed: NIP-68 media and posts carrying images/videos
        // lead, pure-text notes follow — each group newest first.
        const visualFirst = (list: FeedNote[]) => {
          const isVisual = (note: FeedNote) =>
            note.images.length > 0 || note.videos.length > 0 || note.media.length > 0;
          return [...list.filter(isVisual), ...list.filter((note) => !isVisual(note))];
        };
        // The following feed must only ever contain followed authors: when the
        // follow list is empty or quiet we show the empty state instead of
        // substituting random global content. The author filter is capped —
        // relays refuse very large author lists outright.
        if (tab === "following" && nostr.following.length === 0 && nostr.account) {
          setNotes([]);
          return;
        }
        // Signed out: show the latest posts of the most famous content
        // creators (Primal's curated featured-authors list). If the list or
        // the relay read fails, fall back to the global feed.
        if (tab === "following" && nostr.following.length === 0 && !nostr.account) {
          const famous = await primalFeaturedAuthorPubkeys();
          const result = await fetchFeed({
            limit: 60,
            authors: famous.slice(0, 100),
            timeout: 9000,
          });
          const notes = visualFirst(result);
          if (signal?.cancelled) return;
          setNotes(
            notes.length > 0 ? notes : visualFirst(await fetchFeed({ limit: 60, timeout: 9000 })),
          );
          return;
        }
        const authors =
          tab === "following" && nostr.following.length > 0
            ? nostr.following.slice(0, 100)
            : undefined;
        const result = await fetchFeed({ limit: 60, authors, timeout: 9000 });
        if (signal?.cancelled) return;
        setNotes(visualFirst(result));
      } catch (err) {
        if (!signal?.cancelled) {
          setError(err instanceof Error ? err.message : "Relays are taking a moment.");
        }
      } finally {
        if (!signal?.cancelled) setLoading(false);
      }
    },
    // The account decides between the signed-in following feed and the
    // signed-out famous-creators feed.
    [tab, nostr.account, nostr.following],
  );

  useEffect(() => {
    const signal = { cancelled: false };
    void load(signal);
    return () => {
      signal.cancelled = true;
    };
  }, [load]);

  const creators = useMemo(() => {
    const seen = new Set<string>();
    return notes
      .map((note) => note.author)
      .filter((profile) => {
        if (seen.has(profile.pubkey)) return false;
        seen.add(profile.pubkey);
        return true;
      })
      .slice(0, 10);
  }, [notes]);

  return (
    <div className="min-h-screen bg-background">
      <div className="mx-auto grid w-full max-w-[1400px] gap-6 px-4 sm:px-6 lg:grid-cols-[224px_minmax(0,1fr)] lg:gap-8 xl:grid-cols-[224px_minmax(0,1fr)_320px]">
        <LeftSidebar />

        <main className="min-w-0 space-y-6 pb-28 lg:py-6 lg:pb-6">
          <MobileTopBar />
          <div className="hidden lg:block">
            <button
              onClick={ui.openCommandPalette}
              className="relative flex w-full items-center gap-2 rounded-xl bg-white py-2.5 pl-10 pr-3 text-left text-[13px] text-zinc-400 shadow-card ring-1 ring-black/5 transition-colors hover:bg-zinc-50"
            >
              <Search className="pointer-events-none absolute left-3.5 top-1/2 size-4 -translate-y-1/2 text-zinc-400" />
              <span className="flex-1">Search creators, posts, topics…</span>
              <kbd className="hidden rounded bg-zinc-100 px-1.5 py-0.5 font-mono text-[10px] text-zinc-500 sm:inline">
                ⌘K
              </kbd>
            </button>
          </div>

          <header className="hidden items-end justify-between lg:flex">
            <div>
              <h1 className="text-[26px] font-semibold leading-none tracking-tight text-zinc-900">
                Home
              </h1>
              <p className="mt-1.5 text-[13px] text-zinc-500">
                {signedOut
                  ? "Latest posts from the most famous creators on Nostr."
                  : "Only posts from the creators you follow — no algorithm in the way."}
              </p>
            </div>
          </header>

          <FeaturedCreators profiles={creators} notes={notes} />

          {!signedOut && (
            <div className="hidden lg:block">
              <Composer />
            </div>
          )}

          {signedOut && (
            <div>
              <h2 className="text-[17px] font-semibold tracking-tight text-zinc-900">
                Top creators on Nostr
              </h2>
            </div>
          )}

          {loading ? (
            <LoadingFeed />
          ) : error ? (
            <EmptyState
              title="Relays are being slow"
              body={error}
              actionLabel="Try again"
              onAction={() => {
                invalidateQueries();
                void load();
              }}
            />
          ) : notes.length === 0 ? (
            <EmptyState
              title={
                tab === "following" && nostr.account
                  ? "Your following feed is quiet"
                  : "No notes yet"
              }
              body={
                tab === "following" && nostr.account
                  ? "Follow a few creators and their posts will show up here, newest first."
                  : "No notes reached the relays just now. Try again in a moment."
              }
              actionLabel="Discover creators"
              onAction={() => {
                invalidateQueries();
                void load();
              }}
            />
          ) : (
            <div className="space-y-5">
              {notes.map((note) => (
                <PostCard key={note.id} post={postFromNote(note)} />
              ))}
            </div>
          )}
        </main>

        <RightSidebar />
      </div>
      <MobileNav />
    </div>
  );
}

function LoadingFeed() {
  return (
    <div className="space-y-5">
      {[0, 1, 2].map((i) => (
        <div
          key={i}
          className="animate-pulse rounded-2xl bg-white p-5 shadow-card ring-1 ring-black/5 sm:p-6"
        >
          <div className="flex gap-3">
            <div className="size-10 rounded-full bg-zinc-200" />
            <div className="flex-1 space-y-2">
              <div className="h-3 w-32 rounded bg-zinc-200" />
              <div className="h-2.5 w-20 rounded bg-zinc-100" />
            </div>
          </div>
          <div className="mt-4 space-y-2">
            <div className="h-3 w-full rounded bg-zinc-100" />
            <div className="h-3 w-4/5 rounded bg-zinc-100" />
          </div>
        </div>
      ))}
      <p className="flex items-center justify-center gap-2 text-[12px] text-zinc-400">
        <Loader2 className="size-3.5 animate-spin" /> Reading relays…
      </p>
    </div>
  );
}

function EmptyState({
  title,
  body,
  actionLabel,
  onAction,
}: {
  title: string;
  body: string;
  actionLabel: string;
  onAction: () => void;
}) {
  return (
    <div className="rounded-2xl bg-white p-10 text-center shadow-card ring-1 ring-black/5">
      <div className="mx-auto grid size-12 place-items-center rounded-2xl bg-brand/10 text-brand">
        <Sparkles className="size-6" />
      </div>
      <p className="mt-3 text-[15px] font-semibold text-zinc-900">{title}</p>
      <p className="mx-auto mt-1 max-w-sm text-[12.5px] text-zinc-500">{body}</p>
      <button
        onClick={onAction}
        className="mt-4 rounded-full bg-zinc-900 px-4 py-2 text-[12px] font-semibold text-white hover:bg-black"
      >
        {actionLabel}
      </button>
    </div>
  );
}
