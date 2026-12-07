import { describe, expect, it } from "vitest";
import type { CaseOutlook, Milestone } from "@/lib/outlook";
import {
  buildProjectionModel,
  defaultCaseRates,
  projectionWeeks,
  projectPool,
  type ProjectionCase,
  type ProjectionInput,
  type ProjectionLawyer,
} from "@/lib/projections";
import type { AppearanceInput, ScoringEventInput } from "@/lib/scoring";
import { presetScoring, type Position, type ScoringSettings } from "@/lib/settings";
import { addDays } from "@/lib/time";

const SEASON_START = "2026-11-02"; // a Monday
const halfPpf = presetScoring("half_ppf");

/** A date inside week `w` (Tuesday by default). Weeks ≤ 0 are preseason. */
const inWeek = (w: number, day = 1) => addDays(SEASON_START, (w - 1) * 7 + day);

const lawyer = (id: string, position: Position = "trial", firmId: string | null = null): ProjectionLawyer => ({
  id,
  name: id.toUpperCase(),
  kind: "lawyer",
  position,
  firmId,
});
const firm = (id: string): ProjectionLawyer => ({ id, name: id.toUpperCase(), kind: "firm", position: "firm", firmId: null });
const kase = (id: string, p: Partial<ProjectionCase> = {}): ProjectionCase => ({
  id,
  caseType: "civil",
  status: "active",
  filedOn: null,
  ...p,
});
const app = (lawyerId: string, caseId: string, side: "plaintiff" | "defendant" = "plaintiff"): AppearanceInput => ({ lawyerId, caseId, side });

let seq = 0;
const ev = (p: Partial<ScoringEventInput> & { week: number }): ScoringEventInput => {
  const { week, ...rest } = p;
  return {
    id: `e${String(++seq).padStart(5, "0")}`,
    type: "custom",
    customPoints: 2,
    occurredOn: inWeek(week),
    caseId: "c1",
    side: "plaintiff",
    lawyerId: null,
    ...rest,
  };
};
/** One event per week for weeks from..to (inclusive). */
const weekly = (from: number, to: number, p: Partial<ScoringEventInput>): ScoringEventInput[] => {
  const out: ScoringEventInput[] = [];
  for (let w = from; w <= to; w++) out.push(ev({ ...p, week: w }));
  return out;
};

function run(p: Partial<ProjectionInput> & Pick<ProjectionInput, "lawyers" | "cases" | "appearances" | "events">, scoring: ScoringSettings = halfPpf) {
  return projectPool({
    scoring,
    seasonStart: SEASON_START,
    historyThroughWeek: 0,
    remainingWeeks: 30,
    ...p,
  });
}

