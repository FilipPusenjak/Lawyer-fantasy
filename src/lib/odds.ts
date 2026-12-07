/**
 * Win chances: a seeded Monte Carlo over a whole league. Each simulation plays
 * out the rest of the season once, jointly for every team, and the share of
 * simulations each side wins is its chance. Matchup chances (regular season,
 * median games and playoff rows) and season chances (playoffs, title) come from
 * the same simulations.
 *
 * The model, in plain words:
 *
 * 1. Weeks that are over count their approved points. Recent days that the
 *    commissioner has not reviewed yet add a simulated share of the activity
 *    they will probably still get (from the pool's own approval-lag curve), and
 *    the rest of the current week and every later week are simulated.
 * 2. Simulation happens at the case level, shared by everyone on the case, so
 *    co-counsel move together and opposite sides of a ruling move against each
 *    other: a busy-or-quiet multiplier for the whole season, which milestones
 *    happen (when, and with which outcome), when the case ends and when its
 *    phase switches, and docket counts (filings, rulings, other events) per
 *    case side per week with week-to-week noise.
 * 3. Player points per week come from `creditWeek`, which applies the real
 *    scoring rules (the firm multiplier once per event, the weekly filing cap
 *    including what is already used this week) and is tested against
 *    computeLawyerPoints.
 * 4. Each player-week is calibrated so its simulated mean equals the
 *    projection's expectation for that week, up to sampling noise (the
 *    projection blends in the lawyer's own history, which case-level draws
 *    can't reproduce): a scale λ on the docket draws plus a constant from the
 *    draws' exact expectations. Projected totals are those expectations.
 * 5. Team-week totals go on the league's score grid with a shared dither, so
 *    ties happen at a realistic rate. Matchups are settled with the app's own
 *    rules (settleMatchup), standings with its tiebreakers (computeStandings)
 *    and the bracket with firstRoundRows / nextRoundRows.
 *
 * Assumptions: lineups don't change, except that empty slots are filled for
 * weeks that can't be set yet; no waivers or trades. Pending suggestions are
 * not read (only their expected share, via the lag curve). Milestones are
 * independent, as in projections. DOCKET_DISPERSION and CASE_DISPERSION are
 * unvalidated constants; unresearched cases use the default event mix for
 * their type scaled to the pool's mean.
 *
 * Output is a pure function of (input, seed, sims, ODDS_MODEL_VERSION): no
 * Math.random, no clock. Random streams are keyed by case, case side and
 * simulation, so a lineup change only moves the matchups it touches.
 *
 * Pure and framework-free (no database, no Next).
 */
import { firstRoundRows, nextRoundRows, settleMatchup, type RoundMatchup } from "./bracket";
import { autoFillLineup, type RosterPlayer } from "./lineup";
import { DEFAULT_WEEKLY_EVENT_RATES, type CaseRates, type ModelCase, type ProjectionModel } from "./projections";
import { round2, type LawyerPoints, type ScoringEventInput } from "./scoring";
import type { ActivityRates } from "./outlook";
import type { CaseType, RosterSettings, ScheduleSettings, ScoringSettings, Side, ValuedEventType } from "./settings";
import { computeStandings, fnv1a32, type StandingsMatchup } from "./standings";
import { dateToDayNumber, weekStartDate, zonedTimeToUtc } from "./time";

/** Bump whenever the engine, buildOddsInput or the projection model changes the numbers. */
export const ODDS_MODEL_VERSION = 1;
/** Simulations per run (about ±1.1 points at 50%). */
export const ODDS_SIMS = 2000;
/** Shape of the week-to-week activity noise per case side (Gamma(k)/k, mean 1). Unvalidated. */
export const DOCKET_DISPERSION = 1.5;
/** Shape of the season-long activity multiplier per case (Gamma(k)/k, mean 1). Unvalidated. */
export const CASE_DISPERSION = 4;

/** Days of the approval-lag curve: u(0..14), today and the 14 days before it. */
const LAG_DAYS = 14;
/** The lag sample: approved events that happened 15–70 days ago, so lags up to 14 days are fully observed. */
export const LAG_SAMPLE_FIRST = 70;
export const LAG_SAMPLE_LAST = 15;
const LAG_MIN_SAMPLE = 20;
const HOUR_MS = 3_600_000;
/** Bins of the frailty tables. */
const TABLE_BINS = 512;
/** λ is clamped to [0, MAX_LAMBDA]. */
const MAX_LAMBDA = 3;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** The matchup fields the engine reads (a stored matchup row fits). */
export type OddsMatchup = {
  id: string;
  period: number;
  weekStart: number;
  weekEnd: number;
  isPlayoff: boolean;
  playoffRound: number | null;
  bracketSlot: number | null;
  teamAId: string;
  teamBId: string | null;
  isMedian: boolean;
  isBye: boolean;
  seedA: number | null;
  seedB: number | null;
  final: boolean;
  scoreA: number | null;
  scoreB: number | null;
  winnerTeamId: string | null;
};

/** One side's docket pace: filings and rulings per week, and the share of rulings granted. */
export type SideRates = { filings: number; rulings: number; grantRate: number };

/** A lawyer or firm who starts somewhere in a simulated week. Per-week arrays are indexed like `simWeeks`. */
export type OddsPlayer = {
  id: string;
  /** Points per event relative to an individual (firmMultiplier for firms). */
  k: number;
  /** Indices into `sides`: the case sides that score for them. */
  sides: number[];
  /** Milestones (indices into `milestones`) that can credit them, with points per outcome (multiplier included). */
  credits: { milestone: number; points: number[] }[];
  /** Projected docket points (the week's own base; the target week's for weeks before it). */
  base: number[];
  /** Expected milestone points still to score in the week. */
  sched: number[];
  /** Scale on the docket draws (§1.5). */
  lambda: number[];
  /** Raw filing points left under the weekly cap. */
  capLeft: number[];
};

export type OddsSide = {
  caseIndex: number;
  /** 0 = plaintiff, 1 = defendant. */
  side: 0 | 1;
  /** A researched case: the outlook's pace, and the pace after its phase milestone. */
  researched: { before: SideRates; after: SideRates | null } | null;
  /** Any other case: typical filings and other events per week, and the event mix (alias table, values scaled to the pool's mean). */
  typical: { filings: number; others: number; mix: { p: number[]; alias: number[]; values: number[] } } | null;
};

export type OddsCase = {
  id: string;
  /** Approved events show the case has ended. */
  ended: boolean;
  /** Index (into `milestones`) of the live phase milestone, if any. */
  phase: number | null;
  /** An approved event resolved the phase milestone (the later pace applies). */
  phaseResolved: boolean;
  /** Milestones (indices into `milestones`) that can end the case. */
  enders: number[];
  /** Every live milestone of the case (indices into `milestones`), in outlook order. */
  milestones: number[];
};

export type OddsMilestone = {
  caseIndex: number;
  /** Preseason: chance it happens before week 1 (no points). */
  before: number;
  /** Chance it already happened, unseen (no points; only unobservable outcomes). */
  unseen: number;
  /** In season, the current week by day: still to come, past but awaiting approval, past and not seen. */
  cw: { remaining: number; awaiting: number; quiet: number } | null;
  /** [week, chance] for weeks after the current week (from week 1 in preseason). */
  weeks: [number, number][];
  terminal: boolean;
  /** Outcome probabilities normalized to sum to 1. */
  outcomes: { p: number; endsCase: boolean; observable: boolean }[];
};

export type OddsInput = {
  version: number;
  leagueId: string;
  status: "in_season" | "playoffs";
  schedule: Pick<ScheduleSettings, "matchupWeeks" | "regularSeasonMatchups" | "playoffTeams" | "playoffRoundWeeks">;
  /** Sorted. */
  teamIds: string[];
  /** Sorted by period, bracket slot, id. */
  matchups: OddsMatchup[];
  currentWeek: number;
  seasonEndWeek: number;
  /** Simulated weeks, ascending, and each one's docket share (§1.2). */
  simWeeks: number[];
  share: number[];
  /** [team][week − 1] for weeks 1..seasonEndWeek: approved actuals (0 for future weeks). */
  fixed: number[][];
  /** [team][simWeekIndex] → indices into `players`. */
  starters: number[][][];
  players: OddsPlayer[];
  sides: OddsSide[];
  cases: OddsCase[];
  milestones: OddsMilestone[];
  scoring: { perFiling: number; filingWeeklyCap: number; motionGranted: number; motionDenied: number };
  quantum: number;
  dispersion: number;
  caseDispersion: number;
  poolHasHistory: boolean;
};

/**
 * Probabilities 0..1 (4 decimals) and expected range totals: actuals plus the
 * projection for what is left (a median game's projB is the simulated mean of
 * the other teams' median).
 */
export type MatchupOdds = { a: number; tie: number; b: number; projA: number; projB: number };
/** Null = a settled fact or not applicable. */
export type TeamOdds = { playoffs: number | null; title: number | null };
export type LeagueOdds = {
  version: number;
  sims: number;
  currentWeek: number;
  poolHasHistory: boolean;
  /** Some non-final, non-bye matchup is live or upcoming. */
  openRows: boolean;
  /** min(playoffTeams, teamCount); below 2 there are no playoffs. */
  playoffSpots: number;
  /** Keyed by matchup id: every non-final, non-bye row. */
  matchups: Record<string, MatchupOdds>;
  /** Keyed by team id. */
  teams: Record<string, TeamOdds>;
};

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

const compareStrings = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));
/** Floats in the input are rounded to 1e-6, so the fingerprint ignores float noise. */
const r6 = (n: number) => Math.round(n * 1e6) / 1e6 + 0;
const r4 = (n: number) => Math.round(n * 1e4) / 1e4 + 0;
const SIDE_INDEX: Record<Side, 0 | 1> = { plaintiff: 0, defendant: 1 };
const SIDE_OF: Side[] = ["plaintiff", "defendant"];

