/**
 * Shared bits for showing matchups (scoreboard, matchup detail, playoff bracket).
 * Server-safe: no hooks. The win-chance pieces are async Server Components that
 * await the league odds inside their own <Suspense> boundary, with a
 * placeholder of the same size (the footnote has none and goes last on the
 * page), so a page never waits on them and nothing shifts when they stream in.
 */
import { Suspense, type ReactNode } from "react";
import type { Matchup } from "@/db/schema";
import { Badge, cx, Points } from "@/components/ui";
import type { LeagueOdds } from "@/lib/odds";
import { CHANCES_NO_HISTORY_NOTE, matchupChanceView, oddsFootnote, type ChanceView } from "@/lib/odds-format";
import { PROJECTION_DISCLAIMER } from "@/lib/projections";
import { leagueMedianFor } from "@/lib/schedule";
import { formatShortDate, weekEndDate, weekStartDate } from "@/lib/time";
import { MATCHUP_PHASE_LABELS, WEEK_STATE_LABELS, type MatchupPhase, type WeekState } from "@/server/services/results";
import type { Scoreboard } from "@/server/services/scores";

export { matchupPhase, type MatchupPhase } from "@/server/services/results";

type PhaseTone = "neutral" | "brand" | "accent" | "warn";

/** Badge tones for the shared phase vocabulary (Upcoming / Live / Awaiting final / Final). */
export const PHASE_TONES: Record<MatchupPhase, PhaseTone> = {
  bye: "neutral",
  upcoming: "neutral",
  live: "brand",
  awaiting: "warn",
  final: "accent",
};

const WEEK_STATE_PHASE: Record<WeekState, MatchupPhase> = {
  upcoming: "upcoming",
  in_progress: "live",
  ended: "awaiting",
  finalized: "final",
};

export function PhaseBadge({ phase, className }: { phase: MatchupPhase; className?: string }) {
  return (
    <Badge tone={PHASE_TONES[phase]} className={className}>
      {MATCHUP_PHASE_LABELS[phase]}
    </Badge>
  );
}

/** A week's state with the same labels and colors as matchup phases. */
export function WeekStateBadge({ state }: { state: WeekState }) {
  return <Badge tone={PHASE_TONES[WEEK_STATE_PHASE[state]]}>{WEEK_STATE_LABELS[state]}</Badge>;
}

export type MatchupScores = {
  /** Null for byes. */
  scoreA: number | null;
  /** Null for byes; the league median for median games. */
  scoreB: number | null;
};

/**
 * Stored scores once final; otherwise live totals from the scoreboard (median
 * games compare against the median of the other teams' totals for the same weeks).
 * Without a scoreboard, unsettled matchups show 0–0.
 */
export function matchupScores(m: Matchup, sb: Scoreboard | null, allTeamIds: string[]): MatchupScores {
  if (m.isBye) return { scoreA: null, scoreB: null };
  if (m.final) return { scoreA: m.scoreA ?? 0, scoreB: m.scoreB ?? 0 };
  if (!sb) return { scoreA: 0, scoreB: 0 };
  const scoreA = sb.teamRange(m.teamAId, m.weekStart, m.weekEnd);
  const scoreB = m.teamBId
    ? sb.teamRange(m.teamBId, m.weekStart, m.weekEnd)
    : leagueMedianFor(
        m.teamAId,
        allTeamIds.map((id) => [id, sb.teamRange(id, m.weekStart, m.weekEnd)] as const),
      );
  return { scoreA, scoreB };
}

/**
 * Which side to show as ahead: the stored winner once final (playoff ties go to
 * the higher seed), otherwise whoever has more points. Null = level / bye.
 */
export function leadingSide(m: Matchup, s: MatchupScores): "A" | "B" | null {
  if (m.isBye) return "A";
  if (m.final && m.winnerTeamId) return m.winnerTeamId === m.teamAId ? "A" : "B";
  if (s.scoreA === null || s.scoreB === null || s.scoreA === s.scoreB) return null;
  return s.scoreA > s.scoreB ? "A" : "B";
}

/** "Sep 7 – Sep 20" for an inclusive week range. */
export function weekRangeDates(weekStart: number, weekEnd: number, seasonStart: string): string {
  return `${formatShortDate(weekStartDate(weekStart, seasonStart))} – ${formatShortDate(weekEndDate(weekEnd, seasonStart))}`;
}