describe("projectPool — no history", () => {
  it("uses the documented default per active case when the pool has no events", () => {
    const res = run({
      lawyers: [lawyer("a")],
      cases: [kase("c1"), kase("c2")],
      appearances: [app("a", "c1"), app("a", "c2", "defendant")],
      events: [],
    });
    const d = defaultCaseRates(halfPpf).civil;
    const p = res.projections.get("a")!;
    expect(res.poolHasHistory).toBe(false);
    expect(p.inputs).toMatchObject({ activeCases: 2, eventsLookback: 0, observedWeeks: 0, ownRate: null, ownWeight: 0 });
    expect(p.projectedWeek).toBeCloseTo(2 * (d.other + d.filing), 2);
    expect(p.inputs.priorRate).toBe(p.projectedWeek);
    expect(p.restOfSeason).toBeCloseTo(p.projectedWeek * 30, 2);
    // No history → widest range, and it includes 0 (scoreless weeks are likely).
    expect(p.low).toBe(0);
    expect(p.high).toBeCloseTo(p.projectedWeek * 2, 1);
  });

  it("default rates follow the league's scoring values and filing cap", () => {
    const outcomes = defaultCaseRates(presetScoring("outcomes"));
    const full = defaultCaseRates(presetScoring("full_ppf"));
    expect(outcomes.civil.filing).toBe(0); // filings are worth 0
    expect(full.civil.filing).toBeGreaterThan(defaultCaseRates(halfPpf).civil.filing);
    const capped = defaultCaseRates({ ...halfPpf, values: { ...halfPpf.values, filing: 10 }, filingWeeklyCap: 1 });
    expect(capped.civil.filing).toBeCloseTo(0.5 * 1, 5); // one filing scores at most the cap
    const negative = defaultCaseRates({ ...halfPpf, values: { ...halfPpf.values, filing: -1 } });
    expect(negative.civil.filing).toBe(0); // negative filings never score
  });

  it("new lawyers in a pool with history get the pool's base rate for their case type", () => {
    // Five lawyers, each on an active civil case scoring 40 points every week.
    const vets = ["v1", "v2", "v3", "v4", "v5"];
    const cases = [...vets.map((v) => kase(`case-${v}`)), kase("fresh", { filedOn: inWeek(1) })];
    const events = vets.flatMap((v) => weekly(-7, 0, { caseId: `case-${v}`, customPoints: 40 }));
    const input = {
      lawyers: [...vets.map((v) => lawyer(v)), lawyer("rookie")],
      cases,
      appearances: [...vets.map((v) => app(v, `case-${v}`)), app("rookie", "fresh")],
      events,
    };
    const exact = run({ ...input, options: { priorShrinkageWeeks: 0 } }).projections.get("rookie")!;
    expect(exact.inputs.observedWeeks).toBe(0); // case filed after the history window
    expect(exact.inputs.priorRate).toBe(40);
    expect(exact.projectedWeek).toBe(40);

    const shrunk = run(input).projections.get("rookie")!;
    const d = defaultCaseRates(halfPpf).civil;
    // Pulled a little toward the default, but mostly the pool's rate.
    expect(shrunk.projectedWeek).toBeGreaterThan(30);
    expect(shrunk.projectedWeek).toBeLessThan(40);
    expect(shrunk.projectedWeek).toBeGreaterThan(d.other + d.filing);
  });

  it("uses position-specific base rates when there is data, else the case-type rate", () => {
    // Prosecutors on criminal cases score 4/week; defense attorneys 0/week.
    const lawyers = [lawyer("p1", "prosecutor"), lawyer("d1", "defense"), lawyer("p2", "prosecutor"), lawyer("d2", "defense")];
    const cases = [kase("k1", { caseType: "criminal" }), kase("k2", { caseType: "criminal", filedOn: inWeek(2) })];
    const appearances = [app("p1", "k1", "plaintiff"), app("d1", "k1", "defendant"), app("p2", "k2", "plaintiff"), app("d2", "k2", "defendant")];
    const events = weekly(-7, 0, { caseId: "k1", side: "plaintiff", customPoints: 4 });
    const res = run({ lawyers, cases, appearances, events, options: { priorShrinkageWeeks: 0 } });
    expect(res.projections.get("p2")!.inputs.priorRate).toBe(4);
    expect(res.projections.get("d2")!.inputs.priorRate).toBe(0);
  });
});

