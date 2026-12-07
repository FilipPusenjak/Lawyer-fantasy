/**
 * A synthetic but non-trivial pool for projection (and win-chance) tests:
 * firms with members, co-counsel, a lawyer on both sides of one case, a firm
 * appearing on its own, closed cases, every case type, approved events over
 * many weeks (filings, rulings, custom points, one-off outcomes, lawyer-specific
 * events) and researched outlooks covering terminal and non-terminal
 * milestones, endsCase outcomes, activityAfter, unobservable outcomes, a
 * single-day lawyer-specific argument, windows that already passed, and
 * approved events that resolve milestones.
 *
 * Self-contained and seeded (it doesn't use data/ or the demo seed), so the
 * output only changes when this file changes.
 */
import type { CaseOutlook, Milestone } from "@/lib/outlook";
import type { ProjectionCase, ProjectionInput, ProjectionLawyer } from "@/lib/projections";
import type { AppearanceInput, ScoringEventInput } from "@/lib/scoring";
import { CASE_TYPES, type CaseType, type Position, type Side } from "@/lib/settings";
import { addDays } from "@/lib/time";

export const POOL_SEASON_START = "2026-11-30"; // a Monday, week 1

/** A date in week `w` (`day` 0 = Monday). */
export const poolDate = (w: number, day = 1) => addDays(POOL_SEASON_START, (w - 1) * 7 + day);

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

export type SyntheticPool = Pick<ProjectionInput, "lawyers" | "cases" | "appearances" | "events">;

/**
 * The pool, with approved events dated up to `throughWeek` (inclusive). Arrays
 * come in generation order, which is deliberately not sorted by id.
 */