/** One side of a matchup: seed, name, optional subline, "You" tag, win chance and score. */
export function ScoreLine({
  name,
  sub,
  seed,
  score,
  leading,
  isMine,
  big,
  chance,
}: {
  name: ReactNode;
  sub?: ReactNode;
  seed?: number | null;
  score: number | null;
  leading: boolean;
  isMine?: boolean;
  big?: boolean;
  /** A ChanceSlot (rendered between the "You" tag and the score). */
  chance?: ReactNode;
}) {
  return (
    <div className="flex min-h-11 items-center gap-2">
      {seed != null ? <span className="w-5 shrink-0 text-center text-xs font-semibold tabular-nums text-muted">{seed}</span> : null}
      <div className="min-w-0 flex-1">
        <p className={cx("truncate", leading ? "font-bold text-ink" : "font-semibold")}>{name}</p>
        {sub ? <p className="truncate text-xs text-muted">{sub}</p> : null}
      </div>
      {isMine ? <Badge tone="brand">You</Badge> : null}
      {chance}
      {score !== null ? (
        <Points
          value={score}
          className={cx("shrink-0 text-right", big ? "min-w-14 text-2xl" : "min-w-12 text-xl", leading ? "font-bold text-ink" : "text-muted")}
        />
      ) : null}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Win chances
// ---------------------------------------------------------------------------

/** The league's win chances for this request (getLeagueOdds; null = none to show). Never rejects. */
export type OddsPromise = Promise<LeagueOdds | null>;

type ChanceMatchup = Pick<Matchup, "id" | "isMedian" | "isPlayoff">;
type ChanceProps = { oddsP: OddsPromise; m: ChanceMatchup; phase: MatchupPhase };

/** All of a matchup's chance labels (one split), or null when it shows none. */
function chanceView(odds: LeagueOdds | null, m: ChanceMatchup, phase: MatchupPhase, names?: { a: string; b: string }): ChanceView | null {
  return odds ? matchupChanceView(odds.matchups[m.id], { phase, isMedian: m.isMedian, isPlayoff: m.isPlayoff }, names) : null;
}

/** A ChanceCell-sized gap: the placeholder while chances load, and the slot of a row without one (the median). */
function ChanceSpacer() {
  return <span className="w-10 shrink-0" aria-hidden="true" />;
}

/** One side's win chance next to its score. The visible "win" is for sighted users; screen readers get the sr-only text. */
export function ChanceCell({ chance, median }: { chance: string; median?: boolean }) {
  return (
    <span className="w-10 shrink-0 text-right leading-tight">
      <span className="sr-only">{median ? "Chance to beat the league median " : "Win chance "}</span>
      <span className="block text-sm font-semibold tabular-nums text-ink">{chance}</span>
      <span className="block text-[11px] text-muted" aria-hidden="true">
        win
      </span>
    </span>
  );
}

async function ChanceSlotContent({ oddsP, m, phase, side }: ChanceProps & { side: "a" | "b" }) {
  const view = chanceView(await oddsP, m, phase);
  const chance = view ? (side === "a" ? view.a : view.b) : null;
  return chance ? <ChanceCell chance={chance} median={m.isMedian} /> : <ChanceSpacer />;
}

/** ScoreLine's `chance` for one side (a fixed-width cell; a gap of the same width when there is nothing to show). */
export function ChanceSlot(props: ChanceProps & { side: "a" | "b" }) {
  return (
    <Suspense fallback={<ChanceSpacer />}>
      <ChanceSlotContent {...props} />
    </Suspense>
  );
}

async function TieChanceContent({ oddsP, m, phase, after }: ChanceProps & { after?: string }) {
  const view = chanceView(await oddsP, m, phase);
  if (!view?.tie) return null;
  return (
    <span className="text-xs tabular-nums text-muted">
      Tie<span className="sr-only"> chance</span> {view.tie}
      {after}
    </span>
  );
}

/** "Tie 3%" inline in an existing one-line row (only when the tie is at least 1%; never for playoff rows). */
export function TieChance(props: ChanceProps & { after?: string }) {
  return (
    <Suspense fallback={null}>
      <TieChanceContent {...props} />
    </Suspense>
  );
}

/** Frame of the matchup detail block; the placeholder has the same size. */
function WinChanceFrame({ children }: { children?: ReactNode }) {
  return (
    <div className="mt-3 border-t border-line pt-3">
      <div className="h-[4.75rem]">{children}</div>
    </div>
  );
}

/** Matchup detail: the split as a bar with a named legend, and the projected totals. */
export function WinChanceBar({
  view,
  nameA,
  nameB,
  projA,
  projB,
  median,
}: {
  view: ChanceView;
  nameA: string;
  nameB: string;
  projA: number;
  projB: number;
  median: boolean;
}) {
  // A median game's remainder stays as the empty track: the median is not a team.
  const segments = [
    { key: "a", pct: view.pctA, className: "bg-brand" },
    { key: "tie", pct: view.tie ? view.pctTie : 0, className: "bg-muted/40" },
    { key: "b", pct: view.pctB, className: median ? "" : "bg-accent" },
  ].filter((x) => x.pct > 0);
  return (
    <>
      <p className="text-xs text-muted">{median ? "Chance to beat the league median" : "Win chance"}</p>
      <div role="img" aria-label={view.aria} className="mt-1.5 flex h-2 gap-px overflow-hidden rounded-full bg-surface-2">
        {segments.map((x) => (
          <span key={x.key} className={cx("h-full", x.className)} style={{ width: `${x.pct}%` }} />
        ))}
      </div>
      <div className="mt-1.5 grid grid-cols-[1fr_auto_1fr] items-center gap-2 text-sm" aria-hidden="true">
        <span className="flex min-w-0 items-center gap-1.5">
          <span className="size-2 shrink-0 rounded-full bg-brand" />
          <span className="truncate">{nameA}</span>
          <span className="shrink-0 font-semibold tabular-nums">{view.a}</span>
        </span>
        <span className="text-xs tabular-nums text-muted">{view.tie ? `Tie ${view.tie}` : null}</span>
        {view.b ? (
          <span className="flex min-w-0 items-center justify-end gap-1.5">
            <span className="shrink-0 font-semibold tabular-nums">{view.b}</span>
            <span className="truncate">{nameB}</span>
            <span className="size-2 shrink-0 rounded-full bg-accent" />
          </span>
        ) : (
          <span />
        )}
      </div>
      <p className="mt-1 truncate text-xs text-muted">
        Projected total <Points value={projA} />
        {median ? (
          <>
            {" "}
            · League median <Points value={projB} />
          </>
        ) : (
          <>
            {" "}
            – <Points value={projB} />
          </>
        )}
      </p>
    </>
  );
}

async function WinChanceBlockContent({ oddsP, m, phase, nameA, nameB }: ChanceProps & { nameA: string; nameB: string }) {
  const odds = await oddsP;
  const o = odds?.matchups[m.id];
  const view = chanceView(odds, m, phase, { a: nameA, b: nameB });
  if (!o || !view) return null;
  return (
    <WinChanceFrame>
      <WinChanceBar view={view} nameA={nameA} nameB={nameB} projA={o.projA} projB={o.projB} median={m.isMedian} />
    </WinChanceFrame>
  );
}

/** The matchup detail's chances, under the score lines, with a placeholder of the same height. */
export function WinChanceBlock(props: ChanceProps & { nameA: string; nameB: string }) {
  return (
    <Suspense fallback={<WinChanceFrame />}>
      <WinChanceBlockContent {...props} />
    </Suspense>
  );
}

async function OddsFootnoteContent({ oddsP, shown }: { oddsP: OddsPromise; shown: { m: ChanceMatchup; phase: MatchupPhase }[] }) {
  const odds = await oddsP;
  if (!odds || !shown.some((x) => chanceView(odds, x.m, x.phase))) return null;
  return (
    <p className="text-center text-xs text-muted">
      {oddsFootnote(odds.sims)} {PROJECTION_DISCLAIMER}
      {odds.poolHasHistory ? null : ` ${CHANCES_NO_HISTORY_NOTE}`}
    </p>
  );
}

/** How win chances are made and what they are about; shown only when one of `shown` has chances. */
export function OddsFootnote(props: { oddsP: OddsPromise; shown: { m: ChanceMatchup; phase: MatchupPhase }[] }) {
  return (
    <Suspense fallback={null}>
      <OddsFootnoteContent {...props} />
    </Suspense>
  );
}
