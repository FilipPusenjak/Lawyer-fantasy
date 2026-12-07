/**
 * Win-chance timings for every league that is in season or in the playoffs:
 * the hit path (what every page view with chances pays: queries, then parsing
 * outlooks + the projection model + the engine input, then the hash) and the
 * simulation (what a cache miss adds). Read-only. Not part of CI.
 *
 *   npx tsx --env-file=.env.local scripts/bench-odds.ts [leagueId…]
 *
 * To target another database, run `DATABASE_URL=... npx tsx scripts/bench-odds.ts`.
 */
import { inArray } from "drizzle-orm";
import { db } from "@/db";
import { leagues } from "@/db/schema";
import { ODDS_SIMS, oddsSeed, simulateLeague } from "@/lib/odds";
import { assembleOddsInput, loadOddsRows, oddsFingerprint } from "@/server/services/odds";
import { buildScoreboard } from "@/server/services/scores";
import { getLeagueMatchups } from "@/server/services/standings";

const ms = (t: number) => `${(performance.now() - t).toFixed(0)} ms`;

async function main() {
  const only = process.argv.slice(2);
  const rows = await db.select({ id: leagues.id, name: leagues.name, status: leagues.status }).from(leagues).where(inArray(leagues.status, ["in_season", "playoffs"]));
  const targets = only.length ? rows.filter((l) => only.includes(l.id)) : rows;
  if (targets.length === 0) console.log("No league in season or in the playoffs.");
  for (const league of targets) {
    const now = new Date();
    let t = performance.now();
    const [sb, matchups] = await Promise.all([buildScoreboard(db, league.id), getLeagueMatchups(db, league.id)]);
    const tScoreboard = ms(t);
    t = performance.now();
    const data = await loadOddsRows(db, league.id, now, { sb, matchups });
    const tQueries = ms(t);
    if (!data) continue;
    t = performance.now();
    const input = assembleOddsInput(data);
    const tAssemble = ms(t);
    if (!input) {
      console.log(`${league.name} (${league.id}): nothing to simulate`);
      continue;
    }
    t = performance.now();
    const fp = oddsFingerprint(input);
    const tHash = ms(t);
    t = performance.now();
    const odds = await simulateLeague(input, { seed: oddsSeed(league.id) });
    const tSim = ms(t);
    console.log(`${league.name} (${league.id}), ${league.status}, week ${input.currentWeek}`);
    console.log(`  hit path: scoreboard + matchups ${tScoreboard}, other queries ${tQueries}, outlooks + model + input ${tAssemble}, hash ${tHash}`);
    console.log(
      `  miss adds: simulation ${tSim} (${ODDS_SIMS} sims, ${input.sides.length} sides × ${input.simWeeks.length} weeks, ` +
        `${input.players.length} players, ${input.milestones.length} milestones, input ${(JSON.stringify(input).length / 1024).toFixed(0)} KB, ` +
        `${Object.keys(odds.matchups).length} open matchups, key ${fp.slice(0, 12)})`,
    );
  }
}

main().then(
  () => process.exit(0),
  (e) => {
    console.error(e);
    process.exit(1);
  },
);
