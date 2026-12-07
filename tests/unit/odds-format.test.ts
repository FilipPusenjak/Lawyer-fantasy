import { describe, expect, it } from "vitest";
import type { LeagueOdds, MatchupOdds } from "@/lib/odds";
import {
  CHANCES_SCOPE_NOTE,
  fmtChance,
  matchupChanceView,
  oddsFootnote,
  seasonChanceRows,
  seasonOddsFootnote,
  splitPercents,
} from "@/lib/odds-format";

const odds = (a: number, tie: number, b: number, projA = 50, projB = 40): MatchupOdds => ({ a, tie, b, projA, projB });
const live = { phase: "live", isMedian: false, isPlayoff: false } as const;

describe("fmtChance", () => {
  it("shows whole percents, never 0% or 100%", () => {
    expect([0, 0.004, 0.006, 0.62, 0.996, 1].map(fmtChance)).toEqual(["<1%", "<1%", "1%", "62%", ">99%", ">99%"]);
  });
});

describe("splitPercents", () => {
  it("always adds up to 100 (largest remainder, ties to the earlier entry)", () => {
    const cases: [number[], number[]][] = [
      [[1 / 3, 1 / 3, 1 / 3], [34, 33, 33]],
      [[0.995, 0.004, 0.001], [100, 0, 0]],
      [[0.505, 0, 0.495], [51, 0, 49]],
      [[0.6, 0.1, 0.3], [60, 10, 30]],
      [[0.2, 0.2], [50, 50]],
    ];
    for (const [ps, expected] of cases) {
      const out = splitPercents(ps);
      expect(out, JSON.stringify(ps)).toEqual(expected);
      expect(out.reduce((s, x) => s + x, 0)).toBe(100);
    }
  });

  it("normalizes its inputs; all zeros stay zeros", () => {
    expect(splitPercents([2, 1, 1])).toEqual([50, 25, 25]);
    expect(splitPercents([0, 0, 0])).toEqual([0, 0, 0]);
  });

  it("adds up to 100 for many random splits", () => {
    let x = 12345;
    const rnd = () => ((x = (x * 1103515245 + 12345) % 2147483648) / 2147483648);
    for (let i = 0; i < 500; i++) {
      const raw = [rnd(), rnd() < 0.3 ? 0 : rnd() / 10, rnd()];
      const total = raw.reduce((s, p) => s + p, 0);
      const out = splitPercents(raw.map((p) => Math.round((p / total) * 1e4) / 1e4));
      expect(out.reduce((s, p) => s + p, 0)).toBe(100);
      out.forEach((p) => expect(Number.isInteger(p) && p >= 0).toBe(true));
    }
  });
});

describe("matchupChanceView", () => {
  it("takes every label from one split, so they add up to 100", () => {
    const v = matchupChanceView(odds(0.505, 0, 0.495), live, { a: "Ada", b: "Bo" })!;
    expect(v).toMatchObject({ a: "51%", b: "49%", tie: null, pctA: 51, pctTie: 0, pctB: 49 });
    expect(v.aria).toBe("Win chance: Ada 51%, Bo 49%");
    const lopsided = matchupChanceView(odds(0.996, 0.004, 0), live, { a: "Ada", b: "Bo" })!;
    expect(lopsided).toMatchObject({ a: ">99%", b: "<1%", tie: null, pctA: 100, pctTie: 0, pctB: 0 });
    expect(lopsided.aria).toBe("Win chance: Ada >99%, Bo <1%");
  });

  it("shows the tie when it rounds to at least 1% (not on playoff rows)", () => {
    const v = matchupChanceView(odds(0.6, 0.03, 0.37), { phase: "upcoming", isMedian: false, isPlayoff: false })!;
    expect(v).toMatchObject({ a: "60%", tie: "3%", b: "37%" });
    expect(v.pctA + v.pctTie + v.pctB).toBe(100);
    expect(v.aria).toBe("Win chance: Team A 60%, tie 3%, Team B 37%");
    expect(matchupChanceView(odds(0.6, 0.004, 0.396), live)!.tie).toBeNull();
    expect(matchupChanceView(odds(0.6, 0, 0.4), { ...live, isPlayoff: true })!.tie).toBeNull();
  });

  it("a median game has no B label", () => {
    const v = matchupChanceView(odds(0.7, 0.02, 0.28), { ...live, isMedian: true }, { a: "Ada", b: "" })!;
    expect(v.b).toBeNull();
    expect(v.a).toBe("70%");
    expect(v.aria).toBe("Chance to beat the league median: Ada 70%, tie 2%");
  });

  it("is null when nothing should show", () => {
    for (const phase of ["final", "awaiting", "bye"] as const) {
      expect(matchupChanceView(odds(0.5, 0, 0.5), { ...live, phase }), phase).toBeNull();
    }
    expect(matchupChanceView(undefined, live)).toBeNull();
    // Nothing to simulate: both projections 0 and a near-certain tie.
    expect(matchupChanceView(odds(0.004, 0.992, 0.004, 0, 0), live)).toBeNull();
    expect(matchupChanceView(odds(0.004, 0.992, 0.004, 0, 1), live)).not.toBeNull();
  });
});

describe("seasonChanceRows", () => {
  const league = (teams: LeagueOdds["teams"]): LeagueOdds => ({
    version: 1,
    sims: 2000,
    currentWeek: 3,
    poolHasHistory: true,
    openRows: true,
    playoffSpots: 4,
    matchups: {},
    teams,
  });

  it("formats in the given order, with — for missing values", () => {
    const rows = seasonChanceRows(league({ a: { playoffs: 0.995, title: 0.31 }, b: { playoffs: 0.004, title: null } }), ["b", "a", "c"]);
    expect(rows).toEqual([
      { teamId: "b", playoffs: "<1%", title: "—" },
      { teamId: "a", playoffs: ">99%", title: "31%" },
      { teamId: "c", playoffs: "—", title: "—" },
    ]);
  });

  it("drops the playoffs column when no team has a playoff chance", () => {
    const rows = seasonChanceRows(league({ a: { playoffs: null, title: 0.6 }, b: { playoffs: null, title: 0.4 } }), ["a", "b"]);
    expect(rows).toEqual([
      { teamId: "a", playoffs: null, title: "60%" },
      { teamId: "b", playoffs: null, title: "40%" },
    ]);
  });
});

describe("footnotes", () => {
  it("say how many simulations and that chances are about fantasy points only", () => {
    expect(oddsFootnote(2000)).toContain("2,000 simulations");
    expect(oddsFootnote(2000)).toContain(CHANCES_SCOPE_NOTE);
    expect(seasonOddsFootnote(2000)).toContain("2,000 simulations of the rest of the season");
    expect(seasonOddsFootnote(2000)).toContain(CHANCES_SCOPE_NOTE);
  });
});
