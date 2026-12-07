import { describe, expect, it, vi } from "vitest";
import { getTableName } from "drizzle-orm";

// The loader imports DB services; these tests pass their own data (or a fake db).
vi.mock("@/db", () => ({ db: {} }));

import type { DbOrTx } from "@/db";
import { approvalLagCurve, ODDS_MODEL_VERSION, type OddsInput, type OddsMatchup } from "@/lib/odds";
import { parseCaseOutlook } from "@/lib/outlook";
import { canonicalProjectionInput, projectPool, rankProjections } from "@/lib/projections";
import { computeLawyerPoints, round2 } from "@/lib/scoring";
import {
  defaultLeagueSettings,
  presetScoring,
  slotAccepts,
  starterSlots,
  type LeagueSettings,
  type ScheduleSettings,
  type ScoringSettings,
} from "@/lib/settings";
import { addDays, weekOfDate } from "@/lib/time";
import type { PoolLawyer } from "@/server/services/scores";
import { assembleOddsInput, loadOddsInput, oddsFingerprint, type OddsCaseRow, type OddsScoreboard } from "@/server/services/odds";
import { buildLeague, DEFAULT_SCHEDULE, regularMatchups } from "./fixtures/odds-league";
import { POOL_SEASON_START, syntheticPool, type SyntheticPool } from "./fixtures/projection-pool";

const SCORING: ScoringSettings = presetScoring("half_ppf");
/** Wednesday of week 3, noon in New York: week 3 is locked, week 4 is the editable week. */
const NOW = new Date("2026-12-16T17:00:00Z");
const TODAY = "2026-12-16";
const TEAM_IDS = ["t1", "t2", "t3", "t4"];

function settingsWith(schedule: Partial<ScheduleSettings> = {}): LeagueSettings {
  return { ...defaultLeagueSettings(), scoring: SCORING, schedule: { ...DEFAULT_SCHEDULE, ...schedule } };
}

/** Full, valid lineups (7 starters each, default roster) plus a 3-player bench per team, in pool order. */
function draft(pool: SyntheticPool, settings: LeagueSettings) {
  const used = new Set<string>();
  const ordered = [...pool.lawyers].sort((a, b) => (a.id < b.id ? -1 : 1));
  const lineups: Record<string, (string | null)[]> = {};
  const spots: { teamId: string; lawyerId: string }[] = [];
  for (const t of TEAM_IDS) {
    lineups[t] = starterSlots(settings.roster).map((slot) => {
      const l = ordered.find((x) => !used.has(x.id) && slotAccepts(slot, x.position));
      if (!l) return null;
      used.add(l.id);
      spots.push({ teamId: t, lawyerId: l.id });
      return l.id;
    });
  }
  for (const t of TEAM_IDS) {
    for (const l of ordered.filter((x) => !used.has(x.id) && x.kind === "lawyer").slice(0, 3)) {
      used.add(l.id);
      spots.push({ teamId: t, lawyerId: l.id });
    }
  }
  return { lineups, spots };
}

/** A scoreboard over the pool with the given saved lineups (the same rules as buildScoreboard for open weeks). */
function fakeScoreboard(pool: SyntheticPool, totalWeeks: number, lineups: Record<string, (string | null)[]>): OddsScoreboard {
  const poolLawyers: PoolLawyer[] = pool.lawyers.map((l) => ({ ...l, organization: null, preseasonRank: null }));
  const live = computeLawyerPoints({
    events: pool.events,
    appearances: pool.appearances,
    lawyers: pool.lawyers,
    scoring: SCORING,
    weekOf: (d) => weekOfDate(d, POOL_SEASON_START),
    totalWeeks,
  });
  return {
    finalizedWeeks: new Set(),
    live,
    lawyers: new Map(poolLawyers.map((l) => [l.id, l])),
    poolLawyers,
    events: pool.events,
    appearances: pool.appearances,
    starters: (teamId) => lineups[teamId],
    teamWeek: (teamId, week) => {
      let s = 0;
      for (const id of lineups[teamId]) if (id) s += live.get(id)?.byWeek.get(week) ?? 0;
      return round2(s);
    },
  };
}