describe("projectPool — own history", () => {
  it("strong history dominates the prior", () => {
    const others = ["q1", "q2", "q3", "q4"];
    const res = run({
      lawyers: [lawyer("busy10"), ...others.map((q) => lawyer(q))],
      cases: [kase("c1"), ...others.map((q) => kase(`case-${q}`))],
      appearances: [app("busy10", "c1"), ...others.map((q) => app(q, `case-${q}`))],
      events: weekly(-7, 0, { caseId: "c1", customPoints: 10 }),
    });
    const p = res.projections.get("busy10")!;
    expect(p.inputs.observedWeeks).toBe(8);
    expect(p.inputs.ownRate).toBe(10);
    expect(p.inputs.ownWeight).toBeCloseTo(8 / 12, 2);
    expect(p.inputs.eventsLookback).toBe(8);
    expect(Math.abs(p.projectedWeek - 10)).toBeLessThan(Math.abs(p.projectedWeek - p.inputs.priorRate));
    expect(p.projectedWeek).toBeGreaterThan(6.5);
    expect(p.high).toBeGreaterThan(p.projectedWeek);
    // 8 of 8 weeks with points, shrunk toward a pool where most weeks are scoreless.
    expect(p.activityRate).toBeGreaterThan(0.6);
    expect(p.activityRate).toBeLessThan(1);
    // Other lawyers have 8 observed scoreless weeks.
    const q = res.projections.get("q1")!;
    expect(q.inputs.ownRate).toBe(0);
    expect(q.projectedWeek).toBeLessThan(p.projectedWeek);
    expect(q.low).toBe(0);
  });

  it("the range excludes 0 only when weeks with points are reliable", () => {
    const names = ["a", "b", "c", "d"];
    const res = run({
      lawyers: names.map((n) => lawyer(n)),
      cases: names.map((n) => kase(`case-${n}`)),
      appearances: names.map((n) => app(n, `case-${n}`)),
      events: names.flatMap((n) => weekly(-7, 0, { caseId: `case-${n}`, customPoints: 4 })),
    });
    const p = res.projections.get("a")!;
    expect(p.activityRate).toBeGreaterThan(0.8);
    expect(p.low).toBeGreaterThan(0);
    expect(p.low).toBeLessThan(p.projectedWeek);
    expect(p.high).toBeGreaterThan(p.projectedWeek);
  });

  it("weights recent weeks more (half-life 3 weeks)", () => {
    const res = run({
      lawyers: [lawyer("recent"), lawyer("old")],
      cases: [kase("cr"), kase("co")],
      appearances: [app("recent", "cr"), app("old", "co")],
      events: [...weekly(-2, 0, { caseId: "cr", customPoints: 6 }), ...weekly(-7, -5, { caseId: "co", customPoints: 6 })],
    });
    const r = res.projections.get("recent")!;
    const o = res.projections.get("old")!;
    const w = (age: number) => Math.pow(0.5, age / 3);
    let total = 0;
    for (let a = 0; a < 8; a++) total += w(a);
    expect(r.inputs.ownRate).toBeCloseTo((6 * (w(0) + w(1) + w(2))) / total, 2);
    expect(o.inputs.ownRate).toBeCloseTo((6 * (w(5) + w(6) + w(7))) / total, 2);
    expect(r.projectedWeek).toBeGreaterThan(o.projectedWeek);
    expect(r.inputs.eventsLookback).toBe(o.inputs.eventsLookback);
  });

  it("only counts weeks inside the lookback window, including preseason weeks", () => {
    const res = run({
      historyThroughWeek: -1, // season starts in two weeks
      lawyers: [lawyer("a")],
      cases: [kase("c1")],
      appearances: [app("a", "c1")],
      events: [
        ev({ week: -9, customPoints: 50 }), // before the 8-week window
        ...weekly(-5, -2, { customPoints: 3 }),
        ev({ week: 0, customPoints: 50 }), // current, unfinished week
      ],
    });
    const p = res.projections.get("a")!;
    expect(res.poolHasHistory).toBe(true);
    expect(p.inputs.eventsLookback).toBe(4);
    expect(p.inputs.observedWeeks).toBe(8); // recording started at week -9
    expect(p.inputs.ownRate).toBeGreaterThan(0);
    expect(p.inputs.ownRate).toBeLessThan(3);
  });

  it("doesn't count weeks before the pool started recording or before the case started", () => {
    const res = run({
      lawyers: [lawyer("a"), lawyer("b")],
      cases: [kase("c1"), kase("c2", { filedOn: inWeek(-1) })],
      appearances: [app("a", "c1"), app("b", "c2")],
      events: [ev({ week: -3, caseId: "c1", customPoints: 4 })],
    });
    expect(res.projections.get("a")!.inputs.observedWeeks).toBe(4); // weeks -3..0
    expect(res.projections.get("b")!.inputs.observedWeeks).toBe(2); // weeks -1..0
    expect(res.projections.get("b")!.inputs.ownRate).toBe(0);
  });
});

