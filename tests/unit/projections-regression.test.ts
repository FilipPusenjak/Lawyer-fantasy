/**
 * Regression guard: projectPool's output on a non-trivial pool must not change
 * (draft ranks are built from it). The digests below were recorded from the
 * implementation before buildProjectionModel was introduced; any intended
 * change to the projection numbers has to update them on purpose.
 *
 * Also checks buildProjectionModel against projectPool on the same pool, and
 * that canonicalProjectionInput makes the output independent of input order.
 */
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { round2 } from "@/lib/scoring";
import {
  buildProjectionModel,
  canonicalProjectionInput,
  projectPool,
  rankProjections,
  type ProjectionInput,
  type ProjectionResult,
} from "@/lib/projections";
import { presetScoring, type ScoringSettings } from "@/lib/settings";
import { POOL_SEASON_START, syntheticPool } from "./fixtures/projection-pool";

type Scenario = {
  name: string;
  throughWeek: number;
  scoring: ScoringSettings;
  historyThroughWeek: number;
  remainingWeeks: number;
  targetWeek: number;
  options?: ProjectionInput["options"];
};

const SCENARIOS: Scenario[] = [
  // Preseason: the in-progress week 0 isn't history yet; the target is week 1.
  { name: "preseason", throughWeek: 0, scoring: presetScoring("half_ppf"), historyThroughWeek: -1, remainingWeeks: 14, targetWeek: 1 },
  // In season after Monday's lock: the target is the week after the in-progress week 4.
  {
    name: "after lock",
    throughWeek: 4,
    scoring: { ...presetScoring("full_ppf"), firmMultiplier: 1.5, filingWeeklyCap: 20 },
    historyThroughWeek: 3,
    remainingWeeks: 10,
    targetWeek: 5,
  },
  // In season, targeting the in-progress week itself, with other options.
  {
    name: "current week",
    throughWeek: 4,
    scoring: presetScoring("steady"),
    historyThroughWeek: 3,
    remainingWeeks: 11,
    targetWeek: 4,
    options: { lookbackWeeks: 6, halfLifeWeeks: 2 },
  },
  // Outcomes only (filings worth 0) and the season's last week.
  { name: "last week", throughWeek: 4, scoring: presetScoring("outcomes"), historyThroughWeek: 3, remainingWeeks: 1, targetWeek: 4 },
];

function scenarioInput(s: Scenario): ProjectionInput {
  return {
    ...syntheticPool(s.throughWeek),
    scoring: s.scoring,
    seasonStart: POOL_SEASON_START,
    historyThroughWeek: s.historyThroughWeek,
    remainingWeeks: s.remainingWeeks,
    targetWeek: s.targetWeek,
    options: s.options,
  };
}

/** Every field of the result, in lawyer id order. */
function canonicalJson(r: ProjectionResult): string {
  const rows = [...r.projections.values()].sort((a, b) => (a.lawyerId < b.lawyerId ? -1 : 1));
  return JSON.stringify({
    historyThroughWeek: r.historyThroughWeek,
    lookbackWeeks: r.lookbackWeeks,
    remainingWeeks: r.remainingWeeks,
    poolHasHistory: r.poolHasHistory,
    rows,
  });
}

const sha = (s: string) => createHash("sha256").update(s).digest("hex");

/** Recorded before the refactor (see the module comment). */
const GOLDEN: Record<string, { digest: string; restSum: number; weekSum: number; top5: string[] }> = {
  preseason: {
    digest: "46a1985d606bbf99531a4a16f5f088fc7c8bd0576bed38fb2f720e747c87d752",
    restSum: 8527.68,
    weekSum: 565.37,
    top5: ["l041", "l027", "l010", "f005", "f002"],
  },
  "after lock": {
    digest: "16910779440972bdd19780980dc1a1b4fe0dd82d931ff716311f554dbe3ace49",
    restSum: 9955.78,
    weekSum: 1189.15,
    top5: ["f008", "f006", "f002", "f005", "f007"],
  },
  "current week": {
    digest: "a6b252b12d88e657363b90474d7863938b54f3cd74355812486710795fde6dd5",
    restSum: 9219.19,
    weekSum: 1061.71,
    top5: ["l067", "f006", "f008", "l062", "f002"],
  },
  "last week": {
    digest: "bfe051ebd6b5a5fbafebc7caa779fe32cf8a9b49a8f041e26666696fdfeddcee",
    restSum: 226.95,
    weekSum: 226.95,
    top5: ["l004", "l047", "l044", "f006", "f007"],
  },
};

