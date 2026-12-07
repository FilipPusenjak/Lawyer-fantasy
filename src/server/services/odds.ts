/**
 * Win-chance loader: everything the engine (src/lib/odds.ts) needs for one
 * league, in one round of queries after the league row. The engine input is
 * canonical (sorted, floats rounded), so its hash is the cache key
 * (src/server/odds.ts wraps this with the Next cache).
 *
 * No `server-only` / cookies / next/* so scripts can use it. Accepts `db: DbOrTx`.
 */
import { createHash } from "node:crypto";
import { and, eq, gte, isNotNull, lte } from "drizzle-orm";
import type { DbOrTx } from "@/db";
import { cases, leagues, rosterSpots, scoringEvents, teams, type Matchup } from "@/db/schema";
import type { RosterPlayer } from "@/lib/lineup";
import {
  approvalLagCurve,
  buildOddsInput,
  filingUsedInWeek,
  LAG_SAMPLE_FIRST,
  LAG_SAMPLE_LAST,
  ODDS_SIMS,
  oddsSeed,
  simulatedStarters,
  simulateLeague,
  type LeagueOdds,
  type OddsInput,
  type OddsMatchup,
} from "@/lib/odds";
import { parseCaseOutlook } from "@/lib/outlook";
import { buildProjectionModel, canonicalProjectionInput, rankProjections, type ProjectionModel } from "@/lib/projections";
import { parseLeagueSettings, type CaseType, type LeagueSettings } from "@/lib/settings";
import { addDays, currentWeek, editableWeek, todayIn } from "@/lib/time";
import { leagueClock } from "./lineups";
import { playoffRoundTotal, seasonLength } from "./results";
import { buildScoreboard, type Scoreboard } from "./scores";
import { getLeagueMatchups } from "./standings";

/** The scoreboard parts the loader reads. */
export type OddsScoreboard = Pick<
  Scoreboard,
  "finalizedWeeks" | "live" | "lawyers" | "poolLawyers" | "events" | "appearances" | "starters" | "teamWeek"
>;

export type OddsCaseRow = {
  id: string;
  caseType: CaseType;
  status: "active" | "closed";
  filedOn: string | null;
  /** Raw jsonb; parsed with parseCaseOutlook. */
  outlook: unknown;
};

/** Everything assembleOddsInput reads. */
export type OddsRows = Parameters<typeof assembleOddsInput>[0];

/**
 * The engine input for a league that is in season or in the playoffs, or null
 * when there is nothing to simulate (another status, fewer than 2 teams, no
 * matchups). `pre` takes the request-memoized scoreboard and matchups so pages
 * don't load them twice.
 */
export async function loadOddsInput(
  db: DbOrTx,
  leagueId: string,
  now: Date,
  pre: { sb?: Scoreboard; matchups?: Matchup[] } = {},
): Promise<OddsInput | null> {
  const rows = await loadOddsRows(db, leagueId, now, pre);
  return rows ? assembleOddsInput(rows) : null;
}

/** The queries of loadOddsInput (null for a league that isn't in season or in the playoffs). */
export async function loadOddsRows(
  db: DbOrTx,
  leagueId: string,
  now: Date,
  pre: { sb?: Scoreboard; matchups?: Matchup[] } = {},
): Promise<OddsRows | null> {
  const [league] = await db
    .select({ status: leagues.status, poolId: leagues.poolId, seasonStart: leagues.seasonStart, settings: leagues.settings })
    .from(leagues)
    .where(eq(leagues.id, leagueId));
  if (!league || (league.status !== "in_season" && league.status !== "playoffs")) return null;
  const settings = parseLeagueSettings(league.settings);
  const today = todayIn(settings.schedule.timezone, now);

  const [sb, matchups, teamRows, caseRows, spots, lagSample] = await Promise.all([
    pre.sb ?? buildScoreboard(db, leagueId),
    pre.matchups ?? getLeagueMatchups(db, leagueId),
    db.select({ id: teams.id }).from(teams).where(eq(teams.leagueId, leagueId)),
    db
      .select({ id: cases.id, caseType: cases.caseType, status: cases.status, filedOn: cases.filedOn, outlook: cases.outlook })
      .from(cases)
      .where(eq(cases.poolId, league.poolId)),
    db.select({ teamId: rosterSpots.teamId, lawyerId: rosterSpots.lawyerId }).from(rosterSpots).where(eq(rosterSpots.leagueId, leagueId)),
    // Served by scoring_events_pool_status_idx.
    db
      .select({ occurredOn: scoringEvents.occurredOn, reviewedAt: scoringEvents.reviewedAt })
      .from(scoringEvents)
      .where(
        and(
          eq(scoringEvents.poolId, league.poolId),
          eq(scoringEvents.status, "approved"),
          gte(scoringEvents.occurredOn, addDays(today, -LAG_SAMPLE_FIRST)),
          lte(scoringEvents.occurredOn, addDays(today, -LAG_SAMPLE_LAST)),
          isNotNull(scoringEvents.reviewedAt),
        ),
      ),
  ]);

  return {
    leagueId,
    status: league.status,
    settings,
    seasonStart: league.seasonStart,
    now,
    sb,
    matchups,
    teamIds: teamRows.map((t) => t.id),
    cases: caseRows,
    rosterSpots: spots,
    lagSample,
  };
}