export function syntheticPool(throughWeek: number, seed = 20261130): SyntheticPool {
  const rnd = mulberry32(seed);
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)];
  const chance = (p: number) => rnd() < p;

  // --- Lawyers: 8 firms, 70 individuals (about 60% in a firm) ----------------
  const firms: ProjectionLawyer[] = [];
  for (let i = 1; i <= 8; i++) firms.push({ id: `f${pad(i)}`, name: `Firm ${i}`, kind: "firm", position: "firm", firmId: null });
  const individuals: ProjectionLawyer[] = [];
  const positions: Exclude<Position, "firm">[] = ["trial", "appellate", "prosecutor", "defense"];
  for (let i = 1; i <= 70; i++) {
    individuals.push({
      id: `l${pad(i)}`,
      name: `Lawyer ${pad(i)}`,
      kind: "lawyer",
      position: pick(positions),
      firmId: chance(0.6) ? pick(firms).id : null,
    });
  }
  // Generation order: individuals and firms interleaved, newest first, so input order ≠ id order.
  const lawyers: ProjectionLawyer[] = [];
  for (let i = individuals.length - 1; i >= 0; i--) {
    lawyers.push(individuals[i]);
    if (i % 9 === 0 && firms.length) lawyers.push(firms.pop()!);
  }
  lawyers.push(...firms.reverse());

  // --- Cases and appearances --------------------------------------------------
  const cases: ProjectionCase[] = [];
  const appearances: AppearanceInput[] = [];
  const sidesOf = new Map<string, Map<Side, string[]>>();
  for (let i = 1; i <= 60; i++) {
    const id = `c${pad(i)}`;
    const caseType: CaseType = pick(CASE_TYPES);
    const status = chance(0.12) ? "closed" : "active";
    const filedOn = chance(0.3) ? null : poolDate(-40 + Math.floor(rnd() * 44));
    cases.push({ id, caseType, status, filedOn });
    const bySide = new Map<Side, string[]>();
    for (const side of ["plaintiff", "defendant"] as const) {
      const n = 1 + Math.floor(rnd() * 3);
      const ids = new Set<string>();
      for (let k = 0; k < n; k++) ids.add(pick(individuals).id);
      if (chance(0.15)) ids.add(`f${pad(1 + Math.floor(rnd() * 8))}`); // the firm itself on the case
      bySide.set(side, [...ids]);
      for (const lawyerId of ids) appearances.push({ caseId: id, lawyerId, side });
    }
    sidesOf.set(id, bySide);
  }
  // One lawyer appears on both sides of a case (the projection keeps one side for an individual).
  const both = sidesOf.get("c007")!.get("plaintiff")![0];
  appearances.push({ caseId: "c007", lawyerId: both, side: "defendant" });
  sidesOf.get("c007")!.get("defendant")!.push(both);
  // Shuffle appearances deterministically (DB order is arbitrary).
  for (let i = appearances.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [appearances[i], appearances[j]] = [appearances[j], appearances[i]];
  }

  // --- Outlooks on about 40% of active cases ----------------------------------
  const quietAfter = {
    filingsPerWeek: { plaintiff: 0.4, defendant: 0.6 },
    rulingsPerWeek: { plaintiff: 0.1, defendant: 0.2 },
    grantRate: { plaintiff: 0.3, defendant: 0.6 },
  };
  const sideEvent = (type: Milestone["outcomes"][number]["events"][number]["type"], side: Side) => ({ type, side, lawyerId: null });
  const templates: ((caseId: string) => Milestone[])[] = [
    // Appeal decision: terminal, spans several weeks.
    () => [
      {
        label: "Decision",
        windowStart: poolDate(2, 0),
        windowEnd: poolDate(9, 6),
        probability: 0.8,
        terminal: true,
        outcomes: [
          { probability: 0.6, label: "Reversed", events: [sideEvent("appeal_won", "plaintiff")] },
          { probability: 0.4, label: "Affirmed", events: [sideEvent("appeal_won", "defendant")] },
        ],
        sourceUrl: null,
      },
    ],
    // Trial: non-terminal with activityAfter, an acquittal that ends the case, a mistrial with no event.
    () => [
      {
        label: "Trial",
        windowStart: poolDate(3, 0),
        windowEnd: poolDate(6, 4),
        probability: 0.7,
        terminal: false,
        outcomes: [
          { probability: 0.55, label: "Conviction", events: [sideEvent("verdict_win", "plaintiff"), sideEvent("verdict_loss", "defendant")] },
          { probability: 0.35, label: "Acquittal", events: [sideEvent("verdict_win", "defendant"), sideEvent("verdict_loss", "plaintiff")], endsCase: true },
          { probability: 0.1, label: "Mistrial", events: [] },
        ],
        sourceUrl: null,
        activityAfter: quietAfter,
      },
      {
        label: "Sentencing",
        windowStart: poolDate(8, 0),
        windowEnd: poolDate(12, 6),
        probability: 0.6,
        terminal: true,
        outcomes: [{ probability: 1, label: "Sentenced", events: [] }],
        sourceUrl: null,
      },
    ],
    // Supreme Court: a single-day argument credited to one lawyer, then a terminal decision.
    (caseId) => {
      const arguer = sidesOf.get(caseId)!.get("plaintiff")!.find((id) => id.startsWith("l")) ?? null;
      return [
        {
          label: "Argument",
          windowStart: poolDate(2, 2),
          windowEnd: poolDate(2, 2),
          probability: 0.95,
          terminal: false,
          outcomes: [{ probability: 1, label: "Argued", events: arguer ? [{ type: "scotus_argument", side: null, lawyerId: arguer }] : [] }],
          sourceUrl: null,
        },
        {
          label: "Decision",
          windowStart: poolDate(6, 0),
          windowEnd: poolDate(20, 6),
          probability: 0.9,
          terminal: true,
          outcomes: [
            { probability: 0.5, label: "Reversed", events: [sideEvent("appeal_won", "plaintiff")] },
            { probability: 0.5, label: "Affirmed", events: [sideEvent("appeal_won", "defendant")] },
          ],
          sourceUrl: null,
        },
      ];
    },
    // A window that already passed (no event can show it) and a motion ruling inside a window.
    () => [
      {
        label: "Status conference",
        windowStart: poolDate(-3, 0),
        windowEnd: poolDate(1, 6),
        probability: 0.9,
        terminal: false,
        outcomes: [{ probability: 1, label: "Held", events: [] }],
        sourceUrl: null,
      },
      {
        label: "Ruling on the motion to dismiss",
        windowStart: poolDate(-1, 0),
        windowEnd: poolDate(5, 6),
        probability: 0.75,
        terminal: false,
        outcomes: [
          { probability: 0.4, label: "Granted", events: [sideEvent("motion_granted", "defendant")] },
          { probability: 0.6, label: "Denied", events: [sideEvent("motion_denied", "defendant")] },
        ],
        sourceUrl: null,
      },
    ],
    // Settlement talks: terminal, either side may end it.
    () => [
      {
        label: "Settlement",
        windowStart: poolDate(0, 0),
        windowEnd: poolDate(14, 6),
        probability: 0.35,
        terminal: true,
        outcomes: [
          { probability: 0.7, label: "Settled", events: [sideEvent("settlement_favorable", "plaintiff")] },
          { probability: 0.3, label: "Dismissed", events: [sideEvent("dismissed_favorable", "defendant")] },
        ],
        sourceUrl: null,
      },
    ],
  ];
  let t = 0;
  for (const c of cases) {
    if (c.status !== "active" || !chance(0.45)) continue;
    const r = () => Math.round(rnd() * 100) / 100;
    const outlook: CaseOutlook = {
      asOf: poolDate(-2, 5),
      stage: "",
      activity: {
        filingsPerWeek: { plaintiff: 2 * r(), defendant: 2 * r() },
        rulingsPerWeek: { plaintiff: 0.3 * r(), defendant: 0.3 * r() },
        grantRate: { plaintiff: r(), defendant: r() },
        basis: "",
      },
      milestones: templates[t++ % templates.length](c.id),
      sources: [],
    };
    c.outlook = outlook;
  }

  // --- Approved events ----------------------------------------------------------
  const events: ScoringEventInput[] = [];
  let seq = 0;
  const add = (e: Omit<ScoringEventInput, "id">) => events.push({ id: `e${pad(++seq, 5)}`, ...e });
  /** A side event on a case (arguments are evaluated left to right, which keeps the random draws in order). */
  const onCase = (type: string, occurredOn: string, caseId: string, side: Side, customPoints: number | null = null) =>
    add({ type, customPoints, occurredOn, caseId, side, lawyerId: null });
  for (let w = -12; w <= throughWeek; w++) {
    for (const c of cases) {
      if (c.status === "closed" && w > -4) continue; // closed cases went quiet a while ago
      for (const side of ["plaintiff", "defendant"] as const) {
        const filings = Math.floor(rnd() * rnd() * 3.2);
        for (let k = 0; k < filings; k++) onCase("filing", poolDate(w, Math.floor(rnd() * 7)), c.id, side);
        if (chance(0.08)) onCase(chance(0.45) ? "motion_granted" : "motion_denied", poolDate(w, Math.floor(rnd() * 5)), c.id, side);
        if (chance(0.02)) {
          const points = Math.round(rnd() * 20 - 5);
          onCase("custom", poolDate(w, 3), c.id, side, points);
        }
      }
      if (chance(0.006)) {
        const type = pick(["dismissed_favorable", "settlement_favorable", "verdict_win"]);
        onCase(type, poolDate(w, 2), c.id, pick(["plaintiff", "defendant"] as const));
      }
    }
    // Lawyer-specific events (with and without a case).
    if (chance(0.3)) add({ type: "sanctioned", customPoints: null, occurredOn: poolDate(w, 4), caseId: null, side: null, lawyerId: pick(individuals).id });
  }
  // Events after the research date that resolve milestones (some inside, some outside a window).
  const researched = cases.filter((c) => c.outlook);
  for (const [i, c] of researched.entries()) {
    const m = c.outlook!.milestones[c.outlook!.milestones.length - 1];
    const w = 1 + (i % 5);
    if (w > throughWeek || i % 3 !== 0) continue;
    const ev = m.outcomes[0].events.find((e) => e.side !== null && e.type !== "verdict_loss");
    if (ev?.side) onCase(ev.type, poolDate(w, 2), c.id, ev.side);
  }
  // A Supreme Court argument that happened (approved, lawyer-specific).
  const scotus = researched.find((c) => c.outlook!.milestones[0].label === "Argument");
  const arguer = scotus?.outlook!.milestones[0].outcomes[0].events[0]?.lawyerId;
  if (scotus && arguer && throughWeek >= 2) {
    add({ type: "scotus_argument", customPoints: null, occurredOn: poolDate(2, 2), caseId: scotus.id, side: null, lawyerId: arguer });
  }

  // Shuffle events (DB order is arbitrary), keeping ids.
  for (let i = events.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [events[i], events[j]] = [events[j], events[i]];
  }
  // Cases in reverse id order.
  cases.reverse();

  return { lawyers, cases, appearances, events };
}
