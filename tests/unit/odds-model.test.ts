import { describe, expect, it } from "vitest";
import { matchupChanceView } from "@/lib/odds-format";
import {
  approvalLagCurve,
  buildOddsInput,
  caseSampler,
  CASE_DISPERSION,
  creditWeek,
  DOCKET_DISPERSION,
  filingUsedInWeek,
  frailtyTable,
  futureStarters,
  ODDS_MODEL_VERSION,
  oddsSeed,
  scoreQuantum,
  simulatedStarters,
  simulateLeague,
  simulateTeamWeekTotals,
  weekShares,
  type OddsInput,
  type OddsMatchup,
  type TeamWeekTotals,
} from "@/lib/odds";
import type { ActivityRates, CaseOutlook, Milestone } from "@/lib/outlook";
import {
  DEFAULT_WEEKLY_EVENT_RATES,
  type ProjectionCase,
  type ProjectionLawyer,
} from "@/lib/projections";
import { computeLawyerPoints, type AppearanceInput, type ScoringEventInput } from "@/lib/scoring";
import { presetScoring, SCORING_PRESETS, type ScoringSettings, type ValuedEventType } from "@/lib/settings";
import { computeStandings } from "@/lib/standings";
import { addDays, weekOfDate, zonedTimeToUtc } from "@/lib/time";
import { buildLeague, draftTeams, regularMatchups, scalePool, type LeagueSpec, type Pool } from "./fixtures/odds-league";
import { syntheticPool, POOL_SEASON_START } from "./fixtures/projection-pool";

const SEASON_START = "2026-11-30"; // a Monday
/** A date in week `w` (`d` 0 = Monday). */
const day = (w: number, d = 0) => addDays(SEASON_START, (w - 1) * 7 + d);
const halfPpf = presetScoring("half_ppf");
const steady = presetScoring("steady");

const lawyer = (id: string, firmId: string | null = null): ProjectionLawyer => ({ id, name: id, kind: "lawyer", position: "trial", firmId });
const firm = (id: string): ProjectionLawyer => ({ id, name: id, kind: "firm", position: "firm", firmId: null });
const kase = (id: string, p: Partial<ProjectionCase> = {}): ProjectionCase => ({ id, caseType: "civil", status: "active", filedOn: null, ...p });
const app = (lawyerId: string, caseId: string, side: "plaintiff" | "defendant" = "plaintiff"): AppearanceInput => ({ lawyerId, caseId, side });
const perSide = (plaintiff: number, defendant: number) => ({ plaintiff, defendant });
const activity = (p: { filings?: [number, number]; rulings?: [number, number]; grant?: [number, number] } = {}): ActivityRates => ({
  filingsPerWeek: perSide(...(p.filings ?? [0, 0])),
  rulingsPerWeek: perSide(...(p.rulings ?? [0, 0])),
  grantRate: perSide(...(p.grant ?? [0.5, 0.5])),
});
const outlook = (milestones: Milestone[], act: ActivityRates = activity()): CaseOutlook => ({
  asOf: day(-4),
  stage: "",
  activity: { ...act, basis: "" },
  milestones,
  sources: [],
});
/** A milestone from `windowStart` through `windowEnd` (default: certain, terminal, plaintiff appeal_won). */
const milestone = (windowStart: string, windowEnd: string, p: Partial<Milestone> = {}): Milestone => ({
  label: "Decision",
  windowStart,
  windowEnd,
  probability: 1,
  terminal: true,
  outcomes: [{ probability: 1, label: "Won", events: [{ type: "appeal_won", side: "plaintiff", lawyerId: null }] }],
  sourceUrl: null,
  ...p,
});
const verdictOutcomes = (pPlaintiff: number): Milestone["outcomes"] => [
  { probability: pPlaintiff, label: "Plaintiff", events: [{ type: "verdict_win", side: "plaintiff", lawyerId: null }] },
  { probability: 1 - pPlaintiff, label: "Defendant", events: [{ type: "verdict_win", side: "defendant", lawyerId: null }] },
];
let seq = 0;
const ev = (p: Partial<ScoringEventInput> & { occurredOn: string }): ScoringEventInput => ({
  id: `e${String(++seq).padStart(5, "0")}`,
  type: "filing",
  customPoints: null,
  caseId: "c1",
  side: "plaintiff",
  lawyerId: null,
  ...p,
});
const pool = (p: Partial<Pool>): Pool => ({ lawyers: [], cases: [], appearances: [], events: [], ...p });

const mean = (xs: ArrayLike<number>) => Array.from(xs).reduce((a, b) => a + b, 0) / xs.length;
const variance = (xs: ArrayLike<number>) => {
  const m = mean(xs);
  return Array.from(xs).reduce((a, x) => a + (x - m) ** 2, 0) / (xs.length - 1);
};
const corr = (xs: number[], ys: number[]) => {
  const mx = mean(xs);
  const my = mean(ys);
  let sxy = 0;
  let sxx = 0;
  let syy = 0;
  xs.forEach((x, i) => {
    sxy += (x - mx) * (ys[i] - my);
    sxx += (x - mx) ** 2;
    syy += (ys[i] - my) ** 2;
  });
  return sxy / Math.sqrt(sxx * syy);
};
/** Pre-dither simulated totals of one team-week across simulations. */
const samples = (r: TeamWeekTotals, team: number, j: number) => Array.from({ length: r.sims }, (_, s) => r.totals[(s * r.teams + team) * r.weeks + j]);
/** Sum over sim weeks `js` of one team's pre-dither totals, per simulation. */
const rangeSamples = (r: TeamWeekTotals, team: number, js: number[]) =>
  Array.from({ length: r.sims }, (_, s) => js.reduce((n, j) => n + r.totals[(s * r.teams + team) * r.weeks + j], 0));
const se = (p: number, n: number) => Math.sqrt((p * (1 - p)) / n);
const teamIdx = (input: OddsInput, id: string) => input.teamIds.indexOf(id);
const weekIdx = (input: OddsInput, w: number) => input.simWeeks.indexOf(w);
const playerIdx = (input: OddsInput, id: string) => input.players.findIndex((p) => p.id === id);

function league(spec: Omit<LeagueSpec, "seasonStart"> & { seasonStart?: string }) {
  return buildLeague({ seasonStart: SEASON_START, ...spec });
}

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

