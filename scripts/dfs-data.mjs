/**
 * DFS tab inputs the rate tables don't carry: touchdown chances, interceptions,
 * turnovers forced, and DraftKings points per game. One file per season
 * (data/dfs-<season>.json); the page does the projecting.
 *
 * Touchdowns: a raw TD count is mostly luck over half a season, so each carry and
 * target is also given the league's scoring rate from that spot on the field
 * ("expected TDs", xr / xc). The page leans on those more than on the TDs scored.
 */
const f0 = v => { const n = parseFloat(v); return Number.isFinite(n) ? n : 0; };
const r3 = v => +v.toFixed(3);
const one = v => v === '1' || v === '1.0' || v === 'TRUE' || v === 'true';

export const DFS_COLS = ['season_type', 'play_type', 'rusher_player_id', 'receiver_player_id', 'yardline_100',
                         'air_yards', 'rush_touchdown', 'pass_touchdown', 'two_point_attempt', 'qb_kneel', 'week'];

/** DraftKings points for one offensive player-week. */
export function dkPoints(r) {
  const py = f0(r.passing_yards), ry = f0(r.rushing_yards), cy = f0(r.receiving_yards);
  return py*0.04 + 4*f0(r.passing_tds) - f0(r.passing_interceptions) + (py >= 300 ? 3 : 0)
    + ry*0.1 + 6*f0(r.rushing_tds) + (ry >= 100 ? 3 : 0)
    + cy*0.1 + 6*f0(r.receiving_tds) + f0(r.receptions) + (cy >= 100 ? 3 : 0)
    + 6*(f0(r.special_teams_tds) + f0(r.fumble_recovery_tds)) - f0(r.fumbles_lost_total)
    + 2*(f0(r.passing_2pt_conversions) + f0(r.rushing_2pt_conversions) + f0(r.receiving_2pt_conversions));
}
/** Kicker: XP 1, FG under 40 = 3, 40-49 = 4, 50+ = 5. */
export function dkKicker(r) {
  return f0(r.pat_made) + 3*(f0(r.fg_made_0_19) + f0(r.fg_made_20_29) + f0(r.fg_made_30_39))
    + 4*f0(r.fg_made_40_49) + 5*(f0(r.fg_made_50_59) + f0(r.fg_made_60_));
}
/** Team defense from its own team-week row, the opponent's row, and points allowed.
    Points the opponent's DEFENSE scored aren't charged to this one. */
export function dkDefense(r, opp, allowed) {
  const pa = Math.max(0, allowed - 7*f0(opp.def_tds) - 2*f0(opp.def_safeties));
  const tier = pa < 1 ? 10 : pa < 7 ? 7 : pa < 14 ? 4 : pa < 21 ? 1 : pa < 28 ? 0 : pa < 35 ? -1 : -4;
  return f0(r.def_sacks) + 2*f0(r.def_interceptions) + 2*f0(r.fumble_recovery_opp)
    + 6*(f0(r.def_tds) + f0(r.special_teams_tds)) + 2*f0(r.def_safeties)
    + 2*(f0(r.def_punt_blocks) + f0(r.def_pat_blocks) + f0(r.def_fg_blocks)) + tier;
}

const rushBin = y => y <= 1 ? 'a' : y <= 2 ? 'b' : y <= 4 ? 'c' : y <= 7 ? 'd' : y <= 10 ? 'e' : y <= 20 ? 'f' : y <= 40 ? 'g' : 'h';
const recBin = (y, air) => air >= y ? (y <= 10 ? 'Ea' : y <= 20 ? 'Eb' : y <= 35 ? 'Ec' : 'Ed')
                                    : (y <= 5 ? 'a' : y <= 10 ? 'b' : y <= 20 ? 'c' : y <= 40 ? 'd' : 'e');