const caseRows = (pool: SyntheticPool): OddsCaseRow[] =>
  pool.cases.map((c) => ({ id: c.id, caseType: c.caseType, status: c.status, filedOn: c.filedOn, outlook: c.outlook ?? null }));

/** Approved events 15–70 days before TODAY, approved 0–4 days after they happened, plus some without a review time. */
function lagSample(): { occurredOn: string; reviewedAt: Date | null }[] {
  const out: { occurredOn: string; reviewedAt: Date | null }[] = [];
  for (let i = 0; i < 40; i++) {
    const occurredOn = addDays(TODAY, -16 - (i % 50));
    out.push({ occurredOn, reviewedAt: new Date(`${addDays(occurredOn, i % 5)}T15:00:00Z`) });
  }
  for (let i = 0; i < 6; i++) out.push({ occurredOn: addDays(TODAY, -20 - i), reviewedAt: null });
  return out;
}

type Scenario = {
  pool: SyntheticPool;
  settings: LeagueSettings;
  lineups: Record<string, (string | null)[]>;
  spots: { teamId: string; lawyerId: string }[];
  matchups: OddsMatchup[];
  sample: { occurredOn: string; reviewedAt: Date | null }[];
};

function scenario(schedule: Partial<ScheduleSettings> = {}): Scenario {
  const pool = syntheticPool(3);
  const settings = settingsWith(schedule);
  const { lineups, spots } = draft(pool, settings);
  return { pool, settings, lineups, spots, matchups: regularMatchups(TEAM_IDS, settings.schedule), sample: [] };
}

function assemble(s: Scenario, now = NOW, over: Partial<Parameters<typeof assembleOddsInput>[0]> = {}): OddsInput | null {
  const seasonEnd = s.settings.schedule.regularSeasonMatchups * s.settings.schedule.matchupWeeks;
  return assembleOddsInput({
    leagueId: "league-1",
    status: "in_season",
    settings: s.settings,
    seasonStart: POOL_SEASON_START,
    now,
    sb: fakeScoreboard(s.pool, seasonEnd, s.lineups),
    matchups: s.matchups,
    teamIds: TEAM_IDS,
    cases: caseRows(s.pool),
    rosterSpots: s.spots,
    lagSample: s.sample,
    ...over,
  });
}

/** The same league through the test fixture (which builds the input the way the loader should). */
function viaFixture(s: Scenario, today: string, starters?: (teamId: string, week: number) => (string | null)[]): OddsInput {
  return buildLeague({
    pool: { ...s.pool, cases: s.pool.cases.map((c) => ({ ...c, outlook: parseCaseOutlook(c.outlook ?? null) })) },
    scoring: SCORING,
    seasonStart: POOL_SEASON_START,
    schedule: s.settings.schedule,
    today,
    lag: approvalLagCurve(
      s.sample.flatMap((e) => (e.reviewedAt ? [{ occurredOn: e.occurredOn, reviewedAt: e.reviewedAt }] : [])),
      s.settings.schedule.timezone,
      today,
      NOW,
    ),
    teams: s.lineups,
    starters,
    matchups: s.matchups,
  }).input;
}