describe("creditWeek", () => {
  // Steady values with filing 8 under a cap of 36 (partial credit 4) and firm multiplier 1.5: every line is exact.
  const scoring: ScoringSettings = { ...steady, values: { ...steady.values, filing: 8 }, filingWeeklyCap: 36, firmMultiplier: 1.5 };
  const verdict = milestone(day(3), day(5, 6), {
    probability: 0.8,
    terminal: false,
    outcomes: [
      {
        probability: 0.6,
        label: "Plaintiff",
        events: [
          { type: "verdict_win", side: "plaintiff", lawyerId: null },
          { type: "verdict_loss", side: "defendant", lawyerId: null },
        ],
      },
      { probability: 0.4, label: "Defendant", events: [{ type: "dismissed_favorable", side: "defendant", lawyerId: null }] },
    ],
  });
  const argument = milestone(day(2, 4), day(2, 4), {
    probability: 0.9,
    terminal: false,
    outcomes: [{ probability: 1, label: "Argued", events: [{ type: "scotus_argument", side: null, lawyerId: "a" }] }],
  });
  // Co-counsel a and b (members of firm f) for the plaintiff on c1, c for the defendant; on c2, d for the
  // plaintiff and firm f itself for the defendant.
  const p = pool({
    lawyers: [firm("f"), lawyer("a", "f"), lawyer("b", "f"), lawyer("c"), lawyer("d")],
    cases: [kase("c1", { outlook: outlook([verdict, argument], activity({ filings: [1, 1], rulings: [0.2, 0.2] })) }), kase("c2")],
    appearances: [app("a", "c1"), app("b", "c1"), app("c", "c1", "defendant"), app("d", "c2"), app("f", "c2", "defendant")],
    // Already approved this week (Monday/Tuesday of week 2): three plaintiff filings on c1, one defendant filing on c2.
    events: [
      ev({ occurredOn: day(2, 0) }),
      ev({ occurredOn: day(2, 0) }),
      ev({ occurredOn: day(2, 1) }),
      ev({ occurredOn: day(2, 1), caseId: "c2", side: "defendant" }),
    ],
  });
  const built = league({ pool: p, scoring, today: day(2, 2), teams: { t1: ["a", "c"], t2: ["b", "d", "f"] } });
  const { input } = built;
  const sideOf = (caseId: string, side: 0 | 1) => input.sides.findIndex((s) => input.cases[s.caseIndex].id === caseId && s.side === side);
  const c1 = input.cases.find((c) => c.id === "c1")!;
  const [verdictIdx, argumentIdx] = c1.milestones;
  const weekOf = (d: string) => weekOfDate(d, SEASON_START);
  const points = (events: ScoringEventInput[], week: number) => {
    const res = computeLawyerPoints({ events, appearances: p.appearances, lawyers: p.lawyers, scoring, weekOf, totalWeeks: 10 });
    return (id: string) => res.get(id)?.byWeek.get(week) ?? 0;
  };
  type SideCounts = { filings: number; grants: number; denials: number };
  /** Synthetic approved events for per-side counts and milestone outcomes, on `date`. */
  function synthetic(date: string, counts: Record<string, SideCounts>, outcomes: Record<number, number>): ScoringEventInput[] {
    const out: ScoringEventInput[] = [];
    for (const [key, n] of Object.entries(counts)) {
      const [caseId, side] = key.split("|") as [string, "plaintiff" | "defendant"];
      for (let i = 0; i < n.filings; i++) out.push(ev({ occurredOn: date, caseId, side }));
      for (let i = 0; i < n.grants; i++) out.push(ev({ occurredOn: date, caseId, side, type: "motion_granted" }));
      for (let i = 0; i < n.denials; i++) out.push(ev({ occurredOn: date, caseId, side, type: "motion_denied" }));
    }
    for (const [mi, o] of Object.entries(outcomes)) {
      const m = Number(mi) === verdictIdx ? verdict : argument;
      for (const x of m.outcomes[o].events) out.push(ev({ occurredOn: date, caseId: "c1", type: x.type, side: x.side, lawyerId: x.lawyerId }));
    }
    return out;
  }
  function countsFor(counts: Record<string, SideCounts>, outcomes: Record<number, number>) {
    const filings = new Array(input.sides.length).fill(0);
    const other = new Array(input.sides.length).fill(0);
    for (const [key, n] of Object.entries(counts)) {
      const [caseId, side] = key.split("|");
      const s = sideOf(caseId, side === "plaintiff" ? 0 : 1);
      filings[s] = n.filings;
      other[s] = n.grants * scoring.values.motion_granted + n.denials * scoring.values.motion_denied;
    }
    const outcome = new Array(input.milestones.length).fill(-1);
    for (const [mi, o] of Object.entries(outcomes)) outcome[Number(mi)] = o;
    return { filings, other, outcome };
  }
  const counts: Record<string, SideCounts> = {
    "c1|plaintiff": { filings: 2, grants: 1, denials: 1 },
    "c1|defendant": { filings: 3, grants: 0, denials: 2 },
    "c2|plaintiff": { filings: 1, grants: 1, denials: 0 },
    "c2|defendant": { filings: 4, grants: 0, denials: 1 },
  };

  it("reads the filing cap already used this week (firm lines ÷ the multiplier)", () => {
    const j = weekIdx(input, 2);
    const capLeft = Object.fromEntries(input.players.map((pl) => [pl.id, pl.capLeft[j]]));
    // a, b: 3 × 8 used; c, d: none; f: 24 (c1) + 8 (c2), each event once.
    expect(capLeft).toEqual({ a: 12, b: 12, c: 36, d: 36, f: 4 });
    expect(input.players.every((pl) => pl.capLeft[weekIdx(input, 3)] === 36)).toBe(true);
    const used = filingUsedInWeek(built.live, p.events, 2, scoring.firmMultiplier);
    expect(used.get("f")).toBe(32);
    expect(built.live.get("f")!.byWeek.get(2)).toBe(32 * 1.5); // the firm lines themselves carry the multiplier
  });

  it("matches computeLawyerPoints for the current week (cap partly used) and a later week", () => {
    const j2 = weekIdx(input, 2);
    // Current week: simulated events after the approved ones, the argument happens.
    const outcomes2 = { [argumentIdx]: 0 };
    const extra = synthetic(day(2, 3), counts, outcomes2);
    const before = points(p.events, 2);
    const after = points([...p.events, ...extra], 2);
    const c2 = countsFor(counts, outcomes2);
    for (const pl of input.players) {
      const got = creditWeek(c2, pl, input.scoring, pl.capLeft[j2]);
      expect(got.left + got.scheduled, pl.id).toBeCloseTo(after(pl.id) - before(pl.id), 9);
      expect(got.full).toBeGreaterThanOrEqual(got.left - 1e-12);
    }
    // A later week (whole cap), each verdict outcome.
    for (const o of [0, 1]) {
      const outcomes3 = { [verdictIdx]: o };
      const pts = points(synthetic(day(3, 2), counts, outcomes3), 3);
      const c3 = countsFor(counts, outcomes3);
      for (const pl of input.players) {
        const got = creditWeek(c3, pl, input.scoring, scoring.filingWeeklyCap);
        expect(got.full, `${pl.id} outcome ${o}`).toBe(got.left);
        expect(got.full + got.scheduled, `${pl.id} outcome ${o}`).toBeCloseTo(pts(pl.id), 9);
      }
    }
    // Spot checks: the firm counts each event once and caps filings on raw points.
    const f = input.players[playerIdx(input, "f")];
    const got = creditWeek(c2, f, input.scoring, f.capLeft[j2]);
    // Raw: other = (12 − 4) on c1|P + (−4) on c2|D = 4; filings 2 + 4 = 6 × 8 = 48 capped to 4 left; × 1.5. Argument 32 × 1.5.
    expect(got.left).toBeCloseTo(1.5 * (4 + 4), 12);
    expect(got.full).toBeCloseTo(1.5 * (4 + 36), 12);
    expect(got.scheduled).toBeCloseTo(48, 12);
  });
});

describe("lineups for simulated weeks", () => {
  const roster = { trial: 1, appellate: 0, prosecutor: 0, defense: 0, flex: 1, firm: 1, bench: 2 };
  const players = [
    { id: "a", position: "trial" as const, preseasonRank: 3 },
    { id: "b", position: "trial" as const, preseasonRank: 1 },
    { id: "c", position: "defense" as const, preseasonRank: 2 },
    { id: "f", position: "firm" as const, preseasonRank: 5 },
  ];
  it("keeps saved starters and fills only empty slots, best rank first", () => {
    expect(futureStarters(["a", null, null], roster, players)).toEqual(["a", "b", "f"]);
    expect(futureStarters(["a", "c", "f"], roster, players)).toEqual(["a", "c", "f"]);
  });
  it("uses the saved lineup as is up to the editable week", () => {
    expect(simulatedStarters(3, 3, ["a", null, null], roster, players)).toEqual(["a", null, null]);
    expect(simulatedStarters(4, 3, ["a", null, null], roster, players)).toEqual(["a", "b", "f"]);
  });
});

describe("scoreQuantum", () => {
  it("is the largest grid every credited line sits on: 1 for Steady, 2 for presets with values in fours", () => {
    const expected: Record<string, number> = { steady: 1, outcomes: 2, half_ppf: 2, full_ppf: 2 };
    for (const preset of SCORING_PRESETS) expect(scoreQuantum(presetScoring(preset)), preset).toBe(expected[preset]);
    // The real league's custom values (filing 6, cap 100, motion denied −4, firms × 0.5) sit on whole points.
    expect(scoreQuantum({ ...steady, values: { ...steady.values, filing: 6, motion_denied: -4 }, filingWeeklyCap: 100, firmMultiplier: 0.5 })).toBe(1);
  });
  it("follows half-point values, partial filing credit and odd multipliers", () => {
    expect(scoreQuantum({ ...steady, values: { ...steady.values, filing: 6.5 } })).toBe(0.25); // 6.5 × 0.5 = 3.25
    expect(scoreQuantum({ ...halfPpf, filingWeeklyCap: 24.5 })).toBe(0.25); // partial credit 0.5, × 0.5
    expect(scoreQuantum({ ...steady, firmMultiplier: 0.3 })).toBe(0.2);
    expect(scoreQuantum({ ...steady, firmMultiplier: 1 / 3 })).toBe(0.01);
    expect(scoreQuantum({ ...halfPpf, values: { ...halfPpf.values, motion_granted: 16.5 } })).toBe(0.25);
  });
});

