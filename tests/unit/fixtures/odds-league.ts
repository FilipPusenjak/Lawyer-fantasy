/**
 * Builds a win-chance input from a pool, lineups and a schedule the way the
 * odds loader does (projection model at max(1, current week), live points,
 * filing cap already used), without a database. Also a seeded generator for
 * realistically sized pools (bench and scale tests).
 */
import {
  buildOddsInput,
  filingUsedInWeek,
  type OddsInput,
  type OddsMatchup,
} from "@/lib/odds";
import type { CaseOutlook, Milestone } from "@/lib/outlook";
import {
  buildProjectionModel,
  canonicalProjectionInput,
  type ProjectionCase,
  type ProjectionInput,
  type ProjectionLawyer,
  type ProjectionModel,
} from "@/lib/projections";
import { regularSeasonSchedule } from "@/lib/schedule";
import { computeLawyerPoints, round2, type AppearanceInput, type LawyerPoints, type ScoringEventInput } from "@/lib/scoring";
import {
  CASE_TYPES,
  playoffRounds,
  presetScoring,
  regularSeasonWeeks,
  type CaseType,
  type Position,
  type ScheduleSettings,
  type ScoringSettings,
  type Side,
} from "@/lib/settings";
import { addDays, weekOfDate } from "@/lib/time";

export type Pool = Pick<ProjectionInput, "lawyers" | "cases" | "appearances" | "events">;

export const DEFAULT_SCHEDULE: ScheduleSettings = {
  timezone: "America/New_York",
  lockTime: "06:00",
  matchupWeeks: 1,
  regularSeasonMatchups: 4,
  playoffTeams: 0,
  playoffRoundWeeks: 1,
};

export type LeagueSpec = {
  leagueId?: string;
  pool: Pool;
  scoring?: ScoringSettings;
  seasonStart: string;
  schedule?: Partial<ScheduleSettings>;
  /** League-local date; the current week follows from it. */
  today: string;
  lag?: number[];
  /** Saved lineup per team (used for every week unless `starters` is given). */
  teams: Record<string, (string | null)[]>;
  starters?: (teamId: string, week: number) => (string | null)[];
  /** Default: the round-robin regular season, nothing final. */
  matchups?: OddsMatchup[];
  finalized?: ReadonlySet<number>;
  /** Snapshot or override for a team-week (default: live points of its starters). */
  teamWeek?: (teamId: string, week: number) => number | undefined;
  status?: "in_season" | "playoffs";
  seasonEndWeek?: number;
};

export type BuiltLeague = {
  input: OddsInput;
  model: ProjectionModel | null;
  live: Map<string, LawyerPoints>;
  currentWeek: number;
  schedule: ScheduleSettings;
  scoring: ScoringSettings;
};

/** Regular-season rows from the round robin (ids "m<period>-<index>"). */
export function regularMatchups(teamIds: string[], schedule: ScheduleSettings): OddsMatchup[] {
  return regularSeasonSchedule(teamIds, schedule).flatMap((p) =>
    p.pairings.map(
      (x, i): OddsMatchup => ({
        id: `m${String(p.period).padStart(2, "0")}-${i}`,
        period: p.period,
        weekStart: p.weekStart,
        weekEnd: p.weekEnd,
        isPlayoff: false,
        playoffRound: null,
        bracketSlot: null,
        teamAId: x.teamA,
        teamBId: x.teamB,
        isMedian: x.teamB === null,
        isBye: false,
        seedA: null,
        seedB: null,
        final: false,
        scoreA: null,
        scoreB: null,
        winnerTeamId: null,
      }),
    ),
  );
}