describe("assembleOddsInput", () => {
  it("builds the same input as the fixture: model at the current week, saved lineups, live actuals, filing cap used", () => {
    const s = scenario();
    expect(s.pool.cases.some((c) => c.outlook && parseCaseOutlook(c.outlook))).toBe(true);
    const input = assemble(s)!;
    expect(input.currentWeek).toBe(3);
    expect(input.simWeeks).toEqual([3, 4]);
    expect(input.players.length).toBeGreaterThan(20);
    expect(input.fixed.some((row) => row.some((v) => v !== 0))).toBe(true);
    expect(input.players.some((p) => p.capLeft[0] < SCORING.filingWeeklyCap)).toBe(true);
    expect(JSON.stringify(input)).toBe(JSON.stringify(viaFixture(s, TODAY)));
  });

  it("uses the pool's approval lag (events without a review time are ignored)", () => {
    const s = { ...scenario(), sample: lagSample() };
    const input = assemble(s)!;
    // Last week's recent days are still partly unapproved, so week 2 is simulated too.
    expect(input.simWeeks).toEqual([2, 3, 4]);
    expect(input.share[0]).toBeGreaterThan(0);
    expect(input.share[1]).toBeGreaterThan(5 / 7);
    expect(JSON.stringify(input)).toBe(JSON.stringify(viaFixture(s, TODAY)));
  });

  it("fills only empty slots, and only for weeks after the editable week, by the projection's season rank", () => {
    const s = scenario({ regularSeasonMatchups: 6 });
    const flex = starterSlots(s.settings.roster).indexOf("flex");
    const saved = s.lineups.t1[flex]!;
    s.lineups = { ...s.lineups, t1: s.lineups.t1.map((id, i) => (i === flex ? null : id)) };
    // The pick the lineup page's auto-fill would make: the best season rank among t1's eligible bench (the dropped starter included).
    const projection = projectPool(
      canonicalProjectionInput({
        lawyers: s.pool.lawyers,
        cases: s.pool.cases.map((c) => ({ ...c, outlook: parseCaseOutlook(c.outlook ?? null) })),
        appearances: s.pool.appearances,
        events: s.pool.events,
        scoring: SCORING,
        seasonStart: POOL_SEASON_START,
        historyThroughWeek: 2,
        remainingWeeks: 4,
        targetWeek: 3,
      }),
    );
    const rank = new Map(rankProjections(projection.projections, s.pool.lawyers).map((r) => [r.lawyerId, r.overallRank]));
    const onT1 = new Set(s.spots.filter((x) => x.teamId === "t1").map((x) => x.lawyerId));
    const bench = s.pool.lawyers
      .filter((l) => onT1.has(l.id) && !s.lineups.t1.includes(l.id) && slotAccepts("flex", l.position))
      .sort((a, b) => rank.get(a.id)! - rank.get(b.id)! || (a.id < b.id ? -1 : 1));
    const filledWith = bench[0].id;
    expect(bench.map((l) => l.id)).toContain(saved);

    const input = assemble(s)!;
    expect(input.simWeeks).toEqual([3, 4, 5, 6]);
    const t1 = input.teamIds.indexOf("t1");
    const ids = (j: number) => input.starters[t1][j].map((i) => input.players[i].id);
    expect(ids(0)).not.toContain(filledWith); // week 3 (locked)
    expect(ids(1)).not.toContain(filledWith); // week 4 (editable: the saved lineup)
    expect(ids(2)).toContain(filledWith); // week 5
    expect(ids(3)).toContain(filledWith); // week 6

    const expected = viaFixture(s, TODAY, (t, w) => (t === "t1" && w >= 5 ? s.lineups.t1.map((id, i) => (i === flex ? filledWith : id)) : s.lineups[t]));
    expect(JSON.stringify(input)).toBe(JSON.stringify(expected));
  });

  it("works before the season (model at week 1, every week simulated)", () => {
    const s = scenario();
    const input = assemble(s, new Date("2026-11-25T17:00:00Z"))!;
    expect(input.currentWeek).toBe(0);
    expect(input.simWeeks).toEqual([1, 2, 3, 4]);
    expect(input.share).toEqual([1, 1, 1, 1]);
  });

  it("returns null with fewer than 2 teams or no matchups, and simulates nothing after the last week", () => {
    const s = scenario();
    expect(assemble(s, NOW, { teamIds: ["t1"] })).toBeNull();
    expect(assemble(s, NOW, { matchups: [] })).toBeNull();
    const after = assemble(s, new Date("2027-01-06T17:00:00Z"))!;
    expect(after.simWeeks).toEqual([]);
    expect(after.players).toEqual([]);
  });
});

