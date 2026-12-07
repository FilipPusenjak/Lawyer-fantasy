import "server-only";
import { cache } from "react";
import { unstable_cache } from "next/cache";
import { db } from "@/db";
import { ODDS_MODEL_VERSION, oddsSeed, simulateLeague, type LeagueOdds } from "@/lib/odds";
import { loadOddsInput, oddsFingerprint } from "@/server/services/odds";
import { getScoreboard } from "@/server/services/scores";
import { getLeagueMatchupsCached } from "@/server/services/standings";

/** Entries outlive deployments; keying on the build makes each deploy start clean (one miss per league). */
const BUILD_ID = process.env.VERCEL_GIT_COMMIT_SHA ?? "dev";
/** unstable_cache and cache() don't share an in-flight miss across requests; this does, per instance. */
const inflight = new Map<string, Promise<LeagueOdds>>();
const pause = () => new Promise<void>((resolve) => setImmediate(resolve));

/**
 * Win chances for a league, shared by every component in a request. Call after
 * getLeagueContext (maintenance first). Never rejects: on any error it logs and
 * returns null, and pages render without chances.
 *
 * The cache key is a hash of the exact engine input, so any state change (an
 * approval, a lineup save, a new day) is a new key; no tags or invalidation.
 * Pattern-form revalidatePath("/leagues/[leagueId]", "layout") calls still
 * expire every league page's implicit tag, which makes reads miss after any
 * review in any league, so misses are deduplicated per instance, the
 * simulation yields to the event loop, and callers stream it in <Suspense>.
 */
export const getLeagueOdds = cache(async (leagueId: string): Promise<LeagueOdds | null> => {
  try {
    const [sb, matchups] = await Promise.all([getScoreboard(leagueId), getLeagueMatchupsCached(leagueId)]);
    const input = await loadOddsInput(db, leagueId, new Date(), { sb, matchups });
    if (!input) return null;
    const fp = oddsFingerprint(input);
    const key = `${leagueId}|${fp}`;
    return await unstable_cache(
      () => {
        let p = inflight.get(key);
        if (!p) {
          p = simulateLeague(input, { seed: oddsSeed(leagueId), yieldEvery: 250, pause }).finally(() => inflight.delete(key));
          inflight.set(key, p);
        }
        return p;
      },
      ["league-odds", String(ODDS_MODEL_VERSION), BUILD_ID, leagueId, fp],
      { revalidate: 7 * 24 * 60 * 60 },
    )();
  } catch (e) {
    console.error(`Win chances failed for league ${leagueId}`, e);
    return null; // pages render without chances
  }
});
