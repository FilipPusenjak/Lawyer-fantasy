/**
 * Display helpers for win chances: whole percents, never "0%" or "100%"
 * ("<1%" / ">99%"), and one largest-remainder split per matchup so its labels
 * always add up to 100. Copy is numbers only.
 *
 * Pure and framework-free (safe on the client).
 */
import type { LeagueOdds, MatchupOdds } from "./odds";

/** Included in every win-chance footnote. */
export const CHANCES_SCOPE_NOTE = "Chances are about fantasy points only. They are not a prediction about any case or person.";

/** Footnote line when the pool has no approved events yet. */
export const CHANCES_NO_HISTORY_NOTE = "No court events are approved yet, so projections use typical activity for each case type.";

/** A whole percent as shown: "<1%" for 0, ">99%" for 100. */
function percentLabel(pct: number): string {
  if (pct <= 0) return "<1%";
  if (pct >= 100) return ">99%";
  return `${pct}%`;
}

/** One probability as a whole percent (season rows only; matchups use one split): "<1%", "62%", ">99%". */
export function fmtChance(p: number): string {
  return percentLabel(Math.round(p * 100));
}

/**
 * Whole percents that add up to exactly 100 (largest remainder; equal
 * remainders go to the earlier entry). The inputs are normalized first; all
 * zeros stay zeros.
 */
export function splitPercents(ps: readonly number[]): number[] {
  const total = ps.reduce((s, p) => s + Math.max(0, p), 0);
  if (total <= 0) return ps.map(() => 0);
  const exact = ps.map((p) => (Math.max(0, p) / total) * 100);
  const out = exact.map((x) => Math.floor(x));
  let left = 100 - out.reduce((s, x) => s + x, 0);
  const order = exact.map((x, i) => ({ i, r: x - Math.floor(x) })).sort((a, b) => b.r - a.r || a.i - b.i);
  for (const { i } of order) {
    if (left <= 0) break;
    out[i]++;
    left--;
  }
  return out;
}

export type ChanceView = {
  /** Team A's label. */
  a: string;
  /** Team B's label; null for a median game (the median is not a team). */
  b: string | null;
  /** Tie label; null for playoff rows and when the tie rounds below 1%. */
  tie: string | null;
  /** The split, for bar widths (adds up to 100). */
  pctA: number;
  pctTie: number;
  pctB: number;
  /** Screen-reader text built from the same labels. */
  aria: string;
};

/**
 * Labels for one matchup's chances, all from one split of [a, tie, b]. Null
 * when nothing should show: no entry, a matchup that isn't live or upcoming,
 * or one with nothing to simulate (both projections 0 and a near-certain tie).
 */
export function matchupChanceView(
  o: MatchupOdds | undefined,
  m: { phase: "bye" | "upcoming" | "live" | "awaiting" | "final"; isMedian: boolean; isPlayoff: boolean },
  names: { a: string; b: string } = { a: "Team A", b: "Team B" },
): ChanceView | null {
  if (!o || (m.phase !== "live" && m.phase !== "upcoming")) return null;
  if (o.projA === 0 && o.projB === 0 && o.tie >= 0.99) return null;
  const [pctA, pctTie, pctB] = splitPercents([o.a, o.tie, o.b]);
  const a = percentLabel(pctA);
  const tie = !m.isPlayoff && pctTie >= 1 ? percentLabel(pctTie) : null;
  const b = percentLabel(pctB);
  const tiePart = tie ? `, tie ${tie}` : "";
  const aria = m.isMedian
    ? `Chance to beat the league median: ${names.a} ${a}${tiePart}`
    : `Win chance: ${names.a} ${a}${tiePart}, ${names.b} ${b}`;
  return { a, b: m.isMedian ? null : b, tie, pctA, pctTie, pctB, aria };
}

/**
 * Season chance labels in the given order. `playoffs` is null on every row
 * when no team has a playoff chance (playoffs already seeded, or none this
 * season), so the column can be dropped; any other missing value shows "—".
 */
export function seasonChanceRows(
  odds: LeagueOdds,
  teamIdsInStandingsOrder: string[],
): { teamId: string; playoffs: string | null; title: string }[] {
  const showPlayoffs = teamIdsInStandingsOrder.some((id) => typeof odds.teams[id]?.playoffs === "number");
  return teamIdsInStandingsOrder.map((teamId) => {
    const t = odds.teams[teamId];
    const playoffs = t?.playoffs ?? null;
    const title = t?.title ?? null;
    return {
      teamId,
      playoffs: showPlayoffs ? (playoffs === null ? "—" : fmtChance(playoffs)) : null,
      title: title === null ? "—" : fmtChance(title),
    };
  });
}

/** Footnote for matchup chances. */
export function oddsFootnote(sims: number): string {
  return (
    `Win chances come from ${sims.toLocaleString("en-US")} simulations of the rest of these weeks, using points so far, ` +
    `current lineups and projections. They change as court events are approved and lineups change. ${CHANCES_SCOPE_NOTE}`
  );
}

/** Footnote for the standings card (playoff and title chances). */
export function seasonOddsFootnote(sims: number): string {
  return (
    `From ${sims.toLocaleString("en-US")} simulations of the rest of the season, using points so far, current lineups and ` +
    `projections, with the same tiebreakers and bracket as the real season. ${CHANCES_SCOPE_NOTE}`
  );
}