describe("oddsFingerprint", () => {
  const s = scenario();
  const base = assemble(s)!;
  const fp = oddsFingerprint(base);

  it("is stable for equal inputs and ignores float noise below 1e-6", () => {
    expect(fp).toMatch(/^[0-9a-f]{64}$/);
    expect(oddsFingerprint(assemble(s)!)).toBe(fp);
    const sb = fakeScoreboard(s.pool, 4, s.lineups);
    const noisy = assemble(s, NOW, { sb: { ...sb, teamWeek: (t, w) => sb.teamWeek(t, w) + 1e-9 } })!;
    expect(oddsFingerprint(noisy)).toBe(fp);
  });

  it("changes when a matchup's final flag flips", () => {
    const matchups = s.matchups.map((m, i) => (i === 0 ? { ...m, final: true, scoreA: 10, scoreB: 4, winnerTeamId: m.teamAId } : m));
    expect(oddsFingerprint(assemble(s, NOW, { matchups })!)).not.toBe(fp);
  });

  it("changes when a starter changes", () => {
    const lineups = { ...s.lineups, t2: s.lineups.t2.map((id, i) => (i === 0 ? null : id)) };
    expect(oddsFingerprint(assemble(s, NOW, { sb: fakeScoreboard(s.pool, 4, lineups) })!)).not.toBe(fp);
  });

  it("changes when a week's share changes (another day, or another lag curve)", () => {
    expect(oddsFingerprint(assemble(s, new Date("2026-12-17T17:00:00Z"))!)).not.toBe(fp);
    expect(oddsFingerprint(assemble(s, NOW, { lagSample: lagSample() })!)).not.toBe(fp);
  });

  it("changes with ODDS_MODEL_VERSION", () => {
    expect(base.version).toBe(ODDS_MODEL_VERSION);
    expect(oddsFingerprint({ ...base, version: base.version + 1 })).not.toBe(fp);
  });
});

describe("loadOddsInput", () => {
  /** A db whose select(...).from(table).where(...) resolves to the rows given for that table. */
  function fakeDb(rows: Record<string, unknown[]>): { db: DbOrTx; tables: string[] } {
    const tables: string[] = [];
    const db = {
      select: () => ({
        from: (table: Parameters<typeof getTableName>[0]) => ({
          where: async () => {
            const name = getTableName(table);
            tables.push(name);
            return rows[name] ?? [];
          },
        }),
      }),
    };
    return { db: db as unknown as DbOrTx, tables };
  }

  it("returns null for a league that isn't in season or in the playoffs, after reading only the league", async () => {
    for (const status of ["setup", "drafting", "complete"]) {
      const { db, tables } = fakeDb({ leagues: [{ status, poolId: "pool-1", seasonStart: POOL_SEASON_START, settings: {} }] });
      expect(await loadOddsInput(db, "league-1", NOW)).toBeNull();
      expect(tables).toEqual(["leagues"]);
    }
    expect(await loadOddsInput(fakeDb({}).db, "league-1", NOW)).toBeNull();
  });

  it("passes the queried rows to assembleOddsInput", async () => {
    const s = { ...scenario(), sample: lagSample() };
    const sb = fakeScoreboard(s.pool, 4, s.lineups);
    const { db, tables } = fakeDb({
      leagues: [{ status: "in_season", poolId: "pool-1", seasonStart: POOL_SEASON_START, settings: s.settings }],
      teams: TEAM_IDS.map((id) => ({ id })),
      cases: caseRows(s.pool),
      roster_spots: s.spots,
      scoring_events: s.sample,
    });
    const matchups = s.matchups.map((m) => ({ ...m, leagueId: "league-1" }));
    const input = await loadOddsInput(db, "league-1", NOW, { sb: sb as never, matchups });
    expect(tables.sort()).toEqual(["cases", "leagues", "roster_spots", "scoring_events", "teams"]);
    expect(JSON.stringify(input)).toBe(JSON.stringify(assemble(s)));
  });
});
