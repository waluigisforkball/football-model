/**
 * DFS Matchups tab: every team-game's DraftKings points by ROLE (data/dvp-<season>.json).
 *
 * Roles are set game by game by who got the work, not by depth chart:
 *   QB  = most pass attempts that game
 *   RB1/RB2 = most carries + targets (FB counts as RB)
 *   WR1/WR2/WR3 = most targets (receiving yards break ties)
 *   TE1 = most targets
 *   DST = the team's own defense; K = its kickers combined
 * A role nobody filled that game (no second back got a touch) scores 0.
 *
 * Read a row from both sides: the offense scored these points, and the opponent's
 * defense gave them up. The page does the windows, averages and opponent adjustment.
 */
import { dkPoints, dkKicker, dkDefense } from './dfs-data.mjs';

const f0 = v => { const n = parseFloat(v); return Number.isFinite(n) ? n : 0; };
const r1 = v => Math.round(v*10)/10;
export const DVP_ROLES = ['QB', 'RB1', 'RB2', 'WR1', 'WR2', 'WR3', 'TE1', 'DST', 'K'];

export function dvpFile({ season, players, teams, games }) {
  const REG = r => r.season_type === 'REG', tg = new Map();
  const get = (w, t, opp) => { const k = `${w}|${t}`; let e = tg.get(k);
    if (!e) tg.set(k, e = { w:+w, t, opp, QB:[], RB:[], WR:[], TE:[], k:0, dst:0 }); if (!e.opp && opp) e.opp = opp; return e; };
  for (const r of players.filter(REG)) {
    if (!r.team || !r.week) continue;
    const e = get(r.week, r.team, r.opponent_team);
    if (r.position === 'K') { e.k += dkKicker(r); continue; }
    const pos = r.position === 'FB' ? 'RB' : r.position;
    if (!e[pos]) continue;
    const w = pos === 'QB' ? f0(r.attempts) + 0.1*f0(r.carries) : pos === 'RB' ? f0(r.carries) + f0(r.targets) : f0(r.targets) + f0(r.receiving_yards)/1000;
    e[pos].push({ id:r.player_id, n:r.player_display_name, w, pts:dkPoints(r) });
  }
  const score = new Map();
  for (const g of games) {
    if (g.season !== String(season) || g.game_type !== 'REG' || g.home_score === '' || g.away_score === '') continue;
    score.set(`${g.week}|${g.home_team}`, +g.away_score); score.set(`${g.week}|${g.away_team}`, +g.home_score);
  }
  const tr = teams.filter(REG), by = new Map(tr.map(r => [`${r.week}|${r.team}`, r]));
  for (const r of tr) { const o = by.get(`${r.week}|${r.opponent_team}`), pa = score.get(`${r.week}|${r.team}`);
    if (o && pa !== undefined) get(r.week, r.team, r.opponent_team).dst = dkDefense(r, o, pa); }

  const rows = [], ids = [];
  for (const e of [...tg.values()].filter(e => e.opp && score.has(`${e.w}|${e.t}`)).sort((a, b) => a.w - b.w || a.t.localeCompare(b.t))) {
    for (const k of ['QB', 'RB', 'WR', 'TE']) e[k].sort((a, b) => b.w - a.w);
    const pick = (k, i) => e[k][i] && e[k][i].w > 0 ? e[k][i] : null;
    const R = [pick('QB', 0), pick('RB', 0), pick('RB', 1), pick('WR', 0), pick('WR', 1), pick('WR', 2), pick('TE', 0)];
    rows.push([e.w, e.t, e.opp, ...R.map(x => x ? r1(x.pts) : 0), r1(e.dst), r1(e.k)]);
    ids.push(R.map(x => x ? x.id : ''));
  }
  const names = {};
  for (const e of tg.values()) for (const k of ['QB', 'RB', 'WR', 'TE']) for (const x of e[k]) names[x.id] = x.n;
  const used = new Set(ids.flat().filter(Boolean));
  return { season, roles:DVP_ROLES, cols:['week', 'team', 'opp', ...DVP_ROLES], rows, ids,
           names:Object.fromEntries([...used].sort().map(id => [id, names[id]])) };
}