describe("approval lag and week shares", () => {
  const today = "2027-01-20"; // a Wednesday
  const tz = "America/New_York";
  const none = [1, ...new Array(14).fill(0)];
  /** Today at `hour` in New York. */
  const at = (hour: number) => zonedTimeToUtc(today, `${String(hour).padStart(2, "0")}:00`, tz);
  /** An event that happened `ago` days before today and was approved `lag` days later at `hour` New York time. */
  const reviewed = (ago: number, lag: number, hour = 22) => ({
    occurredOn: addDays(today, -ago),
    reviewedAt: zonedTimeToUtc(addDays(today, -ago + lag), `${String(hour).padStart(2, "0")}:00`, tz),
  });

  it("counts nothing as pending with fewer than 20 events in the sample window", () => {
    const few = Array.from({ length: 19 }, (_, i) => reviewed(20 + i, 5));
    expect(approvalLagCurve(few, tz, today, at(12))).toEqual(none);
    // Events outside 15–70 days ago don't count.
    const outside = [...few, reviewed(10, 5), reviewed(80, 5)];
    expect(approvalLagCurve(outside, tz, today, at(12))).toEqual(none);
  });

  it("measures lags in hours from the start of the event's league-local day, as of now", () => {
    // Half approved the same day at 10pm (22 h), half three days later at 10pm (94 h).
    const sample = [...Array.from({ length: 10 }, (_, i) => reviewed(20 + i, 0)), ...Array.from({ length: 10 }, (_, i) => reviewed(30 + i, 3))];
    const noon = approvalLagCurve(sample, tz, today, at(12));
    expect(noon).toHaveLength(15);
    expect(noon.slice(0, 5)).toEqual([1, 0.5, 0.5, 0.5, 0]);
    // At 11pm today's same-day approvals are in, and the day three days ago is fully approved.
    expect(approvalLagCurve(sample, tz, today, at(23)).slice(0, 4)).toEqual([0.5, 0.5, 0.5, 0]);
    // 10pm in New York is 3am UTC the next day: in UTC the same reviews come 27 and 99 hours after the day starts.
    expect(approvalLagCurve(sample, "UTC", today, new Date(`${today}T12:00:00Z`)).slice(0, 5)).toEqual([1, 0.5, 0.5, 0.5, 0]);
    const late = Array.from({ length: 20 }, (_, i) => reviewed(40 + i, 20));
    expect(approvalLagCurve(late, tz, today, at(12))).toEqual(new Array(15).fill(1));
  });

  it("doesn't count a morning review's approvals twice", () => {
    // Every event is approved the next morning at 9am.
    const sample = Array.from({ length: 30 }, (_, i) => reviewed(20 + i, 1, 9));
    const before = approvalLagCurve(sample, tz, today, at(7));
    expect(before.slice(0, 3)).toEqual([1, 1, 0]);
    const after = approvalLagCurve(sample, tz, today, at(15));
    expect(after.slice(0, 3)).toEqual([1, 0, 0]);
    // Wednesday: before the review, Tuesday is still to come in; after it, Monday and Tuesday are both in the actuals.
    expect(weekShares(day(3, 2), [3], SEASON_START, before)[0]).toBeCloseTo(6 / 7, 12);
    expect(weekShares(day(3, 2), [3], SEASON_START, after)[0]).toBeCloseTo(5 / 7, 12);
  });

  it("weekShares: full future days, plus the unapproved share of today and recent days", () => {
    expect(weekShares(day(3, 0), [3, 4], SEASON_START, none)).toEqual([1, 1]); // Monday
    expect(weekShares(day(3, 6), [3], SEASON_START, none)).toEqual([1 / 7]); // Sunday
    const u = [1, 0.5, 0.2, 0.1, ...new Array(11).fill(0)];
    const [prev, cur] = weekShares(day(3, 2), [2, 3], SEASON_START, u); // Wednesday
    expect(cur).toBeCloseTo((5 + 0.5 + 0.2) / 7, 12);
    expect(prev).toBeCloseTo(0.1 / 7, 12); // last Sunday is 3 days ago
    // Today counts only its part not approved yet.
    expect(weekShares(day(3, 2), [3], SEASON_START, [0.75, ...new Array(14).fill(0)])[0]).toBeCloseTo(4.75 / 7, 12);
    // Nothing past 14 days.
    expect(weekShares(day(5, 0), [2], SEASON_START, new Array(15).fill(1))).toEqual([0]);
  });
});

describe("frailty tables", () => {
  it("have mean exactly 1 and about the Gamma(k)/k variance", () => {
    for (const k of [DOCKET_DISPERSION, CASE_DISPERSION]) {
      const t = frailtyTable(k);
      expect(t).toHaveLength(512);
      expect(mean(t)).toBeCloseTo(1, 12);
      const v = mean(Array.from(t, (x) => (x - 1) ** 2));
      expect(v).toBeGreaterThan(0.97 / k);
      expect(v).toBeLessThan(1 / k);
      for (let i = 1; i < t.length; i++) expect(t[i]).toBeGreaterThan(t[i - 1]);
    }
  });
});

// ---------------------------------------------------------------------------
// Engine
// ---------------------------------------------------------------------------

/** A mid-size league on the synthetic pool, in the current week (Wednesday of week 3) with a lag curve. */
function poolSpec(): LeagueSpec {
  const sp = syntheticPool(3);
  const individuals = sp.lawyers.filter((l) => l.kind === "lawyer").map((l) => l.id).sort();
  const firms = sp.lawyers.filter((l) => l.kind === "firm").map((l) => l.id).sort();
  const teams: Record<string, string[]> = {};
  for (let t = 0; t < 6; t++) teams[`team-${t}`] = [...individuals.slice(t * 6, t * 6 + 6), firms[t % firms.length]];
  return {
    pool: sp,
    seasonStart: POOL_SEASON_START,
    today: addDays(POOL_SEASON_START, 2 * 7 + 2),
    teams,
    lag: [1, 0.4, 0.25, 0.15, 0.1, 0.05, 0.02, ...new Array(8).fill(0)],
    schedule: { matchupWeeks: 2, regularSeasonMatchups: 5, playoffTeams: 4, playoffRoundWeeks: 1 },
  };
}
const poolLeague = (p: Partial<LeagueSpec> = {}) => buildLeague({ ...poolSpec(), ...p });

describe("simulateLeague — determinism", () => {
  it("is a pure function of input and seed, also when it yields", async () => {
    const { input } = poolLeague();
    const a = await simulateLeague(input, { sims: 400, seed: 7 });
    const b = await simulateLeague(input, { sims: 400, seed: 7 });
    let pauses = 0;
    const c = await simulateLeague(input, { sims: 400, seed: 7, yieldEvery: 100, pause: async () => void pauses++ });
    expect(b).toEqual(a);
    expect(c).toEqual(a);
    expect(pauses).toBe(2 * 3); // both passes
    expect((await simulateLeague(input, { sims: 400 })).sims).toBe(400);
  });

  it("doesn't depend on the order of the raw inputs", () => {
    const sp = syntheticPool(3);
    const shuffle = <T>(xs: T[]) => xs.map((x, i) => [x, (i * 7919) % xs.length] as const).sort((p, q) => p[1] - q[1]).map(([x]) => x);
    const shuffled = { lawyers: shuffle(sp.lawyers), cases: shuffle(sp.cases), appearances: shuffle(sp.appearances), events: shuffle(sp.events) };
    const base = poolLeague();
    const spec = poolSpec();
    const reversedTeams = Object.fromEntries(Object.entries(spec.teams).reverse());
    const again = buildLeague({ ...spec, pool: shuffled, teams: reversedTeams, matchups: [...base.input.matchups].reverse() });
    expect(JSON.stringify(again.input)).toBe(JSON.stringify(base.input));
  });

  it("another seed moves the numbers only by sampling noise", async () => {
    const { input } = poolLeague();
    const sims = 1000;
    const a = await simulateLeague(input, { sims, seed: 1 });
    const b = await simulateLeague(input, { sims, seed: 2 });
    expect(Object.keys(b.matchups)).toEqual(Object.keys(a.matchups));
    let moved = 0;
    for (const [id, x] of Object.entries(a.matchups)) {
      const y = b.matchups[id];
      for (const k of ["a", "tie", "b"] as const) {
        const p = (x[k] + y[k]) / 2;
        expect(Math.abs(x[k] - y[k]), `${id}.${k}`).toBeLessThanOrEqual(4 * Math.SQRT2 * se(p, sims) + 1e-9);
        if (x[k] !== y[k]) moved++;
      }
    }
    for (const [id, x] of Object.entries(a.teams)) {
      const p = (x.title! + b.teams[id].title!) / 2;
      expect(Math.abs(x.title! - b.teams[id].title!)).toBeLessThanOrEqual(4 * Math.SQRT2 * se(p, sims) + 1e-9);
    }
    expect(moved).toBeGreaterThan(0);
    expect(oddsSeed("league-1")).toBe(oddsSeed("league-1"));
    expect(oddsSeed("league-1")).not.toBe(oddsSeed("league-2"));
  });
});