describe("projectPool — closed cases", () => {
  it("closed cases contribute nothing going forward; no active cases projects 0", () => {
    const res = run({
      lawyers: [lawyer("gone"), lawyer("mixed")],
      cases: [kase("closed", { status: "closed" }), kase("open")],
      appearances: [app("gone", "closed"), app("mixed", "closed"), app("mixed", "open")],
      events: weekly(-7, 0, { caseId: "closed", customPoints: 8 }),
    });
    const gone = res.projections.get("gone")!;
    expect(gone).toMatchObject({ projectedWeek: 0, low: 0, high: 0, activityRate: 0, restOfSeason: 0 });
    expect(gone.inputs.activeCases).toBe(0);
    const mixed = res.projections.get("mixed")!;
    expect(mixed.inputs.activeCases).toBe(1);
    expect(mixed.inputs.eventsLookback).toBe(0); // events on the closed case don't count
    expect(mixed.inputs.ownRate).toBe(0);
  });

  it("closed cases still inform the base rate, counted as open through their last event", () => {
    const res = run({
      lawyers: [lawyer("z"), lawyer("c")],
      cases: [kase("closed", { status: "closed" }), kase("open")],
      appearances: [app("z", "closed"), app("c", "open")],
      events: weekly(-7, -4, { caseId: "closed", customPoints: 2 }),
      options: { priorShrinkageWeeks: 0 },
    });
    // 8 points over 4 closed-case weeks + 8 open-case weeks with 0 points.
    expect(res.projections.get("c")!.inputs.priorRate).toBeCloseTo(8 / 12, 2);
  });
});

describe("projectPool — firms", () => {
  const lawyers = [firm("f"), lawyer("a", "trial", "f"), lawyer("b", "trial", "f")];
  const appearances = [app("a", "c1"), app("b", "c1"), app("f", "c1")];

  it("counts each event once for a firm, times the firm multiplier", () => {
    const res = run({ lawyers, cases: [kase("c1")], appearances, events: weekly(-7, 0, { type: "motion_granted", customPoints: null }) });
    const f = res.projections.get("f")!;
    expect(f.inputs.ownRate).toBe(8); // 16 × 0.5 once per event, not per lawyer
    expect(f.inputs.eventsLookback).toBe(8);
    expect(f.inputs.activeCases).toBe(1);
    expect(res.projections.get("a")!.inputs.ownRate).toBe(16);
  });

  it("tracks the firm's lawyers' cases and uses the multiplier in the prior", () => {
    const res = run({
      lawyers,
      cases: [kase("c1"), kase("c2")],
      appearances: [app("a", "c1"), app("b", "c2", "defendant")],
      events: [],
    });
    const d = defaultCaseRates(halfPpf).civil;
    const f = res.projections.get("f")!;
    expect(f.inputs.activeCases).toBe(2);
    expect(f.projectedWeek).toBeCloseTo(0.5 * 2 * (d.other + d.filing), 2);
  });

  it("firms with a 0 multiplier project 0", () => {
    const res = run(
      { lawyers, cases: [kase("c1")], appearances, events: weekly(-7, 0, { customPoints: 5 }) },
      { ...halfPpf, firmMultiplier: 0 },
    );
    expect(res.projections.get("f")!.projectedWeek).toBe(0);
    expect(res.projections.get("a")!.projectedWeek).toBeGreaterThan(0);
  });
});

describe("projectPool — filing cap", () => {
  it("own history respects the weekly filing cap", () => {
    const events: ScoringEventInput[] = [];
    for (let w = -7; w <= 0; w++) for (let i = 0; i < 10; i++) events.push(ev({ week: w, type: "filing", customPoints: null }));
    const res = run({ lawyers: [lawyer("a")], cases: [kase("c1")], appearances: [app("a", "c1")], events });
    const p = res.projections.get("a")!;
    expect(p.inputs.ownRate).toBe(halfPpf.filingWeeklyCap); // 10 × 0.5 = 5 raw, capped at 3
    expect(p.projectedWeek).toBeLessThanOrEqual(halfPpf.filingWeeklyCap + 1e-9);
  });

  it("the prior caps filing points too", () => {
    const cases = Array.from({ length: 20 }, (_, i) => kase(`c${i}`));
    const res = run({ lawyers: [lawyer("busy")], cases, appearances: cases.map((c) => app("busy", c.id)), events: [] });
    const d = defaultCaseRates(halfPpf).civil;
    expect(20 * d.filing).toBeGreaterThan(halfPpf.filingWeeklyCap);
    expect(res.projections.get("busy")!.inputs.priorRate).toBeCloseTo(20 * d.other + halfPpf.filingWeeklyCap, 2);
  });
});