/** u(a): share of the activity of the day `a` days before today still to count now (0 past 14 days; see approvalLagCurve). */
function lagAt(u: readonly number[], a: number): number {
  return a >= 0 && a <= LAG_DAYS && a < u.length ? u[a] : 0;
}

/** A per-league constant seed, so unrelated state changes don't reshuffle every simulation. */
export function oddsSeed(leagueId: string): number {
  return fnv1a32(`odds|${leagueId}`);
}

// ---------------------------------------------------------------------------
// Score grid
// ---------------------------------------------------------------------------

/**
 * The league's score grid: the largest q that divides (in cents) every value
 * a credited line can take: each valued event type, plain and
 * times the firm multiplier, and the partial filing credit at the cap. Every
 * credited line is round2'ed (scoring.ts), so team-week totals live on it.
 */
export function scoreQuantum(scoring: ScoringSettings): number {
  const perFiling = clamp(scoring.values.filing, 0, scoring.filingWeeklyCap);
  const cents: number[] = [];
  const add = (v: number) => cents.push(Math.round(round2(v) * 100), Math.round(round2(v * scoring.firmMultiplier) * 100));
  for (const [type, v] of Object.entries(scoring.values) as [ValuedEventType, number][]) {
    if (type !== "filing" && v !== 0) add(v);
  }
  if (perFiling > 0) {
    add(perFiling);
    add(scoring.filingWeeklyCap % perFiling);
  }
  let g = 0;
  for (const c of cents) g = gcd(g, Math.abs(c));
  return g > 0 ? g / 100 : 1;
}

function gcd(a: number, b: number): number {
  return b ? gcd(b, a % b) : a;
}

// ---------------------------------------------------------------------------
// Approval lag and the docket share of each week
// ---------------------------------------------------------------------------

/**
 * The not-yet-approved curve u(0..14) as of `now`. For a = 1..14, u(a) is the
 * share of the activity of the day `a` days before today that is still
 * unapproved now; u(0) is the share of today's eventual activity that has not
 * both happened and been approved by now. A lag is measured in hours from the
 * start of the event's day to its approval (league time zone), and `now` in
 * whole hours since the start of today, so approvals made earlier today are
 * not counted again. The sample is approved events that happened 15–70 days
 * before `today`; with fewer than 20 of them nothing counts as pending
 * (u(0) = 1, the rest 0). Rounded to 1e-3.
 */
export function approvalLagCurve(
  sample: readonly { occurredOn: string; reviewedAt: Date }[],
  tz: string,
  today: string,
  now: Date,
): number[] {
  const t = dateToDayNumber(today);
  const dayStart = new Map<string, number>();
  const startOf = (date: string) => {
    let ms = dayStart.get(date);
    if (ms === undefined) {
      ms = zonedTimeToUtc(date, "00:00", tz).getTime();
      dayStart.set(date, ms);
    }
    return ms;
  };
  const lags: number[] = [];
  for (const e of sample) {
    const d = dateToDayNumber(e.occurredOn);
    if (d < t - LAG_SAMPLE_FIRST || d > t - LAG_SAMPLE_LAST) continue;
    lags.push((e.reviewedAt.getTime() - startOf(e.occurredOn)) / HOUR_MS);
  }
  const u = new Array<number>(LAG_DAYS + 1).fill(0);
  if (lags.length < LAG_MIN_SAMPLE) {
    u[0] = 1;
    return u;
  }
  const f = Math.max(0, Math.floor((now.getTime() - startOf(today)) / HOUR_MS));
  for (let a = 0; a <= LAG_DAYS; a++) {
    const h = 24 * a + f;
    u[a] = Math.round((lags.filter((x) => x > h).length / lags.length) * 1000) / 1000;
  }
  return u;
}

/**
 * Share of each week's docket activity still to simulate: days after today
 * count fully, today and past days by u(today − day). 1 for future weeks,
 * (days left + the lag part)/7 for the current week, Σu/7 for recent past weeks.
 */
export function weekShares(today: string, weeks: readonly number[], seasonStart: string, u: readonly number[]): number[] {
  const t = dateToDayNumber(today);
  return weeks.map((w) => {
    const start = dateToDayNumber(weekStartDate(w, seasonStart));
    let s = 0;
    for (let d = start; d < start + 7; d++) s += d > t ? 1 : lagAt(u, t - d);
    return s / 7;
  });
}

// ---------------------------------------------------------------------------
// Lineups and filings already credited
// ---------------------------------------------------------------------------

/**
 * Starters for a week whose lineup can't be set yet: the saved lineup carried
 * forward, with only empty slots filled from the bench (best `preseasonRank`
 * first; pass the projection's rest-of-season order there).
 */
export function futureStarters(saved: (string | null)[], roster: RosterSettings, players: RosterPlayer[]): (string | null)[] {
  return autoFillLineup(saved, roster, players);
}

/** Starters the simulation uses for `week`: the saved lineup up to the editable week, then futureStarters. */
export function simulatedStarters(
  week: number,
  editableWeek: number,
  saved: (string | null)[],
  roster: RosterSettings,
  players: RosterPlayer[],
): (string | null)[] {
  return week <= editableWeek ? saved : futureStarters(saved, roster, players);
}