export function buildLeague(spec: LeagueSpec): BuiltLeague {
  const scoring = spec.scoring ?? presetScoring("half_ppf");
  const schedule: ScheduleSettings = { ...DEFAULT_SCHEDULE, ...spec.schedule };
  const teamIds = Object.keys(spec.teams);
  const seasonEnd =
    spec.seasonEndWeek ?? regularSeasonWeeks(schedule) + playoffRounds(Math.min(schedule.playoffTeams, teamIds.length)) * schedule.playoffRoundWeeks;
  const cw = weekOfDate(spec.today, spec.seasonStart);
  const first = Math.max(1, cw);
  const { lawyers, cases, appearances, events } = spec.pool;
  const model =
    first <= seasonEnd
      ? buildProjectionModel(
          canonicalProjectionInput({
            lawyers,
            cases,
            appearances,
            events,
            scoring,
            seasonStart: spec.seasonStart,
            historyThroughWeek: cw - 1,
            remainingWeeks: seasonEnd - first + 1,
            targetWeek: first,
          }),
        ).model
      : null;
  const weekOf = (d: string) => weekOfDate(d, spec.seasonStart);
  const live = computeLawyerPoints({ events, appearances, lawyers, scoring, weekOf, totalWeeks: seasonEnd });
  const starters = spec.starters ?? ((t: string) => spec.teams[t]);
  const teamWeek = (t: string, w: number) => {
    const o = spec.teamWeek?.(t, w);
    if (o !== undefined) return o;
    let s = 0;
    for (const id of starters(t, w)) if (id) s += live.get(id)?.byWeek.get(w) ?? 0;
    return round2(s);
  };
  const filingUsed = new Map<number, Map<string, number>>();
  for (let w = 1; w <= cw; w++) filingUsed.set(w, filingUsedInWeek(live, events, w, scoring.firmMultiplier));
  const input = buildOddsInput({
    leagueId: spec.leagueId ?? "league-1",
    status: spec.status ?? "in_season",
    schedule,
    scoring,
    seasonStart: spec.seasonStart,
    teamIds,
    matchups: spec.matchups ?? regularMatchups(teamIds, schedule),
    currentWeek: cw,
    today: spec.today,
    lag: spec.lag ?? [1, ...new Array(14).fill(0)],
    seasonEndWeek: seasonEnd,
    finalizedWeeks: spec.finalized ?? new Set(),
    teamWeek,
    starters,
    filingUsed,
    model,
    poolHasHistory: events.length > 0,
  });
  return { input, model, live, currentWeek: cw, schedule, scoring };
}

// ---------------------------------------------------------------------------
// A realistically sized pool (seeded)
// ---------------------------------------------------------------------------

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const pad = (n: number, width = 3) => String(n).padStart(width, "0");

/**
 * `individuals` lawyers and `firms` firms on `caseCount` cases (about 40%
 * researched, with multi-week and single-day milestones), with approved events
 * from week −8 through `throughWeek`. Dates are relative to `seasonStart`.
 */