describe("projectPool — ranges and determinism", () => {
  it("keeps low ≤ projected ≤ high, also for negative projections", () => {
    const res = run({
      lawyers: [lawyer("a")],
      cases: [kase("c1")],
      appearances: [app("a", "c1")],
      events: weekly(-7, 0, { type: "sanctioned", customPoints: null, caseId: null, side: null, lawyerId: "a" }),
    });
    const p = res.projections.get("a")!;
    expect(p.projectedWeek).toBeLessThan(0);
    expect(p.low).toBeLessThanOrEqual(p.projectedWeek);
    expect(p.high).toBeGreaterThanOrEqual(p.projectedWeek);
  });

  it("narrows the range with more observed weeks", () => {
    const base = { lawyers: [lawyer("a")], cases: [kase("c1")], appearances: [app("a", "c1")] };
    const short = run({ ...base, events: weekly(-1, 0, { customPoints: 5 }) }).projections.get("a")!;
    const long = run({ ...base, events: weekly(-7, 0, { customPoints: 5 }) }).projections.get("a")!;
    const width = (p: typeof short) => (p.high - p.low) / p.projectedWeek;
    expect(width(long)).toBeLessThan(width(short));
  });

  it("is deterministic regardless of input order", () => {
    const lawyers = [firm("f"), lawyer("a", "trial", "f"), lawyer("b", "defense"), lawyer("c", "appellate")];
    const cases = [kase("c1"), kase("c2", { caseType: "appeal" }), kase("c3", { status: "closed" })];
    const appearances = [app("a", "c1"), app("b", "c1", "defendant"), app("c", "c2"), app("b", "c3")];
    const events = [
      ...weekly(-6, 0, { caseId: "c1", type: "filing", customPoints: null }),
      ...weekly(-4, -1, { caseId: "c1", side: "defendant", customPoints: 3 }),
      ...weekly(-7, -3, { caseId: "c2", type: "appeal_won", customPoints: null }),
      ...weekly(-7, 0, { caseId: "c3", side: "plaintiff", customPoints: 9 }),
    ];
    const a = run({ lawyers, cases, appearances, events });
    const b = run({
      lawyers: [...lawyers].reverse(),
      cases: [...cases].reverse(),
      appearances: [...appearances].reverse(),
      events: [...events].reverse(),
    });
    for (const l of lawyers) expect(b.projections.get(l.id)).toEqual(a.projections.get(l.id));
  });
});