/**
 * The pure part of loadOddsInput (§3.1 steps 4–8): the clock, the approval-lag
 * curve, the projection model for weeks max(1, current week)..season end,
 * starters per team and week (the saved lineup up to the editable week, then
 * the saved lineup with only empty slots filled from the bench by the
 * projection's season rank), the filing cap already used, and buildOddsInput.
 */
export function assembleOddsInput(args: {
  leagueId: string;
  status: "in_season" | "playoffs";
  settings: LeagueSettings;
  seasonStart: string;
  now: Date;
  sb: OddsScoreboard;
  matchups: readonly OddsMatchup[];
  teamIds: readonly string[];
  cases: readonly OddsCaseRow[];
  rosterSpots: readonly { teamId: string; lawyerId: string }[];
  lagSample: readonly { occurredOn: string; reviewedAt: Date | null }[];
}): OddsInput | null {
  const { settings, seasonStart, sb, now } = args;
  const teamIds = [...args.teamIds];
  const matchups = [...args.matchups];
  if (teamIds.length < 2 || matchups.length === 0) return null;

  const tz = settings.schedule.timezone;
  const clock = leagueClock({ seasonStart, settings });
  const today = todayIn(tz, now);
  const cw = currentWeek(now, clock);
  const first = Math.max(1, cw);
  const seasonEnd = seasonLength(settings.schedule, playoffRoundTotal(settings.schedule, teamIds.length, matchups));
  const lag = approvalLagCurve(
    args.lagSample.flatMap((e) => (e.reviewedAt ? [{ occurredOn: e.occurredOn, reviewedAt: e.reviewedAt }] : [])),
    tz,
    today,
    now,
  );

  // Projection model with the in-progress week as its target (not getLeagueProjections, which targets the editable week).
  let model: ProjectionModel | null = null;
  let poolHasHistory = sb.events.length > 0;
  const seasonRank = new Map<string, number>();
  if (first <= seasonEnd) {
    const built = buildProjectionModel(
      canonicalProjectionInput({
        lawyers: [...sb.poolLawyers],
        cases: args.cases.map((c) => ({ ...c, outlook: parseCaseOutlook(c.outlook) })),
        appearances: [...sb.appearances],
        events: [...sb.events],
        scoring: settings.scoring,
        seasonStart,
        historyThroughWeek: cw - 1,
        remainingWeeks: seasonEnd - first + 1,
        targetWeek: first,
      }),
    );
    model = built.model;
    poolHasHistory = built.result.poolHasHistory;
    for (const r of rankProjections(built.result.projections, sb.poolLawyers)) seasonRank.set(r.lawyerId, r.overallRank);
  }

  const rosters = new Map<string, RosterPlayer[]>();
  for (const s of args.rosterSpots) {
    const l = sb.lawyers.get(s.lawyerId);
    if (!l) continue;
    const list = rosters.get(s.teamId) ?? [];
    list.push({ id: l.id, position: l.position, preseasonRank: seasonRank.get(l.id) ?? null });
    rosters.set(s.teamId, list);
  }
  const ew = editableWeek(now, clock);
  const starters = (teamId: string, week: number) =>
    simulatedStarters(week, ew, sb.starters(teamId, week), settings.roster, rosters.get(teamId) ?? []);

  // Raw filing points already credited, for every open week up to the current one and any later week with approved lines.
  const lineWeeks = new Set<number>();
  for (const lp of sb.live.values()) for (const line of lp.lines) lineWeeks.add(line.week);
  const filingUsed = new Map<number, Map<string, number>>();
  for (let w = 1; w <= seasonEnd; w++) {
    if (!sb.finalizedWeeks.has(w) && (w <= cw || lineWeeks.has(w))) {
      filingUsed.set(w, filingUsedInWeek(sb.live, sb.events, w, settings.scoring.firmMultiplier));
    }
  }

  return buildOddsInput({
    leagueId: args.leagueId,
    status: args.status,
    schedule: settings.schedule,
    scoring: settings.scoring,
    seasonStart,
    teamIds,
    matchups,
    currentWeek: cw,
    today,
    lag,
    seasonEndWeek: seasonEnd,
    finalizedWeeks: sb.finalizedWeeks,
    teamWeek: sb.teamWeek,
    starters,
    filingUsed,
    model,
    poolHasHistory,
  });
}

/** Cache key of an input: sha256 of the canonical input (which carries ODDS_MODEL_VERSION) and the simulation count. */
export function oddsFingerprint(input: OddsInput): string {
  return createHash("sha256").update(`${ODDS_SIMS}|`).update(JSON.stringify(input)).digest("hex");
}

/** Uncached win chances (scripts and benchmarks); pages use getLeagueOdds in src/server/odds.ts. */
export async function computeLeagueOdds(db: DbOrTx, leagueId: string, now: Date = new Date()): Promise<LeagueOdds | null> {
  const input = await loadOddsInput(db, leagueId, now);
  return input ? simulateLeague(input, { seed: oddsSeed(leagueId) }) : null;
}