describe("projectPool output is unchanged on a non-trivial pool", () => {
  for (const s of SCENARIOS) {
    it(s.name, () => {
      const input = scenarioInput(s);
      const r = projectPool(input);
      const rows = [...r.projections.values()];
      const summary = {
        digest: sha(canonicalJson(r)),
        restSum: Math.round(rows.reduce((n, p) => n + p.restOfSeason, 0) * 100) / 100,
        weekSum: Math.round(rows.reduce((n, p) => n + p.projectedWeek, 0) * 100) / 100,
        top5: rankProjections(r.projections, input.lawyers)
          .slice(0, 5)
          .map((p) => p.lawyerId),
      };
      // Sanity: the fixture exercises the interesting paths.
      expect(rows.length).toBe(78);
      expect(rows.some((p) => p.inputs.researchedCases > 0 && p.inputs.scheduledEvents > 0)).toBe(true);
      expect(rows.some((p) => p.inputs.activeCases === 0)).toBe(true);
      expect(summary).toEqual(GOLDEN[s.name]);
    });
  }
});

/** Deterministic Fisher–Yates shuffle (a copy). */
function shuffled<T>(xs: readonly T[], seed: number): T[] {
  const out = [...xs];
  let a = seed;
  const rnd = () => {
    a = (Math.imul(a, 1103515245) + 12345) >>> 0;
    return a / 4294967296;
  };
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

describe("buildProjectionModel on a non-trivial pool", () => {
  for (const s of SCENARIOS) {
    describe(s.name, () => {
      const input = scenarioInput(s);
      const { result, model } = buildProjectionModel(input);

      it("its result is exactly projectPool's", () => {
        expect(result).toEqual(projectPool(input));
      });

      it("weekly expectations add up to the projected week and the rest of the season", () => {
        expect(model.target).toBe(s.targetWeek);
        expect(model.lastWeek).toBe(s.targetWeek + s.remainingWeeks - 1);
        expect(model.from).toBe(Math.min(s.historyThroughWeek + 1, s.targetWeek));
        expect(model.players.size).toBe(input.lawyers.length);
        for (const [id, p] of result.projections) {
          const pl = model.players.get(id)!;
          expect([...pl.weekly.keys()]).toEqual(Array.from({ length: s.remainingWeeks }, (_, i) => s.targetWeek + i));
          expect(round2(pl.weekly.get(s.targetWeek)!.points)).toBe(p.projectedWeek);
          let rest = 0;
          for (const wk of pl.weekly.values()) {
            rest += round2(wk.points);
            expect(wk.points).toBeCloseTo(wk.base + wk.sched, 9);
          }
          expect(round2(rest)).toBe(p.restOfSeason);
        }
      });

      it("milestone masses are consistent", () => {
        let checked = 0;
        for (const c of model.cases.values()) {
          if (!c.outlook) continue;
          for (const m of c.outlook.milestones) {
            const atTarget = m.weeks.find(([w]) => w === model.target)?.[1] ?? 0;
            expect(m.targetDays).toHaveLength(7);
            expect(m.targetDays.reduce((a, b) => a + b, 0)).toBeCloseTo(atTarget, 12);
            expect(m.weeks.every(([w], i) => w >= model.target && w <= model.lastWeek && (i === 0 || w > m.weeks[i - 1][0]))).toBe(true);
            if (model.from === model.target) expect(m.before).toBe(0);
            // Total chance it happened unseen, happens before the target, or happens in a projected week: ≤ 1.
            const total = m.happenedUnseen + m.before + m.weeks.reduce((a, [, p]) => a + p, 0);
            expect(total).toBeLessThanOrEqual(1 + 1e-9);
            checked++;
          }
          expect(c.outlook.survival.map(([w]) => w)).toEqual(Array.from({ length: model.lastWeek - model.target + 1 }, (_, i) => model.target + i));
          for (const i of c.outlook.enders) expect(c.outlook.milestones.some((m) => m.index === i)).toBe(true);
        }
        expect(checked).toBeGreaterThan(10);
      });
    });
  }

  it("weekly expectations match projectPool targeting each later week (same `from`)", () => {
    // Model targets the in-progress week (history through the week before), as the win chances do.
    const s = SCENARIOS.find((x) => x.name === "current week")!;
    const input = scenarioInput(s);
    const { model } = buildProjectionModel(input);
    for (let w = s.targetWeek; w <= model.lastWeek; w++) {
      const later = projectPool({ ...input, targetWeek: w, remainingWeeks: model.lastWeek - w + 1 });
      for (const [id, p] of later.projections) expect(round2(model.players.get(id)!.weekly.get(w)!.points)).toBe(p.projectedWeek);
    }
  });
});

describe("canonicalProjectionInput", () => {
  const input = scenarioInput(SCENARIOS[1]);

  it("sorts every list and changes nothing else", () => {
    const before = JSON.stringify(input);
    const c = canonicalProjectionInput(input);
    expect(JSON.stringify(input)).toBe(before); // input untouched
    const ids = (xs: { id: string }[]) => xs.map((x) => x.id);
    expect(ids(c.lawyers)).toEqual([...ids(input.lawyers)].sort());
    expect(ids(c.cases)).toEqual([...ids(input.cases)].sort());
    expect(ids(c.events)).toEqual([...ids(input.events)].sort());
    const appKey = (a: { caseId: string; lawyerId: string; side: string }) => `${a.caseId}|${a.lawyerId}|${a.side}`;
    expect(c.appearances.map(appKey)).toEqual([...input.appearances.map(appKey)].sort());
    expect({ ...c, lawyers: [], cases: [], appearances: [], events: [] }).toEqual({ ...input, lawyers: [], cases: [], appearances: [], events: [] });
    expect(canonicalProjectionInput(c)).toEqual(c);
  });

  it("makes the projection and the model independent of input order", () => {
    const base = buildProjectionModel(canonicalProjectionInput(input));
    for (const seed of [1, 2, 3]) {
      const raw: ProjectionInput = {
        ...input,
        lawyers: shuffled(input.lawyers, seed),
        cases: shuffled(input.cases, seed + 10),
        appearances: shuffled(input.appearances, seed + 20),
        events: shuffled(input.events, seed + 30),
      };
      const again = buildProjectionModel(canonicalProjectionInput(raw));
      expect(again.result).toEqual(base.result);
      expect(again.model).toEqual(base.model);
    }
  });

  it("only moves individuals who appear on both sides of a case (now always on one fixed side)", () => {
    const sides = new Map<string, Set<string>>();
    for (const a of input.appearances) {
      const key = `${a.lawyerId}|${a.caseId}`;
      sides.set(key, (sides.get(key) ?? new Set()).add(a.side));
    }
    const both = [...sides].filter(([key, set]) => set.size === 2 && key.startsWith("l")).map(([key]) => key.split("|"));
    expect(both.length).toBeGreaterThan(0);
    const raw = projectPool(input);
    const canon = projectPool(canonicalProjectionInput(input));
    const moved = [...raw.projections.keys()].filter((id) => JSON.stringify(raw.projections.get(id)) !== JSON.stringify(canon.projections.get(id)));
    expect(moved.length).toBeGreaterThan(0);
    for (const id of moved) expect(both.some(([lawyerId]) => lawyerId === id)).toBe(true);
    const { model } = buildProjectionModel(canonicalProjectionInput(input));
    for (const [lawyerId, caseId] of both) {
      const unit = model.players.get(lawyerId)!.units.find((u) => u.caseId === caseId);
      if (unit) expect(unit.side).toBe("defendant"); // the first appearance in canonical order
    }
  });
});