describe("buildProjectionModel", () => {
  const perSide = (plaintiff: number, defendant: number) => ({ plaintiff, defendant });
  const rates = { filingsPerWeek: perSide(1, 0.5), rulingsPerWeek: perSide(0.2, 0.1), grantRate: perSide(0.4, 0.6) };
  const quiet = { filingsPerWeek: perSide(0, 0), rulingsPerWeek: perSide(0, 0), grantRate: perSide(0.5, 0.5) };
  const outlook = (milestones: Milestone[], activity = quiet): CaseOutlook => ({
    asOf: inWeek(-3),
    stage: "",
    activity: { ...activity, basis: "Docket pace from the last year." },
    milestones,
    sources: [],
  });
  /** Window from Monday of week `from` through Sunday of week `to`. */
  const milestone = (from: number, to: number, p: Partial<Milestone> = {}): Milestone => ({
    label: "Decision",
    windowStart: inWeek(from, 0),
    windowEnd: inWeek(to, 6),
    probability: 0.8,
    terminal: true,
    outcomes: [
      { probability: 0.7, label: "Reversed", events: [{ type: "appeal_won", side: "plaintiff", lawyerId: null }] },
      { probability: 0.3, label: "Affirmed", events: [{ type: "appeal_won", side: "defendant", lawyerId: null }] },
    ],
    sourceUrl: null,
    ...p,
  });
  const v = halfPpf.values;
  const mult = halfPpf.firmMultiplier;
  const bySide = (us: { caseId: string; side: string }[]) => [...us].sort((a, b) => `${a.caseId}|${a.side}`.localeCompare(`${b.caseId}|${b.side}`));

  const argument = milestone(2, 2, {
    label: "Argument",
    windowStart: inWeek(2, 2),
    windowEnd: inWeek(2, 2),
    probability: 0.9,
    terminal: false,
    outcomes: [{ probability: 1, label: "Argued", events: [{ type: "scotus_argument", side: null, lawyerId: "c" }] }],
  });
  const trial = milestone(3, 3, {
    label: "Trial",
    probability: 0.5,
    terminal: false,
    outcomes: [
      {
        probability: 0.6,
        label: "Conviction",
        events: [
          { type: "verdict_win", side: "plaintiff", lawyerId: null },
          { type: "verdict_loss", side: "defendant", lawyerId: null },
        ],
      },
      { probability: 0.3, label: "Acquittal", events: [{ type: "verdict_win", side: "defendant", lawyerId: null }], endsCase: true },
      { probability: 0.1, label: "Mistrial", events: [] },
    ],
    activityAfter: quiet,
  });
  const lawyers = [firm("f"), lawyer("a", "trial", "f"), lawyer("b", "defense"), lawyer("c", "appellate", "f")];
  const cases = [
    kase("c1", { caseType: "appeal", outlook: outlook([milestone(2, 3), argument]) }),
    kase("c2"),
    kase("c3", { status: "closed", outlook: outlook([milestone(2, 3)]) }),
    kase("c4", { caseType: "criminal", outlook: outlook([trial], rates) }),
    kase("c5", { outlook: outlook([milestone(-1, 2)]) }),
  ];
  const appearances = [
    app("a", "c1"),
    app("f", "c1"),
    app("b", "c1", "defendant"),
    app("a", "c2"),
    app("b", "c2", "defendant"),
    app("b", "c2"), // b on both sides of c2: an individual keeps the side of the first appearance
    app("c", "c2", "defendant"),
    app("b", "c3"),
    app("a", "c4"),
    app("b", "c5", "defendant"),
  ];
  // An approved decision on c5 after its research date: the case has ended.
  const events = [ev({ week: 0, caseId: "c5", type: "appeal_won", customPoints: null, side: "defendant" })];
  const input = (p: Partial<ProjectionInput> = {}): ProjectionInput => ({
    lawyers,
    cases,
    appearances,
    events,
    scoring: halfPpf,
    seasonStart: SEASON_START,
    historyThroughWeek: 0,
    remainingWeeks: 5,
    targetWeek: 1,
    ...p,
  });

  it("units, k and milestone credits follow the documented crediting", () => {
    const { model } = buildProjectionModel(input());
    const a = model.players.get("a")!;
    const b = model.players.get("b")!;
    const c = model.players.get("c")!;
    const f = model.players.get("f")!;
    expect([a.kind, a.k, f.kind, f.k]).toEqual(["lawyer", 1, "firm", mult]);
    expect(bySide(a.units)).toEqual([
      { caseId: "c1", side: "plaintiff" },
      { caseId: "c2", side: "plaintiff" },
      { caseId: "c4", side: "plaintiff" },
    ]);
    // Closed cases are left out; one unit per case for an individual.
    expect(bySide(b.units)).toEqual([
      { caseId: "c1", side: "defendant" },
      { caseId: "c2", side: "defendant" },
      { caseId: "c5", side: "defendant" },
    ]);
    // A firm: each distinct case side of the firm and its lawyers (a, c), so each event counts once.
    expect(bySide(f.units)).toEqual([
      { caseId: "c1", side: "plaintiff" },
      { caseId: "c2", side: "defendant" },
      { caseId: "c2", side: "plaintiff" },
      { caseId: "c4", side: "plaintiff" },
    ]);
    // Credits: points per outcome if the milestone happens; lawyer-specific events reach the lawyer and their firm.
    const credits = (pl: typeof a) => [...pl.credits].sort((x, y) => `${x.caseId}${x.index}`.localeCompare(`${y.caseId}${y.index}`));
    expect(credits(a)).toEqual([
      { caseId: "c1", index: 0, outcomePoints: [v.appeal_won, 0] },
      { caseId: "c4", index: 0, outcomePoints: [v.verdict_win, 0, 0] },
    ]);
    expect(credits(b)).toEqual([{ caseId: "c1", index: 0, outcomePoints: [0, v.appeal_won] }]); // c5 has ended
    expect(credits(c)).toEqual([{ caseId: "c1", index: 1, outcomePoints: [v.scotus_argument] }]);
    expect(credits(f)).toEqual([
      { caseId: "c1", index: 0, outcomePoints: [v.appeal_won * mult, 0] },
      { caseId: "c1", index: 1, outcomePoints: [v.scotus_argument * mult] },
      { caseId: "c4", index: 0, outcomePoints: [v.verdict_win * mult, 0, 0] },
    ]);
  });

  it("each week's scheduled part is the milestones' expected points", () => {
    const { model } = buildProjectionModel(input());
    const a = model.players.get("a")!;
    // Decision: 0.8 over weeks 2–3 (0.4 each), 70% for a's side. Trial in week 3 with chance 0.5.
    expect(a.weekly.get(1)!.sched).toBe(0);
    expect(a.weekly.get(2)!.sched).toBeCloseTo(0.4 * 0.7 * v.appeal_won, 9);
    expect(a.weekly.get(3)!.sched).toBeCloseTo(0.4 * 0.7 * v.appeal_won + 0.5 * 0.6 * v.verdict_win, 9);
    for (const wk of a.weekly.values()) expect(wk.points).toBe(wk.base + wk.sched);
  });

  it("describes each researched case: milestones, enders, survival and phase", () => {
    const { model } = buildProjectionModel(input());
    expect(model).toMatchObject({ target: 1, from: 1, lastWeek: 5 });
    expect(model.cases.get("c2")).toEqual({ caseId: "c2", caseType: "civil", active: true, outlook: null });
    expect(model.cases.get("c3")).toEqual({ caseId: "c3", caseType: "civil", active: false, outlook: null });

    const c1 = model.cases.get("c1")!.outlook!;
    expect(c1).toMatchObject({ ended: false, activity: quiet, afterActivity: null, phaseIndex: null, phaseResolved: false, enders: [0] });
    expect(c1.milestones.map((m) => m.index)).toEqual([0, 1]);
    const [decision, arg] = c1.milestones;
    expect(decision).toMatchObject({ caseId: "c1", before: 0, happenedUnseen: 0, terminal: true });
    expect(decision.weeks.map(([w]) => w)).toEqual([2, 3]);
    expect(decision.weeks[0][1]).toBeCloseTo(0.4, 12);
    expect(decision.targetDays).toEqual([0, 0, 0, 0, 0, 0, 0]); // nothing in week 1
    expect(decision.outcomes).toEqual([
      { probability: 0.7, endsCase: false, observable: true },
      { probability: 0.3, endsCase: false, observable: true },
    ]);
    expect(arg.weeks).toEqual([[2, 0.9]]);
    expect(c1.survival.map(([w]) => w)).toEqual([1, 2, 3, 4, 5]);
    expect(c1.survival.map(([, p]) => p)).toEqual([1, 1, 1 - 0.4, 1 - 0.8, 1 - 0.8].map((x) => expect.closeTo(x, 12)));

    // The trial: non-terminal, an acquittal ends the case, the phase switches the docket pace.
    const c4 = model.cases.get("c4")!.outlook!;
    expect(c4).toMatchObject({ ended: false, activity: rates, afterActivity: quiet, phaseIndex: 0, phaseResolved: false, enders: [0] });
    expect(c4.milestones[0].outcomes.map((o) => [o.endsCase, o.observable])).toEqual([
      [false, true],
      [true, true],
      [false, false], // a mistrial leaves no event
    ]);
    expect(c4.after.map(([, p]) => p)).toEqual([0, 0, 0, 0.5, 0.5].map((x) => expect.closeTo(x, 12)));
    expect(c4.survival.map(([, p]) => p)).toEqual([1, 1, 1, 1 - 0.5 * 0.3, 1 - 0.5 * 0.3].map((x) => expect.closeTo(x, 12)));
    expect("basis" in c4.activity).toBe(false);

    // An approved decision ended c5: nothing is projected about it.
    expect(model.cases.get("c5")!.outlook).toMatchObject({ ended: true, milestones: [], enders: [] });
    expect(model.cases.get("c5")!.outlook!.survival.every(([, p]) => p === 0)).toBe(true);
  });

  it("splits the mass before the target (preseason), the target week by day, and what happened unseen", () => {
    // Current week −1: history through week −2, target week 1, so weeks −1 and 0 come before the target.
    const single = milestone(1, 1, { windowStart: inWeek(1, 2), windowEnd: inWeek(1, 2), probability: 0.9 }); // Wednesday of week 1
    const sentencing = milestone(-2, 1, { probability: 0.8, outcomes: [{ probability: 1, label: "Sentenced", events: [] }] }); // no event
    const observable = milestone(-2, 1, { probability: 0.8 });
    const pre = buildProjectionModel(
      input({
        cases: [kase("c1", { outlook: outlook([milestone(0, 1, { probability: 1 }), single, sentencing, observable]) })],
        appearances: [app("a", "c1")],
        events: [],
        historyThroughWeek: -2,
        targetWeek: 1,
        remainingWeeks: 4,
      }),
    ).model;
    expect([pre.from, pre.target]).toEqual([-1, 1]);
    const [twoWeeks, oneDay, unseen, seen] = pre.cases.get("c1")!.outlook!.milestones;
    // Half of a two-week window falls in week 0 (before the target), half in week 1, one 14th per day.
    expect(twoWeeks.before).toBeCloseTo(0.5, 12);
    expect(twoWeeks.weeks).toEqual([[1, expect.closeTo(0.5, 12)]]);
    expect(twoWeeks.targetDays).toEqual(Array.from({ length: 7 }, () => expect.closeTo(1 / 14, 12)));
    expect(oneDay.targetDays).toEqual([0, 0, 0.9, 0, 0, 0, 0]);
    expect(oneDay.before).toBe(0);
    // A window that started before `from`: an event-less milestone may already have happened unseen…
    expect(unseen.happenedUnseen).toBeCloseTo(0.2, 12);
    expect(unseen.before).toBeCloseTo(0.4, 12);
    expect(unseen.happenedUnseen + unseen.before + unseen.weeks.reduce((n, [, p]) => n + p, 0)).toBeCloseTo(0.8, 12);
    // …while an observable one that left no event is renormalized: (0.8 − 0.2) / (1 − 0.2).
    expect(seen.happenedUnseen).toBe(0);
    expect(seen.before + seen.weeks.reduce((n, [, p]) => n + p, 0)).toBeCloseTo(0.6 / 0.8, 12);
    expect(seen.targetDays.reduce((n, p) => n + p, 0)).toBeCloseTo(seen.weeks[0][1], 12);
    // Survival at the target already counts the terminal mass of weeks −1..0.
    const survival1 = pre.cases.get("c1")!.outlook!.survival[0];
    expect(survival1[0]).toBe(1);
    expect(survival1[1]).toBeCloseTo((1 - 0.5) * (1 - (0.2 + 0.4)) * (1 - 0.5), 12);
  });

  it("typical rates are the pool's per-type rates for individuals (the default with no history)", () => {
    const { model } = buildProjectionModel(input({ events: [] }));
    const d = defaultCaseRates(halfPpf);
    for (const t of ["civil", "criminal", "appeal", "supreme_court", "other"] as const) {
      expect(model.typical[t].other).toBeCloseTo(d[t].other, 12);
      expect(model.typical[t].filing).toBeCloseTo(d[t].filing, 12);
      expect(model.typical[t].events).toBeCloseTo(d[t].events, 12);
    }
  });

  it("its result is projectPool's", () => {
    expect(buildProjectionModel(input()).result).toEqual(projectPool(input()));
  });
});

describe("projectionWeeks", () => {
  const clock = { seasonStart: SEASON_START, lockTime: "06:00", timeZone: "America/New_York" };

  it("before the season projects week 1 with preseason history", () => {
    const w = projectionWeeks(new Date("2026-10-21T15:00:00Z"), clock, 20); // Wed of week -1
    expect(w).toEqual({ targetWeek: 1, historyThroughWeek: -2, remainingWeeks: 20, phase: "preseason" });
  });

  it("mid-season projects the next editable week from complete weeks", () => {
    const w = projectionWeeks(new Date("2026-11-18T15:00:00Z"), clock, 20); // Wed of week 3 (locked)
    expect(w).toEqual({ targetWeek: 4, historyThroughWeek: 2, remainingWeeks: 17, phase: "in_season" });
  });

  it("after the last week (or a complete league) the season is complete", () => {
    expect(projectionWeeks(new Date("2027-06-01T15:00:00Z"), clock, 20).phase).toBe("complete");
    const w = projectionWeeks(new Date("2026-11-18T15:00:00Z"), clock, 20, true);
    expect(w.phase).toBe("complete");
    expect(w.remainingWeeks).toBe(0);
  });
});