describe("simulateTeamWeekTotals — means match the projection targets", () => {
  it("pre-dither means are fixed + Σ(share·base + sched − λ·(mean D_full − mean D_left)) up to sampling noise; δ is small", async () => {
    const { input, model } = poolLeague();
    expect(input.simWeeks[0]).toBeLessThan(3); // a lag-only week (recent days not approved yet)
    expect(input.simWeeks).toContain(3);
    const sims = 2000;
    const r = await simulateTeamWeekTotals(input, { sims, seed: 3 });
    const W = r.weeks;
    let fullCapWeeks = 0;
    input.teamIds.forEach((_, t) => {
      input.simWeeks.forEach((w, j) => {
        let expected = 0;
        let target = 0;
        let bookkeeping = 0;
        let fullCap = true;
        for (const i of input.starters[t][j]) {
          const pl = input.players[i];
          const pj = i * W + j;
          const tgt = input.share[j] * pl.base[j] + pl.sched[j];
          expected += tgt - pl.lambda[j] * (r.meanFull[pj] - r.meanLeft[pj]);
          target += tgt;
          bookkeeping += pl.lambda[j] * r.meanLeft[pj] + r.meanSched[pj] + r.delta[pj];
          if (pl.capLeft[j] < input.scoring.filingWeeklyCap) fullCap = false;
        }
        const xs = samples(r, t, j);
        const m = mean(xs);
        expect(m).toBeCloseTo(bookkeeping, 8);
        expect(r.expected[t * W + j]).toBeCloseTo(expected, 8);
        expect(Math.abs(m - expected), `team ${t} week ${w}`).toBeLessThanOrEqual((4 * Math.sqrt(variance(xs))) / Math.sqrt(sims) + 1e-9);
        if (fullCap) {
          fullCapWeeks++;
          expect(expected).toBeCloseTo(target, 8);
        }
      });
    });
    expect(fullCapWeeks).toBeGreaterThan(input.teamIds.length * 5);
    // Targets are the projection's weekly expectation in every later week.
    for (const pl of input.players) {
      input.simWeeks.forEach((w, j) => {
        if (w <= 3) return;
        expect(input.share[j]).toBe(1);
        expect(pl.base[j] + pl.sched[j]).toBeCloseTo(model!.players.get(pl.id)!.weekly.get(w)!.points, 5);
      });
    }
    // δ is a small correction: the draws, not the constant, carry the mean.
    let absDelta = 0;
    let absTarget = 0;
    input.players.forEach((pl, i) => {
      input.simWeeks.forEach((_, j) => {
        absDelta += Math.abs(r.delta[i * W + j]);
        absTarget += Math.abs(input.share[j] * pl.base[j] + pl.sched[j]);
      });
    });
    expect(absDelta / absTarget).toBeLessThan(0.15);
  });

  it("δ carries no sampling noise unless the filing cap truncates a draw", async () => {
    // Steady values with a cap no draw reaches: δ is the same for every seed.
    const scoring: ScoringSettings = { ...steady, filingWeeklyCap: 10_000 };
    const { input } = poolLeague({ scoring });
    const a = await simulateTeamWeekTotals(input, { sims: 300, seed: 1 });
    const b = await simulateTeamWeekTotals(input, { sims: 300, seed: 2 });
    expect(Array.from(a.meanUncapped)).toEqual(Array.from(a.meanFull));
    a.delta.forEach((d, k) => expect(d).toBeCloseTo(b.delta[k], 9));
    expect(Array.from(a.meanFull)).not.toEqual(Array.from(b.meanFull));
  });

  it("projected totals are actuals plus the expected simulated part; the dithered draws average to them", async () => {
    const { input } = poolLeague();
    const sims = 2000;
    const r = await simulateTeamWeekTotals(input, { sims, seed: 5 });
    const out = await simulateLeague(input, { sims, seed: 5 });
    const q = input.quantum;
    let checked = 0;
    for (const m of input.matchups) {
      const o = out.matchups[m.id];
      if (!o || m.isPlayoff || !m.teamBId) continue;
      for (const [teamId, proj] of [
        [m.teamAId, o.projA],
        [m.teamBId, o.projB],
      ] as const) {
        const t = teamIdx(input, teamId);
        const weeks = Array.from({ length: m.weekEnd - m.weekStart + 1 }, (_, k) => m.weekStart + k);
        let expected = 0;
        for (const w of weeks) expected += input.fixed[t][w - 1] + (weekIdx(input, w) >= 0 ? r.expected[t * r.weeks + weekIdx(input, w)] : 0);
        expect(proj).toBeCloseTo(expected, 2);
        // The range totals as simulateLeague scores them: each simulated week on the grid with the shared dither.
        const totals = Array.from({ length: sims }, (_, s) =>
          weeks.reduce((sum, w) => {
            const j = weekIdx(input, w);
            if (j < 0) return sum + input.fixed[t][w - 1];
            const v = r.totals[(s * r.teams + t) * r.weeks + j];
            return sum + Math.round((input.fixed[t][w - 1] + q * Math.floor(v / q + r.dither[s * r.weeks + j])) * 100) / 100;
          }, 0),
        );
        expect(Math.abs(mean(totals) - proj), `${m.id} ${teamId}`).toBeLessThanOrEqual((4 * Math.sqrt(variance(totals))) / Math.sqrt(sims) + 0.01);
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(10);
  });
});

describe("case-level draws — survival and phase match the projection", () => {
  // A terminal decision whose window starts in week −1, a trial (non-terminal, acquittal ends the case, switches
  // the docket pace) and a sentencing that leaves no event (it may have happened unseen).
  const decision = milestone(day(-1), day(4, 6), { probability: 0.7, outcomes: verdictOutcomes(0.5) });
  const trial = milestone(day(0), day(3, 6), {
    probability: 0.8,
    terminal: false,
    outcomes: [
      { probability: 0.6, label: "Conviction", events: [{ type: "verdict_win", side: "plaintiff", lawyerId: null }] },
      { probability: 0.3, label: "Acquittal", events: [{ type: "verdict_win", side: "defendant", lawyerId: null }], endsCase: true },
      { probability: 0.1, label: "Mistrial", events: [] },
    ],
    activityAfter: activity({ filings: [0.2, 0.2] }),
  });
  const sentencing = milestone(day(-6), day(5, 6), { probability: 0.6, outcomes: [{ probability: 1, label: "Sentenced", events: [] }] });
  const p = pool({
    lawyers: [lawyer("a")],
    cases: [kase("c1", { caseType: "criminal", outlook: outlook([decision, trial, sentencing], activity({ filings: [1, 1] })) })],
    appearances: [app("a", "c1")],
  });

  for (const [label, today] of [
    ["preseason (week −2)", day(-2, 2)],
    ["mid-week (Wednesday of week 2)", day(2, 2)],
  ] as const) {
    it(label, () => {
      const { input, model } = league({ pool: p, today, teams: { t1: ["a"] }, schedule: { regularSeasonMatchups: 6 } });
      const mc = model!.cases.get("c1")!.outlook!;
      const survival = new Map(mc.survival);
      const after = new Map(mc.after);
      if (today < day(1)) expect(input.milestones.some((m) => m.before > 0)).toBe(true);
      expect(input.milestones.some((m) => m.unseen > 0)).toBe(true);
      const draw = caseSampler(input, 11);
      const sims = 4000;
      for (const w of input.simWeeks) {
        let open = 0;
        let switched = 0;
        for (let s = 0; s < sims; s++) {
          const d = draw(0, s);
          if (w <= d.endWeek) open++;
          if (d.afterFrom < w) switched++;
        }
        const ps = survival.get(w)!;
        const pa = after.get(w)!;
        expect(Math.abs(open / sims - ps), `open at week ${w}`).toBeLessThanOrEqual(4 * se(ps, sims) + 1e-5);
        expect(Math.abs(switched / sims - pa), `after at week ${w}`).toBeLessThanOrEqual(4 * se(pa, sims) + 1e-5);
      }
    });

    it(`${label}: δ's exact expectations match the draws (docket with the pace switch, milestone points)`, async () => {
      const lag = [1, 0.3, 0.2, 0.1, ...new Array(11).fill(0)];
      const { input } = league({ pool: p, today, lag, teams: { t1: ["a"] }, schedule: { regularSeasonMatchups: 6 } });
      const sims = 20000;
      const r = await simulateTeamWeekTotals(input, { sims, seed: 12 });
      const pl = input.players[0];
      const W = r.weeks;
      expect(pl.credits.length).toBeGreaterThan(0);
      input.simWeeks.forEach((w, j) => {
        // Milestone points: exactly the scheduled target.
        expect(r.expSched[j], `sched at week ${w}`).toBeCloseTo(pl.sched[j], 4); // inputs are rounded to 1e-6
        // The draws (λ·D_full + S, i.e. the samples without δ) average to λ·(E[D_uncapped] − truncation) + E[S].
        const xs = samples(r, 0, j).map((x) => x - r.delta[j]);
        const truncation = r.meanUncapped[j] - r.meanFull[j];
        const expected = pl.lambda[j] * (r.expUncapped[j] - truncation) + r.expSched[j];
        expect(Math.abs(mean(xs) - expected), `week ${w}`).toBeLessThanOrEqual((4 * Math.sqrt(variance(xs))) / Math.sqrt(sims) + 1e-9);
        expect(W).toBe(input.simWeeks.length);
      });
    });
  }
});

/** Two lawyers on separate cases with the same outlook, one per team, one regular matchup per week. */
function twinLeague(extra: Partial<LeagueSpec> = {}) {
  const act = activity({ filings: [1.5, 1], rulings: [0.4, 0.3], grant: [0.6, 0.5] });
  const m = (from: number) => milestone(day(from), day(from + 2, 6), { probability: 0.6, outcomes: verdictOutcomes(0.55) });
  return league({
    pool: pool({
      lawyers: [lawyer("x"), lawyer("y")],
      cases: [kase("c1", { outlook: outlook([m(2)], act) }), kase("c2", { outlook: outlook([m(2)], act) })],
      appearances: [app("x", "c1"), app("y", "c2")],
    }),
    today: day(0, 3),
    teams: { t1: ["x"], t2: ["y"] },
    ...extra,
  });
}

describe("simulateLeague — symmetry", () => {
  it("structurally identical teams have equal chances; swapping A and B swaps them exactly", async () => {
    const sims = 2000;
    const { input } = twinLeague();
    const out = await simulateLeague(input, { sims, seed: 4 });
    for (const o of Object.values(out.matchups)) {
      expect(Math.abs(o.a - o.b)).toBeLessThanOrEqual(4 * Math.sqrt((o.a + o.b) / sims) + 1e-9);
    }
    const swapped: OddsInput = { ...input, matchups: input.matchups.map((m) => ({ ...m, teamAId: m.teamBId!, teamBId: m.teamAId })) };
    const back = await simulateLeague(swapped, { sims, seed: 4 });
    for (const [id, o] of Object.entries(out.matchups)) {
      expect(back.matchups[id]).toEqual({ a: o.b, tie: o.tie, b: o.a, projA: o.projB, projB: o.projA });
    }
  });
});

describe("simulateTeamWeekTotals — correlation", () => {
  const act = activity({ filings: [2, 1.5], rulings: [0.5, 0.5], grant: [0.6, 0.4] });
  const decisive = milestone(day(1), day(1, 6), { probability: 1, outcomes: verdictOutcomes(0.6) });
  const p = pool({
    lawyers: [firm("f"), lawyer("x"), lawyer("y"), lawyer("pl"), lawyer("df"), lawyer("i1"), lawyer("i2"), lawyer("z", "f")],
    cases: [
      kase("c1", { outlook: outlook([], act) }),
      kase("c2", { outlook: outlook([decisive]) }), // no docket, one decisive milestone
      kase("c3", { outlook: outlook([], act) }),
      kase("c4", { outlook: outlook([], act) }),
      kase("c5", { outlook: outlook([], act) }),
    ],
    appearances: [app("x", "c1"), app("y", "c1"), app("pl", "c2"), app("df", "c2", "defendant"), app("i1", "c3"), app("i2", "c4"), app("z", "c5")],
  });
  const teams = { cc1: ["x"], cc2: ["y"], op1: ["pl"], op2: ["df"], in1: ["i1"], in2: ["i2"], both: ["f", "z"], firm: ["f"], lawyer: ["z"] };
  const matchups = (ids: [string, string][]) =>
    ids.map(
      ([a, b], i): OddsMatchup => ({
        ...regularMatchups(["a", "b"], { timezone: "UTC", lockTime: "06:00", matchupWeeks: 1, regularSeasonMatchups: 1, playoffTeams: 0, playoffRoundWeeks: 1 })[0],
        id: `m${i}`,
        teamAId: a,
        teamBId: b,
      }),
    );
  const built = league({
    pool: p,
    today: day(0, 3),
    teams,
    schedule: { regularSeasonMatchups: 1 },
    matchups: matchups([
      ["cc1", "cc2"],
      ["op1", "op2"],
      ["in1", "in2"],
    ]),
  });

  it("co-counsel move together, opposite sides of a ruling move against each other, other cases independently", async () => {
    const { input } = built;
    const sims = 2000;
    const r = await simulateTeamWeekTotals(input, { sims, seed: 9 });
    const out = await simulateLeague(input, { sims, seed: 9 });
    const at = (team: string) => samples(r, teamIdx(input, team), 0);
    expect(corr(at("cc1"), at("cc2"))).toBeGreaterThan(0.9);
    expect(out.matchups.m0.tie).toBeGreaterThan(0.8);
    expect(corr(at("op1"), at("op2"))).toBeLessThan(-0.5);
    expect(Math.abs(out.matchups.m1.a - 0.6)).toBeLessThanOrEqual(4 * se(0.6, sims));
    expect(Math.abs(corr(at("in1"), at("in2")))).toBeLessThan(0.1);
    // A firm and its own lawyer both starting: positively correlated, so more variance than the two apart.
    expect(variance(at("both"))).toBeGreaterThan(variance(at("firm")) + variance(at("lawyer")));
  });

  it("a season total's variance grows faster than the number of weeks (season-long case multiplier)", async () => {
    const { input } = league({
      pool: pool({
        lawyers: [lawyer("x")],
        cases: [kase("c1", { outlook: outlook([], activity({ rulings: [3, 0], grant: [1, 0.5] })) })],
        appearances: [app("x", "c1")],
      }),
      today: day(0, 3),
      teams: { t1: ["x"] },
      schedule: { regularSeasonMatchups: 8 },
    });
    const r = await simulateTeamWeekTotals(input, { sims: 4000, seed: 2 });
    const v2 = variance(rangeSamples(r, 0, [0, 1]));
    const v8 = variance(rangeSamples(r, 0, [0, 1, 2, 3, 4, 5, 6, 7]));
    expect(v8 / v2).toBeGreaterThan(5);
  });
});

describe("docket draws", () => {
  it("an unresearched side has compound-Poisson variance with the frailty term", async () => {
    // Outcomes scoring (filings score 0): only the typical event mix counts. No history, so the pool's mean is the default's.
    const scoring = presetScoring("outcomes");
    const { input } = league({
      pool: pool({ lawyers: [lawyer("x")], cases: [kase("c1")], appearances: [app("x", "c1")] }),
      scoring,
      today: day(0, 3),
      teams: { t1: ["x"] },
      schedule: { regularSeasonMatchups: 10 },
    });
    const sims = 40000;
    const r = await simulateTeamWeekTotals(input, { sims, seed: 6 });
    const side = input.sides[0].typical!;
    const mix = (Object.entries(DEFAULT_WEEKLY_EVENT_RATES.civil) as [ValuedEventType, number][]).filter(
      ([t, f]) => t !== "filing" && f > 0 && scoring.values[t] !== 0,
    );
    const total = mix.reduce((s, [, f]) => s + f, 0);
    const ex = mix.reduce((s, [, f], i) => s + (f / total) * side.mix.values[i], 0);
    const ex2 = mix.reduce((s, [, f], i) => s + (f / total) * side.mix.values[i] ** 2, 0);
    const varG = (1 + 1 / CASE_DISPERSION) * (1 + 1 / DOCKET_DISPERSION) - 1;
    const mu = side.others;
    const lambda = input.players[0].lambda[0];
    expect(lambda).toBeCloseTo(1, 6); // no history: the projection is the typical rate itself
    const expected = lambda ** 2 * (mu * ex2 + mu ** 2 * ex ** 2 * varG);
    const measured = mean(input.simWeeks.map((_, j) => variance(samples(r, 0, j))));
    expect(measured / expected).toBeGreaterThan(0.9);
    expect(measured / expected).toBeLessThan(1.1);
  });

  it("λ stays 1 when grants and denials nearly cancel (no inflated variance)", async () => {
    // Half-PPF, grant rate 0.43: 0.43 × 16 − 0.57 × 12 ≈ 0.04 per ruling, but own filing history pushes the projection up.
    const history = Array.from({ length: 16 }, (_, i) => ev({ occurredOn: day(-7 + Math.floor(i / 2), 1) }));
    const { input } = league({
      pool: pool({
        lawyers: [lawyer("x")],
        cases: [kase("c1", { outlook: outlook([], activity({ rulings: [2, 0], grant: [0.43, 0.5] })) })],
        appearances: [app("x", "c1")],
        events: history,
      }),
      today: day(1, 0),
      teams: { t1: ["x"] },
      schedule: { regularSeasonMatchups: 1 },
    });
    const pl = input.players[0];
    expect(pl.base[0]).toBeGreaterThan(3);
    expect(pl.lambda[0]).toBe(1);
    const r = await simulateTeamWeekTotals(input, { sims: 4000, seed: 8 });
    const varG = (1 + 1 / CASE_DISPERSION) * (1 + 1 / DOCKET_DISPERSION) - 1;
    const ev1 = 0.43 * 16 - 0.57 * 12;
    const ev2 = 0.43 * 256 + 0.57 * 144;
    const rawSd = Math.sqrt(2 * ev2 + 4 * ev1 ** 2 * varG);
    const sd = Math.sqrt(variance(samples(r, 0, 0)));
    expect(sd / rawSd).toBeGreaterThan(1 / 1.5);
    expect(sd / rawSd).toBeLessThan(1.5);
  });
});

describe("live period", () => {
  const act = activity({ filings: [1, 0.5], rulings: [0.5, 0.2], grant: [0.6, 0.5] });
  const argument = (d: number) =>
    milestone(day(2, d), day(2, d), { probability: 0.9, terminal: true, outcomes: [{ probability: 1, label: "Decided", events: [{ type: "appeal_won", side: "plaintiff", lawyerId: null }] }] });

  it("Wednesday, nothing unapproved expected: actual + 5/7 of the week's docket + the milestones still to come", async () => {
    const later = milestone(day(3), day(3, 6), { probability: 0.5, terminal: false, outcomes: verdictOutcomes(0.7) });
    const { input, model } = league({
      pool: pool({
        lawyers: [lawyer("x")],
        cases: [kase("c1", { outlook: outlook([argument(4), later], act) })],
        appearances: [app("x", "c1")],
        events: [ev({ occurredOn: day(2, 0), type: "motion_granted" })], // 16 points on Monday, no filings
      }),
      today: day(2, 2),
      teams: { t1: ["x"] },
      schedule: { matchupWeeks: 2, regularSeasonMatchups: 2 },
    });
    expect(input.simWeeks).toEqual([2, 3, 4]);
    expect(input.share[0]).toBeCloseTo(5 / 7, 6);
    expect(input.fixed[0][1]).toBe(16);
    const mp = model!.players.get("x")!;
    const pl = input.players[0];
    // Friday's argument is still to come: its full probability, worth appeal_won.
    expect(input.milestones[0].cw).toEqual({ remaining: 0.9, awaiting: 0, quiet: 0 });
    expect(pl.sched[0]).toBeCloseTo(0.9 * halfPpf.values.appeal_won, 6);
    expect(pl.base[0]).toBeCloseTo(mp.weekly.get(2)!.base, 6);
    expect(pl.capLeft[0]).toBe(halfPpf.filingWeeklyCap);
    const sims = 2000;
    const r = await simulateTeamWeekTotals(input, { sims, seed: 1 });
    const expected = (5 / 7) * mp.weekly.get(2)!.base + 0.9 * halfPpf.values.appeal_won + mp.weekly.get(3)!.points;
    expect(r.expected[0] + r.expected[1]).toBeCloseTo(expected, 5);
    const xs = rangeSamples(r, 0, [0, 1]);
    expect(Math.abs(mean(xs) - expected)).toBeLessThanOrEqual((4 * Math.sqrt(variance(xs))) / Math.sqrt(sims));
    const out = await simulateLeague(input, { sims, seed: 1 });
    expect(out.currentWeek).toBe(2);

  });

  it("the filing cap already used this week leaves only the rest", async () => {
    const filings = (n: number) => Array.from({ length: n }, () => ev({ occurredOn: day(2, 0) }));
    const run = async (used: number) => {
      const { input } = league({
        pool: pool({ lawyers: [firm("f")], cases: [kase("c1", { outlook: outlook([], activity({ filings: [4, 0], rulings: [1, 0], grant: [1, 0] })) })], appearances: [app("f", "c1")], events: filings(used) }),
        today: day(2, 2),
        teams: { t1: ["f"] },
        schedule: { regularSeasonMatchups: 2 },
      });
      const sims = 4000;
      const r = await simulateTeamWeekTotals(input, { sims, seed: 3 });
      const pl = input.players[0];
      const xs = samples(r, 0, 0);
      expect(Math.abs(mean(xs) - r.expected[0])).toBeLessThanOrEqual((4 * Math.sqrt(variance(xs))) / Math.sqrt(sims) + 1e-9);
      return { pl, r, target: input.share[0] * pl.base[0] + pl.sched[0], m: r.expected[0], share: input.share[0] };
    };
    // Six filings already approved: the cap (24 = 6 × 4) is used up, so only rulings (granted, 16 × 0.5) can add.
    const capped = await run(6);
    expect(capped.pl.capLeft[0]).toBe(0);
    expect(capped.r.meanFull[0]).toBeGreaterThan(capped.r.meanLeft[0]);
    expect(capped.r.meanLeft[0] / (0.5 * 16 * capped.share)).toBeGreaterThan(0.9);
    expect(capped.r.meanLeft[0] / (0.5 * 16 * capped.share)).toBeLessThan(1.1);
    expect(capped.m).toBeCloseTo(capped.target - capped.pl.lambda[0] * (capped.r.meanFull[0] - capped.r.meanLeft[0]), 9);
    // Half of the cap used: below the full expectation, above the capped-out case.
    const half = await run(3);
    expect(half.pl.capLeft[0]).toBe(12);
    expect(half.m).toBeLessThan(half.target);
    expect(half.m).toBeGreaterThan(capped.m);
  });

  it("a one-day milestone earlier this week scores only through the lag curve but still ends the case", async () => {
    const { input } = league({
      pool: pool({
        lawyers: [lawyer("x"), lawyer("y")],
        cases: [kase("c1", { outlook: outlook([argument(0)], act) }), kase("c2", { outlook: outlook([argument(4)], act) })],
        appearances: [app("x", "c1"), app("y", "c2")],
      }),
      today: day(2, 2),
      teams: { t1: ["x"], t2: ["y"] },
      schedule: { regularSeasonMatchups: 3 },
    });
    expect(input.milestones[0].cw).toEqual({ remaining: 0, awaiting: 0, quiet: 0.9 }); // Monday, u ≡ 0
    expect(input.milestones[1].cw).toEqual({ remaining: 0.9, awaiting: 0, quiet: 0 }); // Friday
    expect(input.players[0].sched[0]).toBe(0);
    expect(input.players[1].sched[0]).toBeCloseTo(0.9 * halfPpf.values.appeal_won, 6);
    const draw = caseSampler(input, 3);
    let ended = 0;
    let scored = 0;
    for (let s = 0; s < 2000; s++) {
      const monday = draw(0, s);
      expect(monday.milestones[0].scoreWeek).toBeNull();
      if (monday.endWeek === 2) ended++;
      if (draw(1, s).milestones[0].scoreWeek === 2) scored++;
    }
    expect(Math.abs(ended / 2000 - 0.9)).toBeLessThan(4 * se(0.9, 2000));
    expect(Math.abs(scored / 2000 - 0.9)).toBeLessThan(4 * se(0.9, 2000));
    // With half of Monday's activity still unapproved, half of its chance scores this week.
    const lagged = league({
      pool: pool({ lawyers: [lawyer("x")], cases: [kase("c1", { outlook: outlook([argument(0)], act) })], appearances: [app("x", "c1")] }),
      today: day(2, 2),
      lag: [1, 0, 0.5, ...new Array(12).fill(0)],
      teams: { t1: ["x"] },
      schedule: { regularSeasonMatchups: 3 },
    }).input;
    expect(lagged.milestones[0].cw).toEqual({ remaining: 0, awaiting: 0.45, quiet: 0.45 });
  });

  it("recent unapproved days add a simulated lag-only week", () => {
    const { input } = league({
      pool: pool({ lawyers: [lawyer("x")], cases: [kase("c1", { outlook: outlook([], act) })], appearances: [app("x", "c1")] }),
      today: day(3, 2),
      lag: [1, 0.5, 0.2, 0.1, ...new Array(11).fill(0)],
      teams: { t1: ["x"] },
      schedule: { regularSeasonMatchups: 4 },
    });
    expect(input.simWeeks).toEqual([2, 3, 4]);
    expect(input.share[0]).toBeCloseTo(0.1 / 7, 6);
    expect(input.share[1]).toBeCloseTo((5 + 0.5 + 0.2) / 7, 6);
    // A lag-only week uses the current week's docket base and has no milestones.
    expect(input.players[0].base[0]).toBe(input.players[0].base[1]);
    expect(input.players[0].sched[0]).toBe(0);
    // Finalized weeks are never simulated.
    expect(league({ ...specLag(), finalized: new Set([2]) }).input.simWeeks).toEqual([3, 4]);
  });
  const specLag = () => ({
    pool: pool({ lawyers: [lawyer("x")], cases: [kase("c1", { outlook: outlook([], act) })], appearances: [app("x", "c1")] }),
    today: day(3, 2),
    lag: [1, 0.5, 0.2, 0.1, ...new Array(11).fill(0)],
    teams: { t1: ["x"] },
    schedule: { regularSeasonMatchups: 4 },
  });

  it("a big lead with little left to play shows >99%; weeks long over are settled facts", async () => {
    const spec = {
      pool: pool({ lawyers: [lawyer("x"), lawyer("y")], cases: [kase("c1", { outlook: outlook([], act) })], appearances: [app("x", "c1"), app("y", "c1", "defendant")] }),
      today: day(2, 6), // Sunday: one day left
      teams: { t1: ["x"], t2: ["y"] },
      schedule: { matchupWeeks: 2, regularSeasonMatchups: 2 },
      teamWeek: (t: string, w: number) => (w === 1 ? (t === "t1" ? 200 : 0) : w === 2 ? 0 : undefined),
    };
    const { input } = league(spec);
    const out = await simulateLeague(input, { sims: 1000, seed: 1 });
    const o = out.matchups[input.matchups[0].id];
    expect(o.a).toBeGreaterThan(0.99);
    expect(matchupChanceView(o, { phase: "live", isMedian: false, isPlayoff: false })!.a).toBe(">99%");
    // Wednesday of week 5: weeks 1–2 ended more than 14 days ago (not finalized), so they aren't simulated even
    // with a lag curve; weeks 3–4 still have unapproved days. The weeks 1–2 matchup is the same for any seed.
    const late = league({ ...spec, today: day(5, 2), lag: [1, ...new Array(14).fill(0.5)], schedule: { matchupWeeks: 2, regularSeasonMatchups: 3 } }).input;
    expect(late.simWeeks).toEqual([3, 4, 5, 6]);
    const x = await simulateLeague(late, { sims: 300, seed: 1 });
    const y = await simulateLeague(late, { sims: 300, seed: 99 });
    expect(x.matchups[late.matchups[0].id]).toEqual(y.matchups[late.matchups[0].id]);
    expect(x.matchups[late.matchups[0].id]).toMatchObject({ a: 1, tie: 0, b: 0, projA: 200, projB: 0 });
  });
});

describe("ties, playoff rows, median games and byes", () => {
  const empty = pool({ lawyers: [lawyer("x")], cases: [kase("c1")], appearances: [app("x", "c1")] });
  const row = (p: Partial<OddsMatchup>): OddsMatchup => ({
    id: "r1",
    period: 1,
    weekStart: 1,
    weekEnd: 1,
    isPlayoff: false,
    playoffRound: null,
    bracketSlot: null,
    teamAId: "t1",
    teamBId: "t2",
    isMedian: false,
    isBye: false,
    seedA: null,
    seedB: null,
    final: false,
    scoreA: null,
    scoreB: null,
    winnerTeamId: null,
    ...p,
  });

  it("two teams without starters tie a regular-season matchup", async () => {
    const { input } = league({ pool: empty, today: day(1, 0), teams: { t1: [], t2: [] }, matchups: [row({})], schedule: { regularSeasonMatchups: 1 } });
    const out = await simulateLeague(input, { sims: 200, seed: 1 });
    expect(out.matchups.r1).toEqual({ a: 0, tie: 1, b: 0, projA: 0, projB: 0 });
  });

  it("a playoff tie goes to the better seed", async () => {
    const playoff = (seedA: number, seedB: number) =>
      league({
        pool: empty,
        today: day(1, 0),
        teams: { t1: [], t2: [] },
        status: "playoffs",
        matchups: [row({ isPlayoff: true, playoffRound: 1, bracketSlot: 0, seedA, seedB, period: 2 })],
        schedule: { regularSeasonMatchups: 1, playoffTeams: 2 },
        seasonEndWeek: 1,
      }).input;
    const top = await simulateLeague(playoff(1, 4), { sims: 200, seed: 1 });
    expect(top.matchups.r1).toMatchObject({ a: 1, tie: 0, b: 0 });
    expect(top.teams).toEqual({ t1: { playoffs: null, title: 1 }, t2: { playoffs: null, title: 0 } });
    const bottom = await simulateLeague(playoff(4, 1), { sims: 200, seed: 1 });
    expect(bottom.matchups.r1).toMatchObject({ a: 0, tie: 0, b: 1 });
  });

  it("median games play the median of the other teams", async () => {
    const median = (aPoints: number) =>
      league({
        pool: empty,
        today: day(3, 2),
        teams: { A: [], B: [], C: [] },
        matchups: [row({ id: "med", teamAId: "A", teamBId: null, isMedian: true }), row({ id: "bc", teamAId: "B", teamBId: "C" })],
        schedule: { regularSeasonMatchups: 1 },
        teamWeek: (t) => ({ A: aPoints, B: 10, C: 20 })[t],
      }).input;
    const tie = await simulateLeague(median(15), { sims: 100, seed: 1 });
    expect(tie.matchups.med).toEqual({ a: 0, tie: 1, b: 0, projA: 15, projB: 15 });
    expect(tie.matchups.bc).toMatchObject({ b: 1 });
    const win = await simulateLeague(median(25), { sims: 100, seed: 1 });
    expect(win.matchups.med).toMatchObject({ a: 1, tie: 0, b: 0 });
  });

  it("byes and final rows get no chances; playoff rows are counted by winner", async () => {
    const { input } = league({
      pool: empty,
      today: day(1, 0),
      teams: { t1: [], t2: [], t3: [] },
      status: "playoffs",
      matchups: [
        row({ id: "done", final: true, scoreA: 10, scoreB: 5, winnerTeamId: "t1", weekStart: 0, weekEnd: 0 }),
        row({ id: "bye", isPlayoff: true, playoffRound: 1, bracketSlot: 0, teamAId: "t1", teamBId: null, isBye: true, final: true, winnerTeamId: "t1", seedA: 1 }),
        row({ id: "semi", isPlayoff: true, playoffRound: 1, bracketSlot: 1, teamAId: "t2", teamBId: "t3", seedA: 2, seedB: 3 }),
      ],
      schedule: { regularSeasonMatchups: 1, playoffTeams: 3 },
      seasonEndWeek: 2,
    });
    const out = await simulateLeague(input, { sims: 100, seed: 1 });
    expect(Object.keys(out.matchups)).toEqual(["semi"]);
    expect(out.matchups.semi.tie).toBe(0);
  });
});

describe("season chances", () => {
  it("playoff spots and titles add up (Σ playoffs = n, Σ title = 1, title ≤ playoffs)", async () => {
    const { input } = poolLeague();
    const out = await simulateLeague(input, { sims: 1000, seed: 2 });
    const teams = Object.values(out.teams);
    expect(out.playoffSpots).toBe(4);
    expect(teams.reduce((s, t) => s + t.playoffs!, 0)).toBeCloseTo(4, 9);
    expect(teams.reduce((s, t) => s + t.title!, 0)).toBeCloseTo(1, 9);
    for (const t of teams) expect(t.title!).toBeLessThanOrEqual(t.playoffs! + 1e-12);
    expect(new Set(Object.keys(out.teams))).toEqual(new Set(input.teamIds));
  });

  // Four teams, three one-week periods; the first two are final.
  const four = ["t1", "t2", "t3", "t4"];
  const stored = (period: number, a: string, b: string, scoreA: number, scoreB: number, id = `p${period}${a}`): OddsMatchup => ({
    id,
    period,
    weekStart: period,
    weekEnd: period,
    isPlayoff: false,
    playoffRound: null,
    bracketSlot: null,
    teamAId: a,
    teamBId: b,
    isMedian: false,
    isBye: false,
    seedA: null,
    seedB: null,
    final: true,
    scoreA,
    scoreB,
    winnerTeamId: scoreA > scoreB ? a : scoreB > scoreA ? b : null,
  });
  const quiet = pool({ lawyers: [lawyer("x")], cases: [kase("c1")], appearances: [app("x", "c1")] });
  const firstTwo = [stored(1, "t1", "t2", 30, 20), stored(1, "t3", "t4", 30, 20), stored(2, "t1", "t3", 30, 20), stored(2, "t2", "t4", 30, 20)];

  it("an unsettled matchup with fixed actuals decides the last playoff spot (simulated rows count as final)", async () => {
    // t1 2-0, t2 1-1, t3 1-1, t4 0-2. Week 3 is over (not finalized, nothing left to approve): t3 beats t2 25–15.
    const open = [{ ...stored(3, "t2", "t3", 0, 0), final: false, scoreA: null, scoreB: null, winnerTeamId: null }, { ...stored(3, "t1", "t4", 0, 0), final: false, scoreA: null, scoreB: null, winnerTeamId: null }];
    const { input } = league({
      pool: quiet,
      today: day(4, 2),
      teams: { t1: [], t2: [], t3: [], t4: [] },
      matchups: [...firstTwo, ...open],
      schedule: { regularSeasonMatchups: 3, playoffTeams: 2 },
      teamWeek: (t, w) => (w === 3 ? { t1: 40, t2: 15, t3: 25, t4: 10 }[t] : undefined),
    });
    const out = await simulateLeague(input, { sims: 200, seed: 1 });
    expect(out.teams.t1.playoffs).toBe(1);
    expect(out.teams.t3.playoffs).toBe(1);
    expect(out.teams.t2.playoffs).toBe(0);
    expect(out.teams.t4.playoffs).toBe(0);
    expect(out.matchups[open[0].id]).toMatchObject({ a: 0, b: 1, projA: 15, projB: 25 });
    expect(out.openRows).toBe(false); // only awaiting rows are left
  });

  it("with every regular matchup final, seeds are computeStandings' top n", async () => {
    const third = [stored(3, "t2", "t3", 10, 40), stored(3, "t1", "t4", 10, 40)];
    const { input } = league({ pool: quiet, today: day(4, 0), teams: { t1: [], t2: [], t3: [], t4: [] }, matchups: [...firstTwo, ...third], schedule: { regularSeasonMatchups: 3, playoffTeams: 2, playoffRoundWeeks: 1 } });
    const out = await simulateLeague(input, { sims: 100, seed: 1 });
    const standings = computeStandings(
      four,
      [...firstTwo, ...third].map((m) => ({ ...m, scoreA: m.scoreA!, scoreB: m.scoreB! })),
      input.leagueId,
    );
    const seeds = standings.slice(0, 2).map((s) => s.teamId);
    for (const t of four) expect(out.teams[t].playoffs).toBe(seeds.includes(t) ? 1 : 0);
    // No starters in the final: a tie, so the top seed wins.
    expect(out.teams[seeds[0]].title).toBe(1);
  });

  it("six teams: the top two seeds get byes and the bracket plays through", async () => {
    const six = ["t1", "t2", "t3", "t4", "t5", "t6"];
    const { input } = league({
      pool: quiet,
      today: day(1, 0),
      teams: Object.fromEntries(six.map((t) => [t, []])),
      schedule: { regularSeasonMatchups: 1, playoffTeams: 6 },
      // Week 1 (regular season) decides the seeds t1 > t2 > … ; in the playoff weeks only seed 2 scores.
      teamWeek: (t, w) => (w === 1 ? 100 - six.indexOf(t) : t === "t2" ? 50 : 0),
      matchups: regularMatchups(six, { timezone: "UTC", lockTime: "06:00", matchupWeeks: 1, regularSeasonMatchups: 1, playoffTeams: 6, playoffRoundWeeks: 1 }).map((m) => {
        const [scoreA, scoreB] = [100 - six.indexOf(m.teamAId), 100 - six.indexOf(m.teamBId!)];
        return { ...m, final: true, scoreA, scoreB, winnerTeamId: scoreA > scoreB ? m.teamAId : m.teamBId };
      }),
    });
    expect(input.seasonEndWeek).toBe(4); // 1 regular week + 3 rounds
    // Approved actuals already dated in later weeks count there too.
    expect(input.fixed[input.teamIds.indexOf("t2")]).toEqual([99, 50, 50, 50]);
    const out = await simulateLeague(input, { sims: 100, seed: 1 });
    for (const t of six) expect(out.teams[t].playoffs).toBe(1);
    expect(out.teams.t2.title).toBe(1);
  });

  it("no playoffs (0 or 1 spots): the best record wins the title", async () => {
    for (const playoffTeams of [0, 1]) {
      const { input } = poolLeague({ schedule: { matchupWeeks: 2, regularSeasonMatchups: 5, playoffTeams, playoffRoundWeeks: 1 } });
      const out = await simulateLeague(input, { sims: 400, seed: 1 }); // k/400 is exact in 4 decimals
      expect(Object.values(out.teams).every((t) => t.playoffs === null)).toBe(true);
      expect(Object.values(out.teams).reduce((s, t) => s + t.title!, 0)).toBeCloseTo(1, 9);
    }
  });

  it("existing round-1 rows: seeding is a fact, a team already out can't win the title", async () => {
    const p1 = (slot: number, a: string, b: string, seedA: number, seedB: number, final: boolean, winner: string | null): OddsMatchup => ({
      id: `po${slot}`,
      period: 4,
      weekStart: 4,
      weekEnd: 4,
      isPlayoff: true,
      playoffRound: 1,
      bracketSlot: slot,
      teamAId: a,
      teamBId: b,
      isMedian: false,
      isBye: false,
      seedA,
      seedB,
      final,
      scoreA: final ? 10 : null,
      scoreB: final ? 20 : null,
      winnerTeamId: winner,
    });
    const { input } = poolLeague({
      status: "playoffs",
      teams: Object.fromEntries(Object.entries(poolSpec().teams).slice(0, 4)),
      matchups: [p1(0, "team-0", "team-3", 1, 4, true, "team-3"), p1(1, "team-1", "team-2", 2, 3, false, null)],
      schedule: { matchupWeeks: 1, regularSeasonMatchups: 3, playoffTeams: 4, playoffRoundWeeks: 1 },
    });
    const out = await simulateLeague(input, { sims: 500, seed: 1 });
    expect(Object.values(out.teams).every((t) => t.playoffs === null)).toBe(true);
    expect(out.teams["team-0"].title).toBeNull();
    expect(out.teams["team-3"].title!).toBeGreaterThan(0);
    expect(Object.values(out.teams).reduce((s, t) => s + (t.title ?? 0), 0)).toBeCloseTo(1, 9);
    expect(Object.keys(out.matchups)).toEqual(["po1"]);
    expect(out.openRows).toBe(true);
  });
});

describe("common random numbers", () => {
  it("adding a starter on an already-simulated case leaves every other team's totals bit-identical", async () => {
    const decision = milestone(day(2), day(5, 6), { probability: 0.8, outcomes: verdictOutcomes(0.5) });
    const argument = milestone(day(3, 2), day(3, 2), {
      probability: 0.9,
      terminal: false,
      outcomes: [{ probability: 1, label: "Argued", events: [{ type: "scotus_argument", side: null, lawyerId: "w" }] }],
    });
    const act = activity({ filings: [1, 1], rulings: [0.3, 0.3] });
    const p = pool({
      lawyers: [lawyer("x"), lawyer("y"), lawyer("z"), lawyer("w")],
      cases: [kase("c1", { outlook: outlook([decision, argument], act) }), kase("c2", { outlook: outlook([], act) }), kase("c3")],
      appearances: [app("x", "c1"), app("y", "c2"), app("z", "c3"), app("y", "c1", "defendant"), app("w", "c1", "defendant")],
    });
    const spec = { pool: p, today: day(1, 2), schedule: { regularSeasonMatchups: 6 } };
    const before = league({ ...spec, teams: { t1: ["x"], t2: ["y"], t3: ["z"] } }).input;
    const after = league({ ...spec, teams: { t1: ["x", "w"], t2: ["y"], t3: ["z"] } }).input;
    expect(after.cases.map((c) => c.id)).toEqual(before.cases.map((c) => c.id));
    const a = await simulateTeamWeekTotals(before, { sims: 300, seed: 5 });
    const b = await simulateTeamWeekTotals(after, { sims: 300, seed: 5 });
    for (const team of ["t2", "t3"]) {
      const t = teamIdx(before, team);
      for (let j = 0; j < a.weeks; j++) expect(samples(b, t, j)).toEqual(samples(a, t, j));
    }
    const t1 = teamIdx(before, "t1");
    expect(samples(b, t1, 2)).not.toEqual(samples(a, t1, 2));
  });
});

describe("output", () => {
  it("is JSON-safe and keyed only by matchup and team ids", async () => {
    const { input } = poolLeague();
    const out = await simulateLeague(input, { sims: 200, seed: 1 });
    expect(JSON.parse(JSON.stringify(out))).toEqual(out);
    const ids = new Set(input.matchups.filter((m) => !m.final && !m.isBye).map((m) => m.id));
    expect(new Set(Object.keys(out.matchups))).toEqual(ids);
    expect(Object.keys(out.teams).sort()).toEqual([...input.teamIds].sort());
    expect(out).toMatchObject({ version: ODDS_MODEL_VERSION, sims: 200, currentWeek: 3, poolHasHistory: true, openRows: true });
    for (const o of Object.values(out.matchups)) {
      expect(o.a + o.tie + o.b).toBeCloseTo(1, 9);
      for (const x of [o.a, o.tie, o.b]) expect(Math.round(x * 1e4) / 1e4).toBe(x);
    }
  });
});

describe("preseason", () => {
  it("simulates every season week from week 1's projection, with December mass before week 1", async () => {
    const early = milestone("2026-11-20", day(2, 6), { probability: 0.9, outcomes: verdictOutcomes(0.5) });
    const { input, model } = league({
      pool: pool({ lawyers: [lawyer("x")], cases: [kase("c1", { outlook: outlook([early], activity({ filings: [1, 1] })) })], appearances: [app("x", "c1")] }),
      today: "2026-11-18",
      teams: { t1: ["x"] },
      schedule: { regularSeasonMatchups: 5 },
    });
    expect(input.currentWeek).toBeLessThanOrEqual(0);
    expect(model!.target).toBe(1);
    expect(input.simWeeks).toEqual([1, 2, 3, 4, 5]);
    expect(input.share).toEqual([1, 1, 1, 1, 1]);
    expect(input.milestones[0].before).toBeGreaterThan(0);
    expect(input.milestones[0].cw).toBeNull();
    const pl = input.players[0];
    input.simWeeks.forEach((w, j) => expect(pl.base[j] + pl.sched[j]).toBeCloseTo(model!.players.get("x")!.weekly.get(w)!.points, 5));
    const out = await simulateLeague(input, { sims: 200, seed: 1 });
    expect(Object.keys(out.matchups)).toHaveLength(0); // one team: no matchups
  });

  it("buildOddsInput with no model simulates nothing", () => {
    const input = buildOddsInput({
      leagueId: "l",
      status: "in_season",
      schedule: { timezone: "UTC", lockTime: "06:00", matchupWeeks: 1, regularSeasonMatchups: 2, playoffTeams: 0, playoffRoundWeeks: 1 },
      scoring: halfPpf,
      seasonStart: SEASON_START,
      teamIds: ["b", "a"],
      matchups: [],
      currentWeek: 4,
      today: day(4, 1),
      lag: [1, ...new Array(14).fill(0.3)],
      seasonEndWeek: 2,
      finalizedWeeks: new Set([1]),
      teamWeek: (t, w) => (t === "a" ? w : 2 * w) + 0.1234567,
      starters: () => ["x"],
      filingUsed: new Map(),
      model: null,
      poolHasHistory: false,
    });
    expect(input.teamIds).toEqual(["a", "b"]);
    expect(input.simWeeks).toEqual([]);
    expect(input.players).toEqual([]);
    expect(input.fixed).toEqual([
      [1.123457, 2.123457],
      [2.123457, 4.123457],
    ]);
  });
});

describe("speed", () => {
  it("simulates a realistic league (≈50 cases, 210 players, 10 teams, 26 weeks) in well under the budget", async () => {
    const pool = scalePool({ seasonStart: SEASON_START, caseCount: 50, individuals: 200, firms: 10, throughWeek: 0, seed: 3 });
    const { input } = league({
      pool,
      today: day(0, 2),
      teams: draftTeams(pool, 10, 8),
      schedule: { matchupWeeks: 2, regularSeasonMatchups: 11, playoffTeams: 4, playoffRoundWeeks: 2 },
    });
    expect(input.simWeeks).toHaveLength(26);
    expect(input.cases.length).toBeGreaterThan(40);
    const t0 = performance.now();
    const out = await simulateLeague(input, { sims: 2000, seed: 1 });
    const ms = performance.now() - t0;
    expect(Object.values(out.teams).reduce((s, t) => s + t.title!, 0)).toBeCloseTo(1, 9);
    // About 0.5–0.7 s on a 2.1 GHz container; the bound only catches pathological slowdowns.
    expect(ms).toBeLessThan(10_000);
  }, 30_000);
});