/** Raw filing points (before the firm multiplier) each player has already been credited in `week`. */
export function filingUsedInWeek(
  live: ReadonlyMap<string, LawyerPoints>,
  events: readonly ScoringEventInput[],
  week: number,
  firmMultiplier: number,
): Map<string, number> {
  const filings = new Set<string>();
  for (const e of events) if (e.type === "filing") filings.add(e.id);
  const out = new Map<string, number>();
  for (const [id, lp] of live) {
    let raw = 0;
    for (const line of lp.lines) {
      if (line.week !== week || !filings.has(line.eventId)) continue;
      raw += line.viaFirm ? (firmMultiplier > 0 ? line.points / firmMultiplier : 0) : line.points;
    }
    if (raw > 0) out.set(id, raw);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Crediting one simulated week
// ---------------------------------------------------------------------------

/** One simulated week's counts. */
export type SideWeekCounts = {
  /** Substantive filings per case side (index into OddsInput.sides). */
  filings: ArrayLike<number>;
  /** Other docket points per case side (rulings, typical events), before any firm multiplier. */
  other: ArrayLike<number>;
  /** Per milestone (index into OddsInput.milestones): the outcome that scores this week, or -1. */
  outcome: ArrayLike<number>;
};
export type CreditPlayer = Pick<OddsPlayer, "k" | "sides" | "credits">;
export type WeekCredit = {
  /** Docket points without the weekly filing cap. */
  uncapped: number;
  /** Docket points with the whole weekly filing cap. */
  full: number;
  /** Docket points with only `capLeft` of the cap. */
  left: number;
  /** Milestone points. */
  scheduled: number;
};

/**
 * A player's points for one simulated week, with the real scoring rules: each
 * case side once (a firm: once per distinct side of the firm and its lawyers),
 * times k; filing points capped per week on raw points before the multiplier;
 * milestone points per drawn outcome (multiplier already included). Writes
 * into `out` (no allocation in the simulation loop).
 */
export function creditWeek(
  counts: SideWeekCounts,
  player: CreditPlayer,
  scoring: OddsInput["scoring"],
  capLeft: number,
  out: WeekCredit = { uncapped: 0, full: 0, left: 0, scheduled: 0 },
): WeekCredit {
  let other = 0;
  let filings = 0;
  const sides = player.sides;
  for (let i = 0; i < sides.length; i++) {
    other += counts.other[sides[i]];
    filings += counts.filings[sides[i]];
  }
  const filingPoints = scoring.perFiling * filings;
  out.uncapped = player.k * (other + filingPoints);
  out.full = player.k * (other + Math.min(filingPoints, scoring.filingWeeklyCap));
  out.left = player.k * (other + Math.min(filingPoints, capLeft));
  let scheduled = 0;
  const credits = player.credits;
  for (let i = 0; i < credits.length; i++) {
    const o = counts.outcome[credits[i].milestone];
    if (o >= 0) scheduled += credits[i].points[o];
  }
  out.scheduled = scheduled;
  return out;
}

// ---------------------------------------------------------------------------
// Building the input
// ---------------------------------------------------------------------------

function sideRates(a: ActivityRates, side: Side): SideRates {
  return { filings: r6(a.filingsPerWeek[side]), rulings: r6(a.rulingsPerWeek[side]), grantRate: r6(a.grantRate[side]) };
}

/** Vose's alias table for sampling an index with the given weights (one uniform per draw). */
function aliasTable(weights: readonly number[]): { p: number[]; alias: number[] } {
  const n = weights.length;
  const total = weights.reduce((s, w) => s + w, 0);
  const scaled = weights.map((w) => (w * n) / total);
  const p = new Array<number>(n).fill(1);
  const alias = weights.map((_, i) => i);
  const small: number[] = [];
  const large: number[] = [];
  scaled.forEach((x, i) => (x < 1 ? small : large).push(i));
  while (small.length && large.length) {
    const s = small.pop()!;
    const l = large.pop()!;
    p[s] = scaled[s];
    alias[s] = l;
    scaled[l] += scaled[s] - 1;
    (scaled[l] < 1 ? small : large).push(l);
  }
  return { p: p.map(r6), alias };
}

type TypicalSide = NonNullable<OddsSide["typical"]> & { mean: number; absMean: number };

/**
 * An unresearched side from the individual typical rate: nf filings and `no`
 * other events per week, the other events drawn from the case type's default
 * mix (DEFAULT_WEEKLY_EVENT_RATES, league values), scaled toward the pool's
 * mean per event. `mean`/`absMean` are the expected (absolute) points per event.
 */
function typicalSide(caseType: CaseType, typical: CaseRates, scoring: ScoringSettings): TypicalSide {
  const perFiling = clamp(scoring.values.filing, 0, scoring.filingWeeklyCap);
  const nf = perFiling > 0 ? typical.filing / perFiling : 0;
  const mix = (Object.entries(DEFAULT_WEEKLY_EVENT_RATES[caseType]) as [ValuedEventType, number][]).filter(
    ([t, f]) => t !== "filing" && f > 0 && scoring.values[t] !== 0,
  );
  if (mix.length === 0) return { filings: r6(nf), others: 0, mix: { p: [], alias: [], values: [] }, mean: 0, absMean: 0 };
  const no = Math.max(typical.events - nf, 0.05);
  const total = mix.reduce((s, [, f]) => s + f, 0);
  const m0 = mix.reduce((s, [t, f]) => s + f * scoring.values[t], 0) / total;
  const m = typical.other / no;
  const s = m0 !== 0 && Math.sign(m) === Math.sign(m0) ? clamp(m / m0, 0.25, 4) : 1;
  const values = mix.map(([t]) => r6(scoring.values[t] * s));
  const { p, alias } = aliasTable(mix.map(([, f]) => f));
  return {
    filings: r6(nf),
    others: r6(no),
    mix: { p, alias, values },
    mean: mix.reduce((sum, [, f], i) => sum + f * values[i], 0) / total,
    absMean: mix.reduce((sum, [, f], i) => sum + f * Math.abs(values[i]), 0) / total,
  };
}

/** E[min(perFiling · N, cap)] for N ~ Poisson(mean). */
function cappedFilingMean(mean: number, perFiling: number, cap: number): number {
  if (mean <= 0 || perFiling <= 0 || cap <= 0) return 0;
  const nCap = Math.ceil(cap / perFiling - 1e-12);
  let p = Math.exp(-mean);
  let cum = 0;
  let sum = 0;
  for (let n = 0; n < nCap && n < 2000; n++) {
    if (n > 0) p *= mean / n;
    cum += p;
    sum += p * perFiling * n;
  }
  return sum + Math.max(0, 1 - cum) * cap;
}

const motionPoints = (r: SideRates, s: OddsInput["scoring"]) => r.rulings * (r.grantRate * s.motionGranted + (1 - r.grantRate) * s.motionDenied);
const motionAbsPoints = (r: SideRates, s: OddsInput["scoring"]) =>
  r.rulings * (r.grantRate * Math.abs(s.motionGranted) + (1 - r.grantRate) * Math.abs(s.motionDenied));

/**
 * Everything the simulation needs, with every array sorted and every float
 * rounded to 1e-6, so it can be hashed (the cache key) and simulated as is.
 * Cases are pruned at the case level: a case is in if some simulated starter
 * has a unit or a milestone credit on it, and then all of its live milestones
 * are in. Splits the current week by day, builds the alias tables, and
 * computes λ and the filing cap left per player-week.
 *
 * Simulated weeks are recent unfinalized weeks with unapproved activity still
 * expected, plus max(1, currentWeek)..seasonEndWeek. They need the projection
 * model built with targetWeek = max(1, currentWeek) and historyThroughWeek =
 * currentWeek − 1; without a model nothing is simulated (only actuals count).
 */
export function buildOddsInput(args: {
  leagueId: string;
  status: "in_season" | "playoffs";
  schedule: ScheduleSettings;
  scoring: ScoringSettings;
  seasonStart: string;
  teamIds: string[];
  matchups: OddsMatchup[];
  currentWeek: number;
  today: string;
  lag: readonly number[];
  seasonEndWeek: number;
  finalizedWeeks: ReadonlySet<number>;
  teamWeek: (teamId: string, week: number) => number;
  starters: (teamId: string, week: number) => (string | null)[];
  /** week → player → raw filing points already credited (any open week with approved filings). */
  filingUsed: ReadonlyMap<number, ReadonlyMap<string, number>>;
  model: ProjectionModel | null;
  poolHasHistory: boolean;
}): OddsInput {
  const { scoring, model, seasonStart, today, lag } = args;
  const cw = args.currentWeek;
  const seasonEnd = args.seasonEndWeek;
  const first = Math.max(1, cw);
  const cap = scoring.filingWeeklyCap;
  const perFiling = clamp(scoring.values.filing, 0, cap);
  const sc: OddsInput["scoring"] = {
    perFiling: r6(perFiling),
    filingWeeklyCap: r6(cap),
    motionGranted: r6(scoring.values.motion_granted),
    motionDenied: r6(scoring.values.motion_denied),
  };

  const teamIds = [...args.teamIds].sort(compareStrings);
  const matchups: OddsMatchup[] = args.matchups
    .map((m) => ({
      id: m.id,
      period: m.period,
      weekStart: m.weekStart,
      weekEnd: m.weekEnd,
      isPlayoff: m.isPlayoff,
      playoffRound: m.playoffRound,
      bracketSlot: m.bracketSlot,
      teamAId: m.teamAId,
      teamBId: m.teamBId,
      isMedian: m.isMedian,
      isBye: m.isBye,
      seedA: m.seedA,
      seedB: m.seedB,
      final: m.final,
      scoreA: m.scoreA === null ? null : r6(m.scoreA),
      scoreB: m.scoreB === null ? null : r6(m.scoreB),
      winnerTeamId: m.winnerTeamId,
    }))
    .sort((a, b) => a.period - b.period || (a.bracketSlot ?? -1) - (b.bracketSlot ?? -1) || compareStrings(a.id, b.id));

  // --- Simulated weeks and their docket share ----------------------------------
  const candidates: number[] = [];
  if (model) {
    for (let w = 1; w < first && w <= seasonEnd; w++) if (!args.finalizedWeeks.has(w)) candidates.push(w);
    for (let w = first; w <= seasonEnd; w++) if (!args.finalizedWeeks.has(w)) candidates.push(w);
  }
  const candidateShares = weekShares(today, candidates, seasonStart, lag);
  const simWeeks: number[] = [];
  const share: number[] = [];
  candidates.forEach((w, i) => {
    if (candidateShares[i] <= 0) return;
    simWeeks.push(w);
    share.push(r6(candidateShares[i]));
  });
  if (model && simWeeks.some((w) => w >= first) && model.target !== first) {
    throw new Error(`Win chances need the projection model for week ${first} (got ${model.target}).`);
  }

  // Approved actuals for every week: an event can be dated a day ahead (into the next week) and still be approved.
  const fixed = teamIds.map((t) => Array.from({ length: Math.max(0, seasonEnd) }, (_, i) => r6(args.teamWeek(t, i + 1))));

  // --- Starters ------------------------------------------------------------------
  const lineupIds: string[][][] = teamIds.map((t) =>
    simWeeks.map((w) => [...new Set(args.starters(t, w).filter((id): id is string => !!id && !!model?.players.has(id)))]),
  );
  const playerIds = [...new Set(lineupIds.flat(2))].sort(compareStrings);
  const playerIndex = new Map(playerIds.map((id, i) => [id, i]));
  const starters = lineupIds.map((weeks) => weeks.map((ids) => ids.map((id) => playerIndex.get(id)!)));

  // --- Relevant cases, their live milestones and the referenced sides -------------
  const caseIdSet = new Set<string>();
  for (const id of playerIds) {
    const p = model!.players.get(id)!;
    for (const u of p.units) caseIdSet.add(u.caseId);
    for (const c of p.credits) caseIdSet.add(c.caseId);
  }
  const caseIds = [...caseIdSet].sort(compareStrings);
  const caseIndex = new Map(caseIds.map((id, i) => [id, i]));
  const modelCases: ModelCase[] = caseIds.map((id) => model!.cases.get(id)!);

  const milestones: OddsMilestone[] = [];
  const milestoneIndex = new Map<string, number>(); // caseId|outlook index
  /** Expected points per outcome use the model's (unnormalized) probabilities, like the projection. */
  const outcomeProbabilities: number[][] = [];
  const weekStartDay = dateToDayNumber(weekStartDate(first, seasonStart));
  const todayDay = dateToDayNumber(today);
  const cases: OddsCase[] = modelCases.map((mc, ci) => {
    const o = mc.outlook;
    const live: number[] = [];
    for (const m of o?.milestones ?? []) {
      let cwSplit: OddsMilestone["cw"] = null;
      if (cw >= 1) {
        let remaining = 0;
        let awaiting = 0;
        let quiet = 0;
        m.targetDays.forEach((mass, d) => {
          if (!mass) return;
          const day = weekStartDay + d;
          if (day > todayDay) remaining += mass;
          else {
            // Today: the share that would already be approved by now didn't happen (the milestone is unresolved).
            const u = lagAt(lag, todayDay - day);
            if (day === todayDay) remaining += mass * u;
            else awaiting += mass * u;
            quiet += mass * (1 - u);
          }
        });
        cwSplit = { remaining: r6(remaining), awaiting: r6(awaiting), quiet: r6(quiet) };
      }
      const total = m.outcomes.reduce((s, x) => s + x.probability, 0);
      milestoneIndex.set(`${mc.caseId}|${m.index}`, milestones.length);
      live.push(milestones.length);
      outcomeProbabilities.push(m.outcomes.map((x) => x.probability));
      milestones.push({
        caseIndex: ci,
        before: r6(m.before),
        unseen: r6(m.happenedUnseen),
        cw: cwSplit,
        weeks: m.weeks.filter(([w]) => w > cw && w >= 1 && w <= seasonEnd).map(([w, p]) => [w, r6(p)]),
        terminal: m.terminal,
        outcomes: m.outcomes.map((x) => ({ p: r6(total > 0 ? x.probability / total : 0), endsCase: x.endsCase, observable: x.observable })),
      });
    }
    const phaseLive = o && o.phaseIndex !== null && !o.phaseResolved ? milestoneIndex.get(`${mc.caseId}|${o.phaseIndex}`) : undefined;
    return {
      id: mc.caseId,
      ended: o?.ended ?? false,
      phase: phaseLive ?? null,
      phaseResolved: o?.phaseResolved ?? false,
      enders: (o?.enders ?? []).map((i) => milestoneIndex.get(`${mc.caseId}|${i}`)).filter((i): i is number => i !== undefined),
      milestones: live,
    };
  });

  const sideKeys = new Set<string>();
  for (const id of playerIds) for (const u of model!.players.get(id)!.units) sideKeys.add(`${caseIndex.get(u.caseId)}|${SIDE_INDEX[u.side]}`);
  const sideList = [...sideKeys].map((k) => k.split("|").map(Number) as [number, 0 | 1]).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const sideIndex = new Map(sideList.map(([c, s], i) => [`${caseIds[c]}|${SIDE_OF[s]}`, i]));
  const typicalExtra: ({ mean: number; absMean: number } | null)[] = [];
  const sides: OddsSide[] = sideList.map(([ci, s]) => {
    const mc = modelCases[ci];
    const side = SIDE_OF[s];
    if (mc.outlook) {
      typicalExtra.push(null);
      return {
        caseIndex: ci,
        side: s,
        researched: { before: sideRates(mc.outlook.activity, side), after: mc.outlook.afterActivity && sideRates(mc.outlook.afterActivity, side) },
        typical: null,
      };
    }
    const { mean, absMean, ...typical } = typicalSide(mc.caseType, model!.typical[mc.caseType], scoring);
    typicalExtra.push({ mean, absMean });
    return { caseIndex: ci, side: s, researched: null, typical };
  });

  // --- Players: targets, λ and the filing cap left ---------------------------------
  const survivalOf = new Map<number, { survival: Map<number, number>; after: Map<number, number> }>();
  modelCases.forEach((mc, ci) => {
    if (mc.outlook) survivalOf.set(ci, { survival: new Map(mc.outlook.survival), after: new Map(mc.outlook.after) });
  });
  const players: OddsPlayer[] = playerIds.map((id) => {
    const mp = model!.players.get(id)!;
    const sidesOf = mp.units.map((u) => sideIndex.get(`${u.caseId}|${u.side}`)!);
    const credits = mp.credits.map((c) => ({ milestone: milestoneIndex.get(`${c.caseId}|${c.index}`)!, points: c.outcomePoints.map(r6) }));
    const proxy = mp.weekly.get(model!.target);
    const base: number[] = [];
    const sched: number[] = [];
    const lambda: number[] = [];
    const capLeft: number[] = [];
    simWeeks.forEach((w, j) => {
      const lagOnly = w < first;
      const wk = lagOnly ? proxy : mp.weekly.get(w);
      const b = wk?.base ?? 0;
      let s = 0;
      if (!lagOnly && w === cw) {
        for (const c of credits) {
          const m = milestones[c.milestone];
          const e = outcomeProbabilities[c.milestone].reduce((sum, p, o) => sum + p * c.points[o], 0);
          s += (m.cw!.remaining + m.cw!.awaiting) * e;
        }
      } else if (!lagOnly) s = wk?.sched ?? 0;
      // Docket expectation of the draws (for λ only), and its absolute pace.
      let other = 0;
      let absOther = 0;
      let filingCount = 0;
      for (const si of sidesOf) {
        const side = sides[si];
        if (side.researched) {
          const c = cases[side.caseIndex];
          const st = survivalOf.get(side.caseIndex)!;
          const open = lagOnly ? (c.ended ? 0 : 1) : (st.survival.get(w) ?? 0);
          const a = lagOnly ? (c.phaseResolved ? 1 : 0) : (st.after.get(w) ?? 0);
          const r0 = side.researched.before;
          const r1 = side.researched.after ?? r0;
          other += open * ((1 - a) * motionPoints(r0, sc) + a * motionPoints(r1, sc));
          absOther += open * ((1 - a) * motionAbsPoints(r0, sc) + a * motionAbsPoints(r1, sc));
          filingCount += open * ((1 - a) * r0.filings + a * r1.filings);
        } else {
          const t = side.typical!;
          const x = typicalExtra[si]!;
          other += t.others * x.mean;
          absOther += t.others * x.absMean;
          filingCount += t.filings;
        }
      }
      const filingMean = cappedFilingMean(share[j] * filingCount, perFiling, cap);
      const dBar = mp.k * (share[j] * other + filingMean);
      const pBar = mp.k * (share[j] * absOther + filingMean);
      const target = share[j] * b;
      const l =
        target !== 0 && Math.sign(target) === Math.sign(dBar) && Math.abs(dBar) >= 0.25 * pBar && pBar > 0.05
          ? clamp(target / dBar, 0, MAX_LAMBDA)
          : 1;
      base.push(r6(b));
      sched.push(r6(s));
      lambda.push(r6(l));
      capLeft.push(r6(Math.max(0, cap - (args.filingUsed.get(w)?.get(id) ?? 0))));
    });
    return { id, k: r6(mp.k), sides: sidesOf, credits, base, sched, lambda, capLeft };
  });

  return {
    version: ODDS_MODEL_VERSION,
    leagueId: args.leagueId,
    status: args.status,
    schedule: {
      matchupWeeks: args.schedule.matchupWeeks,
      regularSeasonMatchups: args.schedule.regularSeasonMatchups,
      playoffTeams: args.schedule.playoffTeams,
      playoffRoundWeeks: args.schedule.playoffRoundWeeks,
    },
    teamIds,
    matchups,
    currentWeek: cw,
    seasonEndWeek: seasonEnd,
    simWeeks,
    share,
    fixed,
    starters,
    players,
    sides,
    cases,
    milestones,
    scoring: sc,
    quantum: scoreQuantum(scoring),
    dispersion: DOCKET_DISPERSION,
    caseDispersion: CASE_DISPERSION,
    poolHasHistory: args.poolHasHistory,
  };
}

// ---------------------------------------------------------------------------
// Random numbers and distributions
// ---------------------------------------------------------------------------

/**
 * The current random stream: mulberry32 (small, fast, seedable). One stream is
 * seeded per (case or side, simulation) and fully used synchronously before the
 * next is seeded, so runs that interleave at their `await` points can't mix
 * streams. A module-level state keeps the hot loop free of closure calls.
 */
let rngState = 0;
function seedStream(seed: number): void {
  rngState = seed | 0;
}
/** Next uniform in [0, 1) of the current stream. */
function rand(): number {
  rngState = (rngState + 0x6d2b79f5) | 0;
  let t = Math.imul(rngState ^ (rngState >>> 15), rngState | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}

/** murmur3's 32-bit finalizer. */
function fmix32(h: number): number {
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

/** Seed of one random stream: (league seed, case hash, stream tag, simulation). */
function mix32(seed: number, h: number, tag: number, sim: number): number {
  let x = fmix32(seed ^ 0x9e3779b9);
  x = fmix32(x ^ h);
  x = fmix32(x ^ Math.imul(tag + 1, 0x85ebca77));
  return fmix32(x ^ Math.imul(sim + 1, 0xc2b2ae3d));
}

const TAG_MILESTONES = 0;
const TAG_SIDE = [1, 2]; // plaintiff, defendant
const TAG_MULTIPLIER = 3;
const TAG_DITHER = 0x5a;

/** Standard normal quantile (Acklam's rational approximation, |error| < 1.2e-9). */
function normalQuantile(p: number): number {
  const q = Math.min(Math.max(p, 1e-12), 1 - 1e-12);
  const c = [-7.784894002430293e-3, -3.223964580411365e-1, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
  const d = [7.784695709041462e-3, 3.224671290700398e-1, 2.445134137142996, 3.754408661907416];
  const tail = (r: number) => (((((c[0] * r + c[1]) * r + c[2]) * r + c[3]) * r + c[4]) * r + c[5]) / ((((d[0] * r + d[1]) * r + d[2]) * r + d[3]) * r + 1);
  if (q < 0.02425) return tail(Math.sqrt(-2 * Math.log(q)));
  if (q > 1 - 0.02425) return -tail(Math.sqrt(-2 * Math.log(1 - q)));
  const a = [-3.969683028665376e1, 2.209460984245205e2, -2.759285104469687e2, 1.38357751867269e2, -3.066479806614716e1, 2.506628277459239];
  const b = [-5.447609879822406e1, 1.615858368580409e2, -1.556989798598866e2, 6.680131188771972e1, -1.328068155288572e1];
  const r = q - 0.5;
  const s = r * r;
  return ((((((a[0] * s + a[1]) * s + a[2]) * s + a[3]) * s + a[4]) * s + a[5]) * r) / (((((b[0] * s + b[1]) * s + b[2]) * s + b[3]) * s + b[4]) * s + 1);
}

/**
 * Poisson draw by inversion of the uniform `u`; a rounded normal above λ = 30.
 * 0 iff u ≤ e^−λ; since e^−λ ≥ 1 − λ + λ²/2 − λ³/6 for every λ ≥ 0, most
 * small-λ draws return 0 without computing the exponential.
 */
function poissonFrom(u: number, lambda: number): number {
  return lambda <= 0 || u <= 1 - lambda * (1 - lambda * (0.5 - lambda * (1 / 6))) ? 0 : poissonInvert(u, lambda);
}

function poissonInvert(u: number, lambda: number): number {
  if (lambda > 30) return Math.max(0, Math.round(lambda + Math.sqrt(lambda) * normalQuantile(u)));
  let p = Math.exp(-lambda);
  let f = p;
  let k = 0;
  while (u > f && k < 200) {
    k++;
    p *= lambda / k;
    f += p;
  }
  return k;
}

/** Poisson draw from the current stream (no uniform is used when λ ≤ 0). */
function poisson(lambda: number): number {
  return lambda <= 0 ? 0 : poissonFrom(rand(), lambda);
}

// --- Frailty tables: bin means of Gamma(k)/k --------------------------------------

/** ln Γ(x), Lanczos approximation (g = 7, n = 9). */
function lnGamma(x: number): number {
  const g = [
    0.99999999999980993, 676.5203681218851, -1259.1392167224028, 771.32342877765313, -176.61502916214059, 12.507343278686905,
    -0.13857109526572012, 9.9843695780195716e-6, 1.5056327351493116e-7,
  ];
  if (x < 0.5) return Math.log(Math.PI / Math.sin(Math.PI * x)) - lnGamma(1 - x);
  const z = x - 1;
  let a = g[0];
  const t = z + 7.5;
  for (let i = 1; i < 9; i++) a += g[i] / (z + i);
  return 0.5 * Math.log(2 * Math.PI) + (z + 0.5) * Math.log(t) - t + Math.log(a);
}

/** Regularized lower incomplete gamma P(s, x): series below s + 1, continued fraction above. */
function gammaP(s: number, x: number): number {
  if (x <= 0) return 0;
  const lead = s * Math.log(x) - x - lnGamma(s);
  if (x < s + 1) {
    let term = 1 / s;
    let sum = term;
    for (let n = 1; n < 1000; n++) {
      term *= x / (s + n);
      sum += term;
      if (Math.abs(term) < Math.abs(sum) * 1e-16) break;
    }
    return Math.min(1, sum * Math.exp(lead));
  }
  // Lentz's method for the continued fraction of Q(s, x).
  const tiny = 1e-300;
  let b = x + 1 - s;
  let c = 1 / tiny;
  let d = 1 / b;
  let h = d;
  for (let n = 1; n < 1000; n++) {
    const an = -n * (n - s);
    b += 2;
    d = an * d + b;
    if (Math.abs(d) < tiny) d = tiny;
    c = b + an / c;
    if (Math.abs(c) < tiny) c = tiny;
    d = 1 / d;
    const delta = d * c;
    h *= delta;
    if (Math.abs(delta - 1) < 1e-16) break;
  }
  return Math.max(0, 1 - Math.exp(lead) * h);
}

/** y with P(s, y) = p (Newton steps, kept positive). */
function gammaQuantile(s: number, p: number): number {
  const lgs = lnGamma(s);
  const z = normalQuantile(p);
  let y = s * Math.pow(1 - 1 / (9 * s) + z * Math.sqrt(1 / (9 * s)), 3);
  if (!(y > 0)) y = Math.pow(p * Math.exp(lnGamma(s + 1)), 1 / s);
  for (let i = 0; i < 100; i++) {
    const pdf = Math.exp((s - 1) * Math.log(y) - y - lgs);
    if (!(pdf > 0)) break;
    let next = y - (gammaP(s, y) - p) / pdf;
    if (!(next > 0)) next = y / 2;
    if (Math.abs(next - y) <= 1e-13 * y) return next;
    y = next;
  }
  return y;
}

/**
 * The 512 bin means of Gamma(k)/k (mean 1, variance 1/k), bin i covering the
 * quantiles i/512..(i+1)/512, normalized to mean exactly 1. A uniform picks a
 * bin, which costs a multiply instead of a gamma draw. With Y ~ Gamma(k, 1):
 * E[Y/k; Y in [a, b]] = P(k+1, b) − P(k+1, a) = 1/512 − (g(b) − g(a)), where
 * g(y) = y^k e^−y / Γ(k+1). Deterministic (no RNG).
 */
export function frailtyTable(k: number): Float64Array {
  const lg = lnGamma(k + 1);
  const g = (y: number) => (y <= 0 || !Number.isFinite(y) ? 0 : Math.exp(k * Math.log(y) - y - lg));
  const edges: number[] = [0];
  for (let i = 1; i < TABLE_BINS; i++) edges.push(gammaQuantile(k, i / TABLE_BINS));
  edges.push(Infinity);
  const out = new Float64Array(TABLE_BINS);
  let sum = 0;
  for (let i = 0; i < TABLE_BINS; i++) {
    out[i] = Math.max(0, 1 - TABLE_BINS * (g(edges[i + 1]) - g(edges[i])));
    sum += out[i];
  }
  const mean = sum / TABLE_BINS;
  for (let i = 0; i < TABLE_BINS; i++) out[i] /= mean;
  return out;
}

const tableCache = new Map<number, Float64Array>();
function cachedTable(k: number): Float64Array {
  let t = tableCache.get(k);
  if (!t) tableCache.set(k, (t = frailtyTable(k)));
  return t;
}

// ---------------------------------------------------------------------------
// Simulation: preparation
// ---------------------------------------------------------------------------

/** Bucket outcome draws: over all outcomes, or only the unobservable ones (an unseen happening). */
const ALL_OUTCOMES = 1;
const UNSEEN_OUTCOMES = 2;

type PreparedMilestone = {
  /** Cumulative bucket masses, and per bucket: the week it counts as (end, phase), the sim week it scores in (-1 = none), how its outcome is drawn. */
  cum: Float64Array;
  week: Float64Array;
  score: Int32Array;
  kind: Uint8Array;
  allCum: Float64Array;
  unseenCum: Float64Array;
  unseenIdx: Int32Array;
  terminal: boolean;
  endsCase: boolean[];
};

type Prepared = {
  W: number;
  NT: number;
  S: number;
  M: number;
  C: number;
  weekOf: Int32Array;
  share: Float64Array;
  lagOnly: Uint8Array;
  caseHash: Uint32Array;
  caseEnded: Uint8Array;
  casePhaseResolved: Uint8Array;
  milestones: PreparedMilestone[];
  /** Per side: case, stream tag, researched (1) or typical (0), has a later pace (1). */
  sideCase: Int32Array;
  sideTag: Int32Array;
  sideResearched: Uint8Array;
  sideHasAfter: Uint8Array;
  /** Per side, researched: [filings, rulings, grantRate] before and after the phase (6 per side). */
  sideRates: Float64Array;
  /** Per side, typical: [filings, other events] per week (2 per side). */
  sideTypical: Float64Array;
  sideTable: Float64Array;
  caseTable: Float64Array;
  /** Per sim week: active players (ascending), and for each the teams starting them. */
  actStart: Int32Array;
  actPlayer: Int32Array;
  actTeamStart: Int32Array;
  actTeams: Int32Array;
};

function cumulative(xs: readonly number[]): Float64Array {
  const out = new Float64Array(xs.length);
  let s = 0;
  xs.forEach((x, i) => (out[i] = s += x));
  return out;
}

function prepare(input: OddsInput): Prepared {
  const W = input.simWeeks.length;
  const NT = input.teamIds.length;
  const weekIndex = new Map(input.simWeeks.map((w, j) => [w, j]));
  const first = Math.max(1, input.currentWeek);
  const milestones = input.milestones.map((m): PreparedMilestone => {
    const masses: number[] = [];
    const week: number[] = [];
    const score: number[] = [];
    const kind: number[] = [];
    const bucket = (mass: number, w: number, s: number, k: number) => {
      if (!(mass > 0)) return;
      masses.push(mass);
      week.push(w);
      score.push(s);
      kind.push(k);
    };
    bucket(m.before, -Infinity, -1, ALL_OUTCOMES);
    bucket(m.unseen, -Infinity, -1, UNSEEN_OUTCOMES);
    if (m.cw) {
      const j = weekIndex.get(input.currentWeek) ?? -1;
      bucket(m.cw.remaining, input.currentWeek, j, ALL_OUTCOMES);
      bucket(m.cw.awaiting, input.currentWeek, j, ALL_OUTCOMES);
      bucket(m.cw.quiet, input.currentWeek, -1, ALL_OUTCOMES);
    }
    for (const [w, p] of m.weeks) bucket(p, w, weekIndex.get(w) ?? -1, ALL_OUTCOMES);
    const unseen = m.outcomes.map((o, i) => [o, i] as const).filter(([o]) => !o.observable);
    const unseenTotal = unseen.reduce((s, [o]) => s + o.p, 0);
    return {
      cum: cumulative(masses),
      week: Float64Array.from(week),
      score: Int32Array.from(score),
      kind: Uint8Array.from(kind),
      allCum: cumulative(m.outcomes.map((o) => o.p)),
      unseenCum: cumulative(unseen.map(([o]) => (unseenTotal > 0 ? o.p / unseenTotal : 0))),
      unseenIdx: Int32Array.from(unseen.map(([, i]) => i)),
      terminal: m.terminal,
      endsCase: m.outcomes.map((o) => o.endsCase),
    };
  });

  // Active players per week (ascending index) and the teams starting each.
  const actStart: number[] = [0];
  const actPlayer: number[] = [];
  const actTeamStart: number[] = [0];
  const actTeams: number[] = [];
  for (let j = 0; j < W; j++) {
    const teamsOf = new Map<number, number[]>();
    input.starters.forEach((weeks, t) => {
      for (const i of weeks[j] ?? []) {
        const list = teamsOf.get(i);
        if (list) list.push(t);
        else teamsOf.set(i, [t]);
      }
    });
    for (const i of [...teamsOf.keys()].sort((a, b) => a - b)) {
      actPlayer.push(i);
      actTeams.push(...teamsOf.get(i)!);
      actTeamStart.push(actTeams.length);
    }
    actStart.push(actPlayer.length);
  }

  return {
    W,
    NT,
    S: input.sides.length,
    M: input.milestones.length,
    C: input.cases.length,
    weekOf: Int32Array.from(input.simWeeks),
    share: Float64Array.from(input.share),
    lagOnly: Uint8Array.from(input.simWeeks.map((w) => (w < first ? 1 : 0))),
    caseHash: Uint32Array.from(input.cases.map((c) => fnv1a32(c.id))),
    caseEnded: Uint8Array.from(input.cases.map((c) => (c.ended ? 1 : 0))),
    casePhaseResolved: Uint8Array.from(input.cases.map((c) => (c.phaseResolved ? 1 : 0))),
    milestones,
    sideCase: Int32Array.from(input.sides.map((x) => x.caseIndex)),
    sideTag: Int32Array.from(input.sides.map((x) => TAG_SIDE[x.side])),
    sideResearched: Uint8Array.from(input.sides.map((x) => (x.researched ? 1 : 0))),
    sideHasAfter: Uint8Array.from(input.sides.map((x) => (x.researched?.after ? 1 : 0))),
    sideRates: Float64Array.from(
      input.sides.flatMap((x) => {
        const b = x.researched?.before ?? { filings: 0, rulings: 0, grantRate: 0 };
        const a = x.researched?.after ?? b;
        return [b.filings, b.rulings, b.grantRate, a.filings, a.rulings, a.grantRate];
      }),
    ),
    sideTypical: Float64Array.from(input.sides.flatMap((x) => [x.typical?.filings ?? 0, x.typical?.others ?? 0])),
    sideTable: cachedTable(input.dispersion),
    caseTable: cachedTable(input.caseDispersion),
    actStart: Int32Array.from(actStart),
    actPlayer: Int32Array.from(actPlayer),
    actTeamStart: Int32Array.from(actTeamStart),
    actTeams: Int32Array.from(actTeams),
  };
}

/** One simulation's draws for every case (reused buffers). */
type CaseDraws = {
  multiplier: Float64Array;
  /** Last week the case is open (open in week w iff w ≤ end); -Infinity = never, Infinity = all season. */
  end: Float64Array;
  /** The phase switched before week w iff afterFrom < w. */
  afterFrom: Float64Array;
  /** Per milestone: the week it counts as, the sim week it scores in (-1 = none) and the outcome (-1 = didn't happen). */
  msWeek: Float64Array;
  msScore: Int32Array;
  msOutcome: Int32Array;
};

function caseDraws(pr: Prepared): CaseDraws {
  return {
    multiplier: new Float64Array(pr.C),
    end: new Float64Array(pr.C),
    afterFrom: new Float64Array(pr.C),
    msWeek: new Float64Array(pr.M),
    msScore: new Int32Array(pr.M),
    msOutcome: new Int32Array(pr.M),
  };
}

/**
 * Draw one case for one simulation: its season multiplier (stream C), every
 * live milestone in outlook order with exactly two uniforms each (stream M),
 * then when it ends and when its phase switches.
 */
function drawCaseInto(input: OddsInput, pr: Prepared, c: number, sim: number, seed: number, d: CaseDraws): void {
  const kase = input.cases[c];
  const h = pr.caseHash[c];
  seedStream(mix32(seed, h, TAG_MULTIPLIER, sim));
  d.multiplier[c] = pr.caseTable[(rand() * TABLE_BINS) | 0];
  seedStream(mix32(seed, h, TAG_MILESTONES, sim));
  for (const mi of kase.milestones) {
    const m = pr.milestones[mi];
    const u1 = rand();
    const u2 = rand();
    let b = 0;
    while (b < m.cum.length && u1 >= m.cum[b]) b++;
    if (b === m.cum.length) {
      d.msWeek[mi] = Infinity;
      d.msScore[mi] = -1;
      d.msOutcome[mi] = -1;
      continue;
    }
    let outcome = -1;
    if (m.kind[b] === UNSEEN_OUTCOMES) {
      if (m.unseenCum.length > 0) {
        let o = 0;
        while (o < m.unseenCum.length - 1 && u2 >= m.unseenCum[o]) o++;
        outcome = m.unseenIdx[o];
      }
    } else if (m.allCum.length > 0) {
      let o = 0;
      while (o < m.allCum.length - 1 && u2 >= m.allCum[o]) o++;
      outcome = o;
    }
    d.msWeek[mi] = m.week[b];
    d.msScore[mi] = m.score[b];
    d.msOutcome[mi] = outcome;
  }
  let end = kase.ended ? -Infinity : Infinity;
  for (const e of kase.enders) {
    const m = pr.milestones[e];
    const o = d.msOutcome[e];
    if (d.msWeek[e] === Infinity) continue;
    if (m.terminal || (o >= 0 && m.endsCase[o])) end = Math.min(end, d.msWeek[e]);
  }
  d.end[c] = end;
  d.afterFrom[c] = kase.phaseResolved ? -Infinity : kase.phase !== null ? d.msWeek[kase.phase] : Infinity;
}

/**
 * Case-level draws for tests and diagnostics: the same function the
 * simulation uses, one case and one simulation at a time.
 */
export function caseSampler(
  input: OddsInput,
  seed: number,
): (caseIndex: number, sim: number) => {
  multiplier: number;
  endWeek: number;
  afterFrom: number;
  milestones: { milestone: number; week: number; scoreWeek: number | null; outcome: number }[];
} {
  const pr = prepare(input);
  const d = caseDraws(pr);
  return (c, sim) => {
    drawCaseInto(input, pr, c, sim, seed, d);
    return {
      multiplier: d.multiplier[c],
      endWeek: d.end[c],
      afterFrom: d.afterFrom[c],
      milestones: input.cases[c].milestones.map((mi) => ({
        milestone: mi,
        week: d.msWeek[mi],
        scoreWeek: d.msScore[mi] >= 0 ? input.simWeeks[d.msScore[mi]] : null,
        outcome: d.msOutcome[mi],
      })),
    };
  };
}

// ---------------------------------------------------------------------------
// Simulation: pass 1 (draws and calibration)
// ---------------------------------------------------------------------------

/** Probability of each index as drawn from a cumulative table; with `lastTakesRest`, the last index gets all u ≥ its lower edge. */
function drawnProbabilities(cum: Float64Array, lastTakesRest: boolean): number[] {
  return Array.from(cum, (x, o) => (lastTakesRest && o === cum.length - 1 ? 1 : x) - (o > 0 ? cum[o - 1] : 0));
}

/**
 * Exact expectations of the draws per player-week (index player * weeks + j):
 * docket points without the filing cap, and milestone points. Computed from
 * the same bucket masses, outcome tables, rates and alias tables the draws use
 * (both frailty tables have mean exactly 1), so the sample means differ from
 * them by sampling noise only.
 */
function expectedDraws(input: OddsInput, pr: Prepared): { uncapped: Float64Array; sched: Float64Array } {
  const { W, S, C } = pr;
  const sc = input.scoring;
  const P = input.players.length;
  // Per milestone: bucket masses, and per bucket kind the outcome probabilities and P(the outcome ends the case).
  const ms = pr.milestones.map((m) => {
    const masses = drawnProbabilities(m.cum, false); // past the last bucket: didn't happen
    const all = drawnProbabilities(m.allCum, true);
    const unseen = all.map(() => 0);
    drawnProbabilities(m.unseenCum, true).forEach((p, k) => (unseen[m.unseenIdx[k]] += p));
    const ends = (ps: number[]) => (m.terminal ? 1 : ps.reduce((sum, p, o) => sum + (m.endsCase[o] ? p : 0), 0));
    const byKind = (k: number) => (k === UNSEEN_OUTCOMES ? unseen : all);
    return { m, masses, byKind, endsAll: ends(all), endsUnseen: ends(unseen) };
  });
  /** P(milestone `mi` happened before week w), or P(it happened before w and ended the case). */
  const happenedBefore = (mi: number, w: number, ending: boolean) => {
    const { m, masses, endsAll, endsUnseen } = ms[mi];
    let p = 0;
    for (let b = 0; b < masses.length; b++) {
      if (m.week[b] < w) p += masses[b] * (ending ? (m.kind[b] === UNSEEN_OUTCOMES ? endsUnseen : endsAll) : 1);
    }
    return p;
  };

  // Per case and sim week: P(open, before the phase switch) and P(open, after it).
  const openBefore = new Float64Array(C * W);
  const openAfter = new Float64Array(C * W);
  for (let c = 0; c < C; c++) {
    const kase = input.cases[c];
    for (let j = 0; j < W; j++) {
      const w = pr.weekOf[j];
      let open: number;
      let after: number;
      if (pr.lagOnly[j] === 1) {
        open = kase.ended ? 0 : 1;
        after = kase.phaseResolved ? open : 0;
      } else if (kase.ended) {
        open = 0;
        after = 0;
      } else {
        const phase = kase.phaseResolved ? null : kase.phase;
        let rest = 1;
        for (const e of kase.enders) if (e !== phase) rest *= 1 - happenedBefore(e, w, true);
        if (kase.phaseResolved) {
          open = rest;
          after = rest;
        } else if (phase === null) {
          open = rest;
          after = 0;
        } else {
          const switched = happenedBefore(phase, w, false);
          const ended = kase.enders.includes(phase) ? happenedBefore(phase, w, true) : 0;
          open = rest * (1 - ended);
          after = rest * (switched - ended);
        }
      }
      openBefore[c * W + j] = open - after;
      openAfter[c * W + j] = after;
    }
  }

  // Per side-week: expected uncapped docket points.
  const perFiling = sc.perFiling;
  const motion = (r: number) => pr.sideRates[r + 1] * (pr.sideRates[r + 2] * sc.motionGranted + (1 - pr.sideRates[r + 2]) * sc.motionDenied);
  const sideExp = new Float64Array(S * W);
  for (let s = 0; s < S; s++) {
    const c = pr.sideCase[s];
    let e0: number;
    let e1: number;
    if (pr.sideResearched[s] === 1) {
      const r = s * 6;
      e0 = pr.sideRates[r] * perFiling + motion(r);
      e1 = pr.sideHasAfter[s] === 1 ? pr.sideRates[r + 3] * perFiling + motion(r + 3) : e0;
    } else {
      const mix = input.sides[s].typical!.mix;
      const len = mix.values.length;
      let mean = 0;
      for (let i = 0; i < len; i++) mean += (mix.p[i] * mix.values[i] + (1 - mix.p[i]) * mix.values[mix.alias[i]]) / len;
      e0 = pr.sideTypical[2 * s] * perFiling + pr.sideTypical[2 * s + 1] * mean;
      e1 = e0;
    }
    for (let j = 0; j < W; j++) sideExp[s * W + j] = pr.share[j] * (openBefore[c * W + j] * e0 + openAfter[c * W + j] * e1);
  }

  const uncapped = new Float64Array(P * W);
  const sched = new Float64Array(P * W);
  input.players.forEach((pl, i) => {
    for (let j = 0; j < W; j++) {
      let d = 0;
      for (const s of pl.sides) d += sideExp[s * W + j];
      uncapped[i * W + j] = pl.k * d;
    }
    for (const credit of pl.credits) {
      const { m, masses, byKind } = ms[credit.milestone];
      for (let b = 0; b < masses.length; b++) {
        const j = m.score[b];
        if (j < 0) continue;
        const e = byKind(m.kind[b]).reduce((sum, p, o) => sum + p * credit.points[o], 0);
        sched[i * W + j] += masses[b] * e;
      }
    }
  });
  return { uncapped, sched };
}

export type SimOptions = { sims: number; seed: number; yieldEvery?: number; pause?: () => Promise<void> };

export type TeamWeekTotals = {
  sims: number;
  teams: number;
  weeks: number;
  /** Simulated part of each team-week, pre-dither, calibration included: index (sim * teams + team) * weeks + j. */
  totals: Float64Array;
  /** One uniform per (sim, week), shared by all teams: index sim * weeks + j. */
  dither: Float64Array;
  /**
   * Expected simulated part of each team-week (index team * weeks + j):
   * Σ starters (share·base + sched − λ·(mean D_full − mean D_left)). The
   * sample mean of `totals` differs from it by sampling noise only.
   */
  expected: Float64Array;
  /**
   * Per player-week (index player * weeks + j): sample means of the docket
   * points without the cap, with the full cap and with the cap left, and of
   * the milestone points; the exact expectations of the uncapped docket and
   * milestone points; and δ.
   */
  meanUncapped: Float64Array;
  meanFull: Float64Array;
  meanLeft: Float64Array;
  meanSched: Float64Array;
  expUncapped: Float64Array;
  expSched: Float64Array;
  delta: Float64Array;
};

/**
 * Pass 1: draw every simulation (cases, sides, crediting), then add each
 * player-week's δ so its simulated mean is, up to sampling noise, its target
 * share·base + sched minus what the filing cap already used rules out:
 * E[mean] = share·base + sched − λ·(mean D_full − mean D_left).
 *
 * δ = share·base + sched − λ·(E[D_uncapped] − mean(D_uncapped − D_full)) − E[S]
 * uses exact expectations where they exist and the draws only for the cap's
 * truncation, so it carries almost no sampling noise: a noisy constant would
 * shift one team's whole distribution and turn its tied draws into wins.
 */
export async function simulateTeamWeekTotals(input: OddsInput, opts: SimOptions): Promise<TeamWeekTotals> {
  const pr = prepare(input);
  const { W, NT, S, M, C } = pr;
  const sims = opts.sims;
  const seed = opts.seed >>> 0;
  const P = input.players.length;
  const sc = input.scoring;
  const totals = new Float64Array(sims * NT * W);
  const dither = new Float64Array(sims * W);
  const sumUncapped = new Float64Array(P * W);
  const sumFull = new Float64Array(P * W);
  const sumLeft = new Float64Array(P * W);
  const sumSched = new Float64Array(P * W);

  // Week-major count buffers, refilled each simulation; one view per week.
  const F = new Float64Array(W * S);
  const O = new Float64Array(W * S);
  const OUT = new Int32Array(W * M);
  const views: SideWeekCounts[] = [];
  for (let j = 0; j < W; j++) {
    views.push({ filings: F.subarray(j * S, (j + 1) * S), other: O.subarray(j * S, (j + 1) * S), outcome: OUT.subarray(j * M, (j + 1) * M) });
  }
  const d = caseDraws(pr);
  const credit: WeekCredit = { uncapped: 0, full: 0, left: 0, scheduled: 0 };
  const { weekOf, share, lagOnly: lagWeek, sideTable, sideRates: rates, sideTypical: typical, actStart, actPlayer, actTeamStart, actTeams } = pr;

  for (let sim = 0; sim < sims; sim++) {
    if (opts.pause && opts.yieldEvery && sim > 0 && sim % opts.yieldEvery === 0) await opts.pause();

    for (let c = 0; c < C; c++) drawCaseInto(input, pr, c, sim, seed, d);

    OUT.fill(-1);
    for (let m = 0; m < M; m++) {
      const j = d.msScore[m];
      if (j >= 0) OUT[j * M + m] = d.msOutcome[m];
    }

    for (let s = 0; s < S; s++) {
      const c = pr.sideCase[s];
      const ended = pr.caseEnded[c] === 1;
      const phaseResolved = pr.casePhaseResolved[c] === 1;
      const end = d.end[c];
      const afterFrom = d.afterFrom[c];
      const H = d.multiplier[c];
      const researched = pr.sideResearched[s] === 1;
      const hasAfter = pr.sideHasAfter[s] === 1;
      seedStream(mix32(seed, pr.caseHash[c], pr.sideTag[s], sim));
      for (let j = 0; j < W; j++) {
        const idx = j * S + s;
        const lagOnly = lagWeek[j] === 1;
        const w = weekOf[j];
        if (lagOnly ? ended : w > end) {
          F[idx] = 0;
          O[idx] = 0;
          continue;
        }
        // One uniform: its top 9 bits pick the frailty bin, its other 23 bits drive the filing draw.
        const x = rand() * TABLE_BINS;
        const bin = x | 0;
        const g = share[j] * H * sideTable[bin];
        if (researched) {
          const r = s * 6 + (hasAfter && (lagOnly ? phaseResolved : afterFrom < w) ? 3 : 0);
          F[idx] = poissonFrom(x - bin, g * rates[r]);
          const rulings = poisson(g * rates[r + 1]);
          const grantRate = rates[r + 2];
          let grants = 0;
          for (let k = 0; k < rulings; k++) if (rand() < grantRate) grants++;
          O[idx] = grants * sc.motionGranted + (rulings - grants) * sc.motionDenied;
        } else {
          F[idx] = poissonFrom(x - bin, g * typical[2 * s]);
          const n = poisson(g * typical[2 * s + 1]);
          let other = 0;
          if (n > 0) {
            const mix = input.sides[s].typical!.mix;
            const len = mix.values.length;
            for (let k = 0; k < n; k++) {
              const y = rand() * len;
              const i = y | 0;
              other += mix.values[y - i < mix.p[i] ? i : mix.alias[i]];
            }
          }
          O[idx] = other;
        }
      }
    }

    seedStream(mix32(seed, 0, TAG_DITHER, sim));
    for (let j = 0; j < W; j++) dither[sim * W + j] = rand();

    const simOffset = sim * NT;
    for (let j = 0; j < W; j++) {
      const view = views[j];
      for (let a = actStart[j]; a < actStart[j + 1]; a++) {
        const i = actPlayer[a];
        const pl = input.players[i];
        creditWeek(view, pl, sc, pl.capLeft[j], credit);
        const pj = i * W + j;
        sumUncapped[pj] += credit.uncapped;
        sumFull[pj] += credit.full;
        sumLeft[pj] += credit.left;
        sumSched[pj] += credit.scheduled;
        const x = pl.lambda[j] * credit.left + credit.scheduled;
        for (let b = actTeamStart[a]; b < actTeamStart[a + 1]; b++) totals[(simOffset + actTeams[b]) * W + j] += x;
      }
    }
  }

  // δ per player-week, then Δ per team-week.
  const exp = expectedDraws(input, pr);
  const meanUncapped = new Float64Array(P * W);
  const meanFull = new Float64Array(P * W);
  const meanLeft = new Float64Array(P * W);
  const meanSched = new Float64Array(P * W);
  const delta = new Float64Array(P * W);
  const teamDelta = new Float64Array(NT * W);
  const expected = new Float64Array(NT * W);
  for (let j = 0; j < W; j++) {
    for (let a = pr.actStart[j]; a < pr.actStart[j + 1]; a++) {
      const i = pr.actPlayer[a];
      const pl = input.players[i];
      const pj = i * W + j;
      meanUncapped[pj] = sumUncapped[pj] / sims;
      meanFull[pj] = sumFull[pj] / sims;
      meanLeft[pj] = sumLeft[pj] / sims;
      meanSched[pj] = sumSched[pj] / sims;
      const truncation = meanUncapped[pj] - meanFull[pj];
      const target = pr.share[j] * pl.base[j] + pl.sched[j];
      delta[pj] = target - pl.lambda[j] * (exp.uncapped[pj] - truncation) - exp.sched[pj];
      const mean = target - pl.lambda[j] * (meanFull[pj] - meanLeft[pj]);
      for (let b = pr.actTeamStart[a]; b < pr.actTeamStart[a + 1]; b++) {
        teamDelta[pr.actTeams[b] * W + j] += delta[pj];
        expected[pr.actTeams[b] * W + j] += mean;
      }
    }
  }
  for (let sim = 0; sim < sims; sim++) {
    for (let t = 0; t < NT; t++) {
      const off = (sim * NT + t) * W;
      for (let j = 0; j < W; j++) totals[off + j] += teamDelta[t * W + j];
    }
  }
  return {
    sims,
    teams: NT,
    weeks: W,
    totals,
    dither,
    expected,
    meanUncapped,
    meanFull,
    meanLeft,
    meanSched,
    expUncapped: exp.uncapped,
    expSched: exp.sched,
    delta,
  };
}

// ---------------------------------------------------------------------------
// Simulation: pass 2 (matchups and the season)
// ---------------------------------------------------------------------------

type SimRow = RoundMatchup & { id: string | null; weekStart: number; weekEnd: number; isPlayoff: boolean; isMedian: boolean; isBye: boolean };

/**
 * The full run: pass 1, then per simulation the team-week totals on the score
 * grid, every open matchup settled with the app's rules, the regular season
 * through computeStandings (simulated rows carry final: true), seeding and the
 * bracket. Returns JSON-safe fractions (4 decimals).
 */
export async function simulateLeague(
  input: OddsInput,
  opts: { sims?: number; seed?: number; yieldEvery?: number; pause?: () => Promise<void> } = {},
): Promise<LeagueOdds> {
  const sims = opts.sims ?? ODDS_SIMS;
  const seed = opts.seed ?? oddsSeed(input.leagueId);
  const pass1 = await simulateTeamWeekTotals(input, { sims, seed, yieldEvery: opts.yieldEvery, pause: opts.pause });
  const { teamIds, matchups, schedule } = input;
  const NT = teamIds.length;
  const W = input.simWeeks.length;
  const E = Math.max(0, input.seasonEndWeek);
  const q = input.quantum;
  const cw = input.currentWeek;
  const teamIndex = new Map(teamIds.map((t, i) => [t, i]));

  const regular = matchups.filter((m) => !m.isPlayoff);
  const playoffRows = matchups.filter((m) => m.isPlayoff);
  const hasPlayoffRows = playoffRows.length > 0;
  const playoffByRound = new Map<number, SimRow[]>();
  for (const m of playoffRows) {
    const r = m.playoffRound ?? 1;
    const list = playoffByRound.get(r) ?? [];
    list.push({ ...m, id: m.id });
    playoffByRound.set(r, list);
  }
  const n = Math.min(schedule.playoffTeams, NT);

  const counted = matchups.filter((m) => !m.final && !m.isBye);
  const countIndex = new Map(counted.map((m, i) => [m.id, i]));
  const aCount = new Float64Array(counted.length);
  const tieCount = new Float64Array(counted.length);
  const bCount = new Float64Array(counted.length);
  const sumMedian = new Float64Array(counted.length);
  const playoffsCount = new Float64Array(NT);
  const titleCount = new Float64Array(NT);
  /** A team's expected range total: actuals plus the expected simulated part (consistent with the projections). */
  const expectedRange = (teamId: string, ws: number, we: number) => {
    const t = teamIndex.get(teamId)!;
    let s = 0;
    for (let w = Math.max(1, ws); w <= Math.min(we, E); w++) s += input.fixed[t][w - 1];
    input.simWeeks.forEach((w, j) => {
      if (w >= Math.max(1, ws) && w <= Math.min(we, E)) s += pass1.expected[t * W + j];
    });
    return s;
  };

  const T = new Float64Array(NT * E);
  const record = (m: { id: string | null; teamAId: string; isMedian: boolean; isPlayoff: boolean }, r: ReturnType<typeof settleMatchup>) => {
    const k = m.id === null ? undefined : countIndex.get(m.id);
    if (k === undefined) return;
    if (m.isMedian) sumMedian[k] += r.scoreB;
    if (m.isPlayoff) {
      if (r.winnerTeamId === m.teamAId) aCount[k]++;
      else bCount[k]++;
    } else if (r.scoreA > r.scoreB) aCount[k]++;
    else if (r.scoreA < r.scoreB) bCount[k]++;
    else tieCount[k]++;
  };

  for (let sim = 0; sim < sims; sim++) {
    if (opts.pause && opts.yieldEvery && sim > 0 && sim % opts.yieldEvery === 0) await opts.pause();

    // Team-week totals: actuals, plus the simulated part on the score grid with this sim's shared dither.
    for (let t = 0; t < NT; t++) for (let w = 1; w <= E; w++) T[t * E + w - 1] = input.fixed[t][w - 1];
    for (let j = 0; j < W; j++) {
      const w = input.simWeeks[j];
      if (w < 1 || w > E) continue;
      const u = pass1.dither[sim * W + j];
      for (let t = 0; t < NT; t++) {
        const v = pass1.totals[(sim * NT + t) * W + j];
        T[t * E + w - 1] = round2(input.fixed[t][w - 1] + q * Math.floor(v / q + u));
      }
    }
    const rangeCache = new Map<number, Map<string, number>>();
    const totalsFor = (ws: number, we: number): Map<string, number> => {
      const key = ws * 4096 + we;
      let m = rangeCache.get(key);
      if (!m) {
        m = new Map();
        for (let t = 0; t < NT; t++) {
          let s = 0;
          for (let w = Math.max(1, ws); w <= Math.min(we, E); w++) s += T[t * E + w - 1];
          m.set(teamIds[t], round2(s));
        }
        rangeCache.set(key, m);
      }
      return m;
    };

    // Regular season.
    const results: StandingsMatchup[] = [];
    for (const m of regular) {
      if (m.final) {
        results.push({ teamAId: m.teamAId, teamBId: m.teamBId, scoreA: m.scoreA ?? 0, scoreB: m.scoreB ?? 0, final: true, isPlayoff: false });
        continue;
      }
      if (m.isBye) continue;
      const r = settleMatchup(m, totalsFor(m.weekStart, m.weekEnd));
      record(m, r);
      results.push({ teamAId: m.teamAId, teamBId: m.teamBId, scoreA: r.scoreA, scoreB: r.scoreB, final: true, isPlayoff: false });
    }

    // Playoffs.
    let rows: SimRow[] | null = null;
    if (hasPlayoffRows) rows = playoffByRound.get(1) ?? null;
    else {
      const standings = computeStandings(teamIds, results, input.leagueId);
      if (n < 2) {
        if (standings.length) titleCount[teamIndex.get(standings[0].teamId)!]++;
      } else {
        const seeds = standings.slice(0, n).map((s) => s.teamId);
        for (const id of seeds) playoffsCount[teamIndex.get(id)!]++;
        rows = firstRoundRows(seeds, schedule).map((r) => ({ ...r, id: null }));
      }
    }
    let round = 1;
    while (rows && rows.length) {
      const settled: SimRow[] = rows.map((row) => {
        if (row.final) return { ...row, winnerTeamId: row.winnerTeamId ?? row.teamAId };
        const r = settleMatchup(row, totalsFor(row.weekStart, row.weekEnd));
        record(row, r);
        return { ...row, winnerTeamId: r.winnerTeamId, final: true };
      });
      const next: SimRow[] | null =
        playoffByRound.get(round + 1) ?? nextRoundRows(settled, round, schedule)?.map((r) => ({ ...r, id: null })) ?? null;
      if (!next) {
        const champion = settled[0]?.winnerTeamId;
        if (champion) titleCount[teamIndex.get(champion)!]++;
        break;
      }
      rows = next;
      round++;
    }
  }

  // Facts: seeding is settled once playoff rows exist; teams already out can't win the title.
  const out = new Set<string>();
  if (hasPlayoffRows) {
    const seeded = new Set<string>();
    for (const m of playoffByRound.get(1) ?? []) {
      seeded.add(m.teamAId);
      if (m.teamBId) seeded.add(m.teamBId);
    }
    for (const t of teamIds) if (!seeded.has(t)) out.add(t);
    for (const m of playoffRows) {
      if (!m.final || m.isBye || !m.teamBId || !m.winnerTeamId) continue;
      out.add(m.winnerTeamId === m.teamAId ? m.teamBId : m.teamAId);
    }
  }
  const teams: Record<string, TeamOdds> = {};
  teamIds.forEach((t, i) => {
    teams[t] = {
      playoffs: hasPlayoffRows || n < 2 ? null : r4(playoffsCount[i] / sims),
      title: out.has(t) ? null : r4(titleCount[i] / sims),
    };
  });
  const matchupOdds: Record<string, MatchupOdds> = {};
  counted.forEach((m, k) => {
    matchupOdds[m.id] = {
      a: r4(aCount[k] / sims),
      tie: r4(tieCount[k] / sims),
      b: r4(bCount[k] / sims),
      projA: round2(expectedRange(m.teamAId, m.weekStart, m.weekEnd)) + 0,
      // A median game's B is the median of the other teams (no closed form): its sample mean.
      projB: round2(m.teamBId ? expectedRange(m.teamBId, m.weekStart, m.weekEnd) : sumMedian[k] / sims) + 0,
    };
  });

  return {
    version: input.version,
    sims,
    currentWeek: cw,
    poolHasHistory: input.poolHasHistory,
    openRows: matchups.some((m) => !m.final && !m.isBye && m.weekEnd >= cw),
    playoffSpots: n,
    matchups: matchupOdds,
    teams,
  };
}
