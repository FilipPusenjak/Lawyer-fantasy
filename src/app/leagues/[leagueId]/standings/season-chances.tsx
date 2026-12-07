/**
 * Standings: each team's chance to make the playoffs and to win the title,
 * from the same simulations as the matchup chances. Async Server Component in
 * its own <Suspense> boundary (the page never waits on it). Shown only while
 * some matchup is still live or upcoming.
 */
import Link from "next/link";
import { Suspense } from "react";
import { Badge, Card, CardTitle, cx } from "@/components/ui";
import { CHANCES_NO_HISTORY_NOTE, seasonChanceRows, seasonOddsFootnote } from "@/lib/odds-format";
import { PROJECTION_DISCLAIMER } from "@/lib/projections";
import type { StandingWithTeam } from "@/server/services/standings";
import type { OddsPromise } from "../matchups/matchup-view";

type Props = { oddsP: OddsPromise; standings: StandingWithTeam[]; myId: string | null; base: string };

async function SeasonChancesContent({ oddsP, standings, myId, base }: Props) {
  const odds = await oddsP;
  if (!odds || !odds.openRows) return null;
  const rows = seasonChanceRows(
    odds,
    standings.map((s) => s.teamId),
  );
  // Before seeding: "Playoff chances" with both columns. Once the bracket exists (or with no playoffs): the title only.
  const showPlayoffs = rows.some((r) => r.playoffs !== null);
  const hasDash = rows.some((r) => r.playoffs === "—" || r.title === "—");
  return (
    <Card>
      <CardTitle>{showPlayoffs ? "Playoff chances" : "Title chances"}</CardTitle>
      <table className="w-full table-fixed text-sm">
        <thead>
          <tr className="text-left text-xs text-muted">
            <th className="w-8 pb-1 font-medium">#</th>
            <th className="pb-1 font-medium">Team</th>
            {showPlayoffs ? <th className="w-16 pb-1 text-right font-medium">Playoffs</th> : null}
            <th className="w-16 pb-1 text-right font-medium">Title</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => {
            const s = standings[i];
            const mine = r.teamId === myId;
            return (
              <tr key={r.teamId} className={cx("border-t border-line", mine && "bg-brand-soft")}>
                <td className="pl-1 tabular-nums text-muted">{s.rank}</td>
                <td>
                  <Link href={`${base}/teams/${r.teamId}`} className="flex min-h-11 min-w-0 items-center gap-1.5">
                    <span className={cx("truncate", mine ? "font-bold" : "font-semibold")}>{s.team.name}</span>
                    {mine ? <Badge tone="brand">You</Badge> : null}
                  </Link>
                </td>
                {showPlayoffs ? <td className="text-right tabular-nums">{r.playoffs}</td> : null}
                <td className="pr-1 text-right tabular-nums">{r.title}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <div className="mt-3 space-y-1 text-xs text-muted">
        {hasDash ? <p>— = not in the playoffs or out of the bracket.</p> : null}
        <p>{seasonOddsFootnote(odds.sims)}</p>
        <p>{PROJECTION_DISCLAIMER}</p>
        {odds.poolHasHistory ? null : <p>{CHANCES_NO_HISTORY_NOTE}</p>}
      </div>
    </Card>
  );
}

/** "Playoff chances" (regular season) or "Title chances" (playoffs, or no playoffs this season). */
export function SeasonChancesCard(props: Props) {
  return (
    <Suspense fallback={null}>
      <SeasonChancesContent {...props} />
    </Suspense>
  );
}
