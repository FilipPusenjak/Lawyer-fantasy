/**
 * Pure matchup settling and playoff bracket shaping, shared by results
 * (src/server/services/results.ts re-exports these) and anything that needs the
 * same rules without a database.
 *
 * Pure and framework-free.
 */
import { decideWinner, firstRoundBracket, leagueMedianFor, nextRoundPairs, playoffRoundWeeks } from "./schedule";
import { round2 } from "./scoring";
import type { ScheduleSettings } from "./settings";

/** The schedule fields bracket shaping reads (week ranges of playoff rounds). */
export type BracketSchedule = Pick<ScheduleSettings, "matchupWeeks" | "regularSeasonMatchups" | "playoffRoundWeeks">;

// ---------------------------------------------------------------------------
// Settling matchups
// ---------------------------------------------------------------------------

/** The matchup fields settling looks at (a stored matchup row fits). */
export type SettleInput = {
  teamAId: string;
  teamBId: string | null;
  isMedian: boolean;
  isBye: boolean;
  isPlayoff: boolean;
  seedA: number | null;
  seedB: number | null;
  weekStart: number;
  weekEnd: number;
};

/**
 * Final score and winner of a matchup from every team's range totals.
 * Median games (no team B) compare against the median of the OTHER teams'
 * totals, so the middle-scoring team isn't tied with its own score.
 * Regular-season ties have no winner; playoff ties go to the higher seed.
 */
export function settleMatchup(
  m: SettleInput,
  totals: ReadonlyMap<string, number>,
): { scoreA: number; scoreB: number; winnerTeamId: string | null } {
  const scoreA = round2(totals.get(m.teamAId) ?? 0);
  const scoreB = round2(m.teamBId ? (totals.get(m.teamBId) ?? 0) : leagueMedianFor(m.teamAId, totals));
  const winnerTeamId = decideWinner({
    teamA: m.teamAId,
    teamB: m.teamBId,
    scoreA,
    scoreB,
    isPlayoff: m.isPlayoff,
    seedA: m.seedA,
    seedB: m.seedB,
  });
  return { scoreA, scoreB, winnerTeamId };
}

// ---------------------------------------------------------------------------
// Playoff bracket shaping
// ---------------------------------------------------------------------------

export type PlayoffRow = {
  period: number;
  weekStart: number;
  weekEnd: number;
  isPlayoff: true;
  playoffRound: number;
  bracketSlot: number;
  teamAId: string;
  teamBId: string | null;
  isMedian: false;
  isBye: boolean;
  seedA: number;
  seedB: number | null;
  scoreA: null;
  scoreB: null;
  winnerTeamId: string | null;
  final: boolean;
};

/**
 * Round-1 rows for teams already in seed order (index 0 = seed 1). Byes are
 * stored as settled matchups with no team B, won by team A, with no scores.
 */
export function firstRoundRows(seededTeamIds: string[], schedule: BracketSchedule): PlayoffRow[] {
  const weeks = playoffRoundWeeks(1, schedule);
  return firstRoundBracket(seededTeamIds.length).map((b) => {
    const teamAId = seededTeamIds[b.seedA - 1];
    const teamBId = b.seedB === null ? null : seededTeamIds[b.seedB - 1];
    const isBye = teamBId === null;
    return {
      period: weeks.period,
      weekStart: weeks.weekStart,
      weekEnd: weeks.weekEnd,
      isPlayoff: true,
      playoffRound: 1,
      bracketSlot: b.bracketSlot,
      teamAId,
      teamBId,
      isMedian: false,
      isBye,
      seedA: b.seedA,
      seedB: isBye ? null : b.seedB,
      scoreA: null,
      scoreB: null,
      winnerTeamId: isBye ? teamAId : null,
      final: isBye,
    };
  });
}

/** The fields of a playoff round's rows that pairing the next round needs (a stored matchup row fits). */
export type RoundMatchup = {
  bracketSlot: number | null;
  teamAId: string;
  teamBId: string | null;
  seedA: number | null;
  seedB: number | null;
  winnerTeamId: string | null;
  final: boolean;
};

/**
 * Rows for the round after `round`, pairing winners of adjacent bracket slots
 * (seeds carried along, better seed as team A). Null when only one team is
 * left, i.e. `round` was the championship.
 */
export function nextRoundRows(roundMatchups: RoundMatchup[], round: number, schedule: BracketSchedule): PlayoffRow[] | null {
  const results = roundMatchups.map((m) => {
    if (!m.final || !m.winnerTeamId) throw new Error("Playoff round isn't settled yet");
    const seed = m.winnerTeamId === m.teamAId ? m.seedA : m.seedB;
    return { bracketSlot: m.bracketSlot ?? 0, winnerTeamId: m.winnerTeamId, winnerSeed: seed ?? 99 };
  });
  if (results.length <= 1) return null;
  const weeks = playoffRoundWeeks(round + 1, schedule);
  return nextRoundPairs(results).map((p) => ({
    period: weeks.period,
    weekStart: weeks.weekStart,
    weekEnd: weeks.weekEnd,
    isPlayoff: true,
    playoffRound: round + 1,
    bracketSlot: p.bracketSlot,
    teamAId: p.a.winnerTeamId,
    teamBId: p.b.winnerTeamId,
    isMedian: false,
    isBye: false,
    seedA: p.a.winnerSeed,
    seedB: p.b.winnerSeed,
    scoreA: null,
    scoreB: null,
    winnerTeamId: null,
    final: false,
  }));
}