/** Expected TDs per player: every carry/target worth its league-average chance from that spot. */
export function expectedTDs(pbp) {
  const bins = new Map(), plays = [];
  const see = (k, id, kind, td) => {
    const b = bins.get(k) || [0, 0]; b[0]++; b[1] += td; bins.set(k, b); plays.push([k, id, kind]);
  };
  for (const r of pbp) {
    if (r.season_type !== 'REG' || one(r.two_point_attempt) || r.play_type === 'no_play' || one(r.qb_kneel)) continue;
    const y = f0(r.yardline_100); if (!y) continue;
    if (r.rusher_player_id) see('R' + rushBin(y), r.rusher_player_id, 'xr', one(r.rush_touchdown) ? 1 : 0);
    else if (r.receiver_player_id) see('T' + recBin(y, f0(r.air_yards)), r.receiver_player_id, 'xc', one(r.pass_touchdown) ? 1 : 0);
  }
  const out = new Map();
  for (const [k, id, kind] of plays) {
    const b = bins.get(k), e = out.get(id) || { xr:0, xc:0 };
    e[kind] += b[1] / b[0]; out.set(id, e);
  }
  return out;
}

export function dfsFile({ season, players, teams, games, pbp }) {
  const x = expectedTDs(pbp), P = {}, kickers = {}, T = {}, dst = {};
  const REG = r => r.season_type === 'REG';
  const rows = players.filter(REG).sort((a, b) => a.week - b.week);
  for (const r of rows) {
    if (r.position === 'K') {
      const k = kickers[r.player_id] = kickers[r.player_id] || { n:r.player_display_name, t:r.team, pts:[] };
      k.t = r.team; k.pts.push(dkKicker(r)); continue;
    }
    if (!/^(QB|RB|WR|TE|FB)$/.test(r.position)) continue;
    const p = P[r.player_id] = P[r.player_id] || { n:r.player_display_name, p:r.position, t:r.team,
                                                   c:0, rt:0, g:0, ct:0, a:0, i:0, pts:[] };
    p.t = r.team; p.c += f0(r.carries); p.rt += f0(r.rushing_tds); p.g += f0(r.targets); p.ct += f0(r.receiving_tds);
    p.a += f0(r.attempts); p.i += f0(r.passing_interceptions); p.pts.push(dkPoints(r));
  }
  const squash = p => { const s = p.pts; p.gp = s.length; p.avg = +(s.reduce((a, b) => a + b, 0)/s.length).toFixed(1);
                        p.l5 = s.slice(-5).map(v => +v.toFixed(1)); delete p.pts; };
  for (const [id, p] of Object.entries(P)) { const e = x.get(id) || { xr:0, xc:0 }; p.xr = r3(e.xr); p.xc = r3(e.xc); squash(p); }
  for (const k of Object.values(kickers)) squash(k);

  const score = new Map();
  for (const g of games) {
    if (g.season !== String(season) || g.game_type !== 'REG' || g.home_score === '' || g.away_score === '') continue;
    score.set(`${g.week}|${g.home_team}`, +g.away_score); score.set(`${g.week}|${g.away_team}`, +g.home_score);
  }
  const tr = teams.filter(REG).sort((a, b) => a.week - b.week), by = new Map(tr.map(r => [`${r.week}|${r.team}`, r]));
  for (const r of tr) {
    const t = T[r.team] = T[r.team] || { ptd:0, rtd:0, int:0, att:0, d_int:0, d_att:0 };
    const o = by.get(`${r.week}|${r.opponent_team}`), pa = score.get(`${r.week}|${r.team}`);
    t.ptd += f0(r.passing_tds); t.rtd += f0(r.rushing_tds); t.int += f0(r.passing_interceptions); t.att += f0(r.attempts);
    if (o) { t.d_int += f0(o.passing_interceptions); t.d_att += f0(o.attempts); }
    if (o && pa !== undefined) (dst[r.team] = dst[r.team] || { pts:[] }).pts.push(dkDefense(r, o, pa));
  }
  for (const [t, d] of Object.entries(dst)) { squash(d); T[t].dst = d; }
  return { season, players:P, kickers:Object.values(kickers), teams:T };
}
