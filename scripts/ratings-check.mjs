/**
 * "Is it helping?" — does the Team Ratings lean add anything the model doesn't?
 * Used by scripts/build-data.mjs. Two tests, both point-in-time (ratings-history):
 *
 *  1. Plays: every graded board play gets the matching tile's gap that week
 *     (run tile for rush yards, pass tile for pass and receiving) and a tag:
 *       agree     the ratings pointed the same way as the bet (gap >= LEAN)
 *       disagree  they pointed the other way
 *       neutral   gap under LEAN
 *     The page compares agree vs disagree on record, units, CLV and hit rate.
 *
 *  2. Games: every finished regular-season game from week 2 on. Side lean = the team
 *     whose two offense tiles net out ahead by LEAN+, graded against nflverse's closing
 *     spread. Total lean = the cheat-sheet rule (both offenses net ahead with a tile at
 *     +LEAN → over; both behind with a tile at −LEAN → under) vs the closing total.
 *
 * Display only: nothing here changes a projection or pick.
 */
export const LEAN = 5;   // same bar as the cheat sheet (CS_MIN in index.html)
const normName = s => (s || '').toLowerCase().replace(/[.'`\-]/g, ' ').replace(/\s+(jr|sr|ii|iii|iv|v)\s*$/, '').replace(/\s+/g, '');
const r1 = v => +(+v).toFixed(1);

/** gap for team `off`'s unit vs team `def`, in success-rate points, from a history week. */
function tileGap(H, off, def, unit) {
  if (!H || !H[off] || !H[def]) return null;
  const [o, d] = unit === 'rush' ? [0, 1] : [2, 3];
  return (H[off][o] + H[def][d]) * 100;
}

export function tagPlays(plays, hist, statRows) {
  const teamAt = new Map(), lastTeam = new Map();
  for (const r of [...statRows].sort((a, b) => (+a.week || 0) - (+b.week || 0))) {
    const t = r.team || r.recent_team; if (!t) continue;
    const nm = normName(r.player_display_name || r.player_name);
    teamAt.set(`${r.game_id}|${r.player_id}`, t); teamAt.set(`${r.game_id}|${nm}`, t);
    lastTeam.set(nm, t); if (r.player_id) lastTeam.set(r.player_id, t);
  }
  return plays.map(p => {
    const [away, home] = String(p.game || '').split('@');
    const nm = normName(p.player);
    let team = teamAt.get(`${p.game_id}|${p.pid}`) || teamAt.get(`${p.game_id}|${nm}`) || lastTeam.get(p.pid) || lastTeam.get(nm) || null;
    if (team !== away && team !== home) team = null;            // traded / unknown: don't guess
    const unit = p.market === 'player_rush_yds' ? 'rush' : 'pass';
    const gap = team ? tileGap(hist.weeks[p.week], team, team === home ? away : home, unit) : null;
    if (gap === null) return { ...p, rt: null };
    const tag = Math.abs(gap) < LEAN ? 'neutral' : ((gap > 0) === (p.dir === 'over') ? 'agree' : 'disagree');
    return { ...p, rt: { gap: r1(gap), tag, team, unit } };
  });
}

export function gameCheck(games, hist, season) {
  const out = [];
  for (const g of games) {
    if (g.season !== String(season) || g.game_type !== 'REG' || g.home_score === '' || g.away_score === '') continue;
    const wk = +g.week, H = hist.weeks[wk]; if (!H) continue;
    const a = g.away_team, h = g.home_team;
    const tiles = { [`${a}_rush`]: tileGap(H, a, h, 'rush'), [`${a}_pass`]: tileGap(H, a, h, 'pass'),
                    [`${h}_rush`]: tileGap(H, h, a, 'rush'), [`${h}_pass`]: tileGap(H, h, a, 'pass') };
    if (Object.values(tiles).some(v => v === null)) continue;
    const netA = tiles[`${a}_rush`] + tiles[`${a}_pass`], netH = tiles[`${h}_rush`] + tiles[`${h}_pass`];
    const hs = +g.home_score, as = +g.away_score, spread = g.spread_line === '' ? null : +g.spread_line, tl = g.total_line === '' ? null : +g.total_line;
    const row = { week: wk, game_id: g.game_id, away: a, home: h, netA: r1(netA), netH: r1(netH), hs, as, spread, total_line: tl, side: null, ats: null, tot: null, ou: null };
    const d = netH - netA;
    if (Math.abs(d) >= LEAN && spread !== null) {
      row.side = d > 0 ? h : a;
      const cover = (hs - as) - spread;                             // nflverse spread_line = expected home margin
      row.ats = cover === 0 ? 'push' : ((cover > 0) === (row.side === h) ? 'win' : 'loss');
    }
    const vals = Object.values(tiles);
    const tDir = netA > 0 && netH > 0 && vals.some(v => v >= LEAN) ? 'over' : netA < 0 && netH < 0 && vals.some(v => v <= -LEAN) ? 'under' : null;
    if (tDir && tl !== null) {
      row.tot = tDir; const t = hs + as;
      row.ou = t === tl ? 'push' : ((t > tl) === (tDir === 'over') ? 'win' : 'loss');
    }
    out.push(row);
  }
  return { season, lean: LEAN, games: out.sort((x, y) => x.week - y.week || x.game_id.localeCompare(y.game_id)) };
}