export function scalePool(opts: {
  seasonStart: string;
  caseCount: number;
  individuals: number;
  firms: number;
  throughWeek: number;
  seed?: number;
}): Pool {
  const rnd = mulberry32(opts.seed ?? 7);
  const day = (w: number, d = 1) => addDays(opts.seasonStart, (w - 1) * 7 + d);
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)];
  const firms: ProjectionLawyer[] = Array.from({ length: opts.firms }, (_, i) => ({
    id: `f${pad(i + 1)}`,
    name: `Firm ${i + 1}`,
    kind: "firm",
    position: "firm",
    firmId: null,
  }));
  const positions: Exclude<Position, "firm">[] = ["trial", "appellate", "prosecutor", "defense"];
  const individuals: ProjectionLawyer[] = Array.from({ length: opts.individuals }, (_, i) => ({
    id: `l${pad(i + 1)}`,
    name: `Lawyer ${i + 1}`,
    kind: "lawyer",
    position: positions[i % positions.length],
    firmId: rnd() < 0.6 && firms.length ? pick(firms).id : null,
  }));
  const cases: ProjectionCase[] = [];
  const appearances: AppearanceInput[] = [];
  const events: ScoringEventInput[] = [];
  // Every lawyer gets at least one case: deal lawyers round-robin onto case sides, then add co-counsel at random.
  const sides: { caseId: string; side: Side }[] = [];
  for (let i = 1; i <= opts.caseCount; i++) {
    const id = `c${pad(i)}`;
    const caseType: CaseType = CASE_TYPES[i % CASE_TYPES.length];
    const researched = rnd() < 0.4;
    const outlook: CaseOutlook | null = researched
      ? {
          asOf: day(-1, 0),
          stage: "",
          activity: {
            filingsPerWeek: { plaintiff: 2 * rnd(), defendant: 2 * rnd() },
            rulingsPerWeek: { plaintiff: 0.3 * rnd(), defendant: 0.3 * rnd() },
            grantRate: { plaintiff: rnd(), defendant: rnd() },
            basis: "",
          },
          milestones: (
            [
            {
              label: "Decision",
              windowStart: day(2 + Math.floor(rnd() * 10), 0),
              windowEnd: day(14 + Math.floor(rnd() * 10), 6),
              probability: 0.4 + 0.5 * rnd(),
              terminal: true,
              outcomes: [
                { probability: 0.6, label: "For plaintiff", events: [{ type: "verdict_win", side: "plaintiff", lawyerId: null }] },
                { probability: 0.4, label: "For defendant", events: [{ type: "dismissed_favorable", side: "defendant", lawyerId: null }] },
              ],
              sourceUrl: null,
            },
            {
              label: "Hearing",
              windowStart: day(1 + Math.floor(rnd() * 20), 2),
              windowEnd: day(1 + Math.floor(rnd() * 20), 2),
              probability: 0.8,
              terminal: false,
              outcomes: [
                { probability: 0.5, label: "Granted", events: [{ type: "motion_granted", side: "plaintiff", lawyerId: null }] },
                { probability: 0.5, label: "Denied", events: [{ type: "motion_denied", side: "plaintiff", lawyerId: null }] },
              ],
              sourceUrl: null,
            },
            ] satisfies Milestone[]
          ).filter((m) => m.windowEnd >= m.windowStart),
          sources: [],
        }
      : null;
    cases.push({ id, caseType, status: "active", filedOn: null, outlook });
    sides.push({ caseId: id, side: "plaintiff" }, { caseId: id, side: "defendant" });
  }
  const all = [...individuals, ...firms];
  all.forEach((l, i) => {
    const s = sides[i % sides.length];
    appearances.push({ lawyerId: l.id, caseId: s.caseId, side: s.side });
  });
  for (const l of individuals) {
    if (rnd() < 0.5) {
      const s = pick(sides);
      if (!appearances.some((a) => a.lawyerId === l.id && a.caseId === s.caseId)) appearances.push({ lawyerId: l.id, caseId: s.caseId, side: s.side });
    }
  }
  let seq = 0;
  for (let w = -8; w <= opts.throughWeek; w++) {
    for (const s of sides) {
      const filings = Math.floor(rnd() * rnd() * 3);
      for (let k = 0; k < filings; k++) {
        events.push({ id: `e${pad(++seq, 6)}`, type: "filing", customPoints: null, occurredOn: day(w, Math.floor(rnd() * 7)), caseId: s.caseId, side: s.side, lawyerId: null });
      }
      if (rnd() < 0.06) {
        events.push({
          id: `e${pad(++seq, 6)}`,
          type: rnd() < 0.45 ? "motion_granted" : "motion_denied",
          customPoints: null,
          occurredOn: day(w, Math.floor(rnd() * 5)),
          caseId: s.caseId,
          side: s.side,
          lawyerId: null,
        });
      }
    }
  }
  return { lawyers: all, cases, appearances, events };
}

/** Snake-drafted lineups ("t01", "t02", …): `startersPerTeam − 1` individuals in pool order, then one firm each. */
export function draftTeams(pool: Pool, teamCount: number, startersPerTeam: number): Record<string, string[]> {
  const teams: Record<string, string[]> = {};
  const individuals = pool.lawyers.filter((l) => l.kind === "lawyer").map((l) => l.id);
  const firms = pool.lawyers.filter((l) => l.kind === "firm").map((l) => l.id);
  for (let t = 0; t < teamCount; t++) teams[`t${pad(t + 1, 2)}`] = [];
  const names = Object.keys(teams);
  let i = 0;
  for (let round = 0; round < startersPerTeam - 1; round++) {
    for (const name of round % 2 === 0 ? names : [...names].reverse()) teams[name].push(individuals[i++ % individuals.length]);
  }
  names.forEach((name, t) => firms.length && teams[name].push(firms[t % firms.length]));
  return teams;
}
