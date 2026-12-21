#!/usr/bin/env node
/**
 * NFL Slate — nightly data build
 *
 * Runs in GitHub Actions (.github/workflows/nightly-data.yml). Downloads the heavy
 * nflverse files, computes the rate tables with the SAME code the worker uses
 * (worker/nfl-data-worker.js — one source of truth), and writes small JSON files
 * to data/, which GitHub Pages serves next to index.html.
 *
 * Why: parsing a season of player stats (8+ MB of CSV) exceeds a free-tier
 * Cloudflare Worker's limits. A build machine doesn't care.
 *
 * Zero maintenance:
 *  - Season is worked out from the date (June onward = that year's season).
 *  - Files are only rewritten when their content changes, so quiet days don't commit.
 *  - meta.heartbeat changes monthly, so the offseason still gets one commit a month
 *    and GitHub doesn't disable the schedule for inactivity.
 *
 * Local run:  node scripts/build-data.mjs      (SEASON=2026 to override)
 */
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { parsePbp, matchupRatings, teamInfo, ratingsHistory } from './matchup-ratings.mjs';
import { tagPlays, gameCheck } from './ratings-check.mjs';
import { dfsFile, DFS_COLS } from './dfs-data.mjs';
import { dvpFile } from './dvp-data.mjs';

const ROOT    = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT     = path.join(ROOT, 'data');
const WORKER  = path.join(ROOT, 'worker', 'nfl-data-worker.js');
const WINDOWS = [3, 5, 8];
const WORKER_URL = process.env.WORKER_URL || 'https://nfl-data.billywitchdoctordfs.workers.dev';   // the page's Last 3 / 5 / 8 selector; "Season" uses the season block

const now = new Date();
const SEASON = +(process.env.SEASON ||
  (now.getUTCMonth() + 1 >= 6 ? now.getUTCFullYear() : now.getUTCFullYear() - 1));
const PRIOR = SEASON - 1;

/* Load the worker's own functions without deploying it: strip the module export
   and evaluate the file in a sandbox that has Node's fetch/Response. */
function loadWorker() {
  const src = fs.readFileSync(WORKER, 'utf8')
    .replace(/export\s+default\s*\{/, 'const __default = {')
    + '\n;globalThis.__w = { playerRates, teamRates, getText, parseCSV };';
  const ctx = { fetch, Response, Request, Headers, URL, URLSearchParams, console,
                caches: { default: { match: async () => undefined, put: async () => {} } } };
  vm.createContext(ctx);
  vm.runInContext(src, ctx, { filename: WORKER });
  return ctx.__w;
}
const W = loadWorker();
/* The same CSV is used by several outputs in one run — download it once. */
const _txt = new Map();
const text = f => { if (!_txt.has(f)) _txt.set(f, W.getText(f)); return _txt.get(f); };
const call = async (fn, qs) => {
  const r = await fn(new URL(`https://build.local/x?${qs}`));
  const body = await r.json();
  if (r.status !== 200) throw new Error(body.error || `status ${r.status}`);
  return body;
};

/** Player rates with every window in one file: players[id].lasts[n]. */
async function playerFile(season, windows) {
  const base = await call(W.playerRates, `season=${season}&lastn=${windows[0] || 5}`);
  for (const p of Object.values(base.players)) { p.lasts = {}; delete p.last; delete p.lastn; }
  for (const n of windows) {
    const d = await call(W.playerRates, `season=${season}&lastn=${n}`);
    for (const [id, p] of Object.entries(d.players))
      if (base.players[id]) base.players[id].lasts[n] = p.last;
  }
  delete base.lastn;
  base.windows = windows;
  return base;
}

/** Skill-position roster status for every published week (the page picks the latest ≤ its week). */
async function rosterFile(season) {
  const rows = W.parseCSV(await text(`weekly_rosters/roster_weekly_${season}.csv`))
    .filter(r => /^(QB|RB|WR|TE|FB)$/.test(r.position));
  const weeks = {};
  for (const r of rows) (weeks[r.week] = weeks[r.week] || []).push([r.full_name, r.team, r.position, r.status]);
  for (const k of Object.keys(weeks)) weeks[k].sort((a, b) => (a[1] + a[0]).localeCompare(b[1] + b[0]));
  return { season, weeks };
}

/** Week-by-week team totals for the game page charts: what each team did, and what
    its opponent did against it (= what its defense allowed). Regular season only. */
async function teamWeeksFile(season) {
  const rows = W.parseCSV(await text(`stats_team/stats_team_week_${season}.csv`)).filter(r => r.season_type === 'REG');
  const games = W.parseCSV(await text('schedules/games.csv')).filter(g => g.season === String(season) && g.game_type === 'REG');
  const pts = new Map();                                   // `${week}|${team}` -> [scored, allowed]
  for (const g of games) {
    if (g.home_score === '' || g.away_score === '') continue;
    pts.set(`${g.week}|${g.home_team}`, [+g.home_score, +g.away_score]);
    pts.set(`${g.week}|${g.away_team}`, [+g.away_score, +g.home_score]);
  }
  const by = new Map(rows.map(r => [`${r.week}|${r.team}`, r]));
  const teams = {}, sums = { rush:0, pass:0, pts:0, n:0 };
  for (const r of rows) {
    const o = by.get(`${r.week}|${r.opponent_team}`), p = pts.get(`${r.week}|${r.team}`) || [null, null];
    const e = { w:+r.week, opp:r.opponent_team, rush:+r.rushing_yards || 0, pass:+r.passing_yards || 0, pts:p[0],
                rush_a: o ? (+o.rushing_yards || 0) : null, pass_a: o ? (+o.passing_yards || 0) : null, pts_a:p[1] };
    (teams[r.team] = teams[r.team] || []).push(e);
    sums.rush += e.rush; sums.pass += e.pass; sums.n++; if (e.pts !== null) sums.pts += e.pts;
  }
  for (const t of Object.values(teams)) t.sort((a, b) => a.w - b.w);
  const scored = Object.values(teams).flat().filter(e => e.pts !== null).length;
  const league = sums.n ? { rush:+(sums.rush/sums.n).toFixed(1), pass:+(sums.pass/sums.n).toFixed(1),
                            pts: scored ? +(sums.pts/scored).toFixed(1) : null } : null;
  return { season, league, teams };
}

/** Each player's usual snap share, offense and defense — decides which injuries are
    "notable" on the game page. This season's average where he's played; last
    season's otherwise (a starter hurt in the preseason still counts). */
async function snapsFile(season, prior) {
  const agg = (rows) => {
    const m = new Map();
    for (const r of rows) {
      if (r.game_type && r.game_type !== 'REG') continue;
      const k = `${r.player}|${r.team}`, e = m.get(k) || { off:0, def:0, g:0, pos:r.position };
      e.off += +r.offense_pct || 0; e.def += +r.defense_pct || 0; e.g++; m.set(k, e);
    }
    return m;
  };
  let cur = new Map();
  try { cur = agg(W.parseCSV(await text(`snap_counts/snap_counts_${season}.csv`))); } catch (e) { if (!/404/.test(e.message)) throw e; }
  const prev = agg(W.parseCSV(await text(`snap_counts/snap_counts_${prior}.csv`)));
  const r2 = v => +v.toFixed(2);
  const players = {}, priorByName = {};
  for (const [k, e] of cur) players[k] = [e.pos, r2(e.off/e.g), r2(e.def/e.g), e.g];
  for (const [k, e] of prev) {                          // by name only: he may have changed teams
    const name = k.slice(0, k.lastIndexOf('|'));
    const x = [e.pos, r2(e.off/e.g), r2(e.def/e.g), e.g];
    if (!priorByName[name] || e.g > priorByName[name][3]) priorByName[name] = x;
  }
  return { season, prior, players, prior_by_name: priorByName };
}

/* ---- Result tracking ------------------------------------------------------
   The worker logs every board play (line, price, model %, fair %, time) and keeps
   updating its closing price until kickoff. Here each play in a finished game is
   graded from nflverse stats:
     win / loss / push   stat vs line (push = landed exactly on it)
     void                player didn't take an offensive snap
     pending             game not final, or stats not published yet
   CLV = fair probability of the side at close − fair probability when logged, at
   the SAME line. If no book still quoted that line at close, CLV is left blank and
   "beat close" is judged by which way the line moved. */
const STAT_COL = { player_pass_yds:'passing_yards', player_rush_yds:'rushing_yards',
                   player_reception_yds:'receiving_yards', player_receptions:'receptions' };
const normName = s => (s||'').toLowerCase().replace(/[.'`\-]/g,' ').replace(/\s+(jr|sr|ii|iii|iv|v)\s*$/,'').replace(/\s+/g,'');
const payout = a => a > 0 ? a/100 : 100/(-a);          // profit per 1u risked

function gradePlays(plays, statRows, snapRows, games) {
  const final = new Set(games.filter(g => g.home_score !== '' && g.away_score !== '').map(g => g.game_id));
  const statGames = new Set(statRows.map(r => r.game_id));
  const byId = new Map(), byName = new Map();
  for (const r of statRows) {
    byId.set(`${r.game_id}|${r.player_id}`, r);
    byName.set(`${r.game_id}|${normName(r.player_display_name)}`, r);
  }
  const snapped = new Set(snapRows.filter(r => (+r.offense_snaps || 0) > 0).map(r => `${r.game_id}|${normName(r.player)}`));
  return plays.map(p0 => {
    const p = { ...p0 };
    const col = STAT_COL[p.market], gid = p.game_id, nm = normName(p.player);
    p.result = 'pending'; p.stat = null; p.units = null;
    if (col && gid && final.has(gid) && statGames.has(gid)) {
      const row = (p.pid && byId.get(`${gid}|${p.pid}`)) || byName.get(`${gid}|${nm}`);
      if (row) p.stat = +row[col] || 0;
      else if (snapped.has(`${gid}|${nm}`)) p.stat = 0;          // played, recorded nothing
      if (p.stat === null) { p.result = 'void'; p.units = 0; }
      else {
        const over = p.stat > p.line, under = p.stat < p.line;
        p.result = p.stat === p.line ? 'push' : (p.dir === 'over' ? over : under) ? 'win' : 'loss';
        p.units = p.result === 'win' ? +payout(p.price).toFixed(3) : p.result === 'loss' ? -1 : 0;
      }
    }
    const c = p.close || {};
    p.clv = (c.line === p.line && c.fair !== null && c.fair !== undefined && p.fair !== null && p.fair !== undefined)
      ? +((c.fair - p.fair) * 100).toFixed(2) : null;
    // Line moved away: the over is "better" if the line went up past where you took it.
    p.line_move = (c.line !== undefined && c.line !== null) ? +(c.line - p.line).toFixed(1) : 0;
    p.beat_close = p.clv !== null ? (p.clv > 0 ? true : p.clv < 0 ? false : null)
                 : p.line_move ? (p.dir === 'over' ? p.line_move > 0 : p.line_move < 0) : null;
    return p;
  });
}

async function resultsFile(season) {
  const r = await fetch(`${WORKER_URL}/plays?season=${season}`);
  if (!r.ok) throw new Error(`worker /plays ${r.status}`);
  const { plays = [] } = await r.json();
  if (!plays.length) return { season, plays:[] };
  let stats = [], snaps = [];
  try { stats = W.parseCSV(await text(`stats_player/stats_player_week_${season}.csv`)).filter(r => r.season_type === 'REG' || r.season_type === 'POST'); }
  catch (e) { if (!/404/.test(e.message)) throw e; }
  try { snaps = W.parseCSV(await text(`snap_counts/snap_counts_${season}.csv`)); }
  catch (e) { if (!/404/.test(e.message)) throw e; }
  const games = W.parseCSV(await text('schedules/games.csv')).filter(g => g.season === String(season));
  let graded = gradePlays(plays, stats, snaps, games);
  // "Is it helping?": tag each play with what the Team Ratings said that week.
  if (_hist) graded = tagPlays(graded, _hist, stats);
  graded = graded.sort((a, b) => (a.week - b.week) || String(a.commence).localeCompare(String(b.commence)) || a.player.localeCompare(b.player));
  return { season, plays: graded };
}

/** Opponent-adjusted run/pass ratings from play-by-play (display only — see matchup-ratings.mjs).
    The gzipped CSV is ~5x smaller to download. PBP_FILE=path.csv.gz uses a local copy. */
async function matchupFile(season) {
  let buf;
  if (process.env.PBP_FILE) buf = fs.readFileSync(process.env.PBP_FILE);
  else {
    const r = await fetch(`https://github.com/nflverse/nflverse-data/releases/download/pbp/play_by_play_${season}.csv.gz`,
                          { headers: { 'User-Agent': 'nfl-slate-build' } });
    if (!r.ok) throw new Error(`upstream ${r.status} for play_by_play_${season}.csv.gz`);
    buf = Buffer.from(await r.arrayBuffer());
  }
  const rows = parsePbp(zlib.gunzipSync(buf).toString('utf8'));
  _pbp = rows;                                    // reused by the ratings history below
  const out = matchupRatings(rows, season);
  // Names, colours and logo links for the Team Ratings tab. Cosmetic: a failure here
  // never costs the ratings themselves — the page falls back to plain abbreviations.
  try { out.team_info = teamInfo(W.parseCSV(await text('teams/teams_colors_logos.csv')), new Set(Object.keys(out.teams))); }
  catch (e) { console.log('  (team colours/logos skipped: ' + e.message + ')'); }
  return out;
}

let _pbp = null, _hist = null;
/** Ratings as they stood going into each week (see ratingsHistory). Feeds the play tags and game check. */
async function historyFile(season) {
  if (!_pbp) throw new Error('play-by-play not loaded (matchup ratings failed)');
  return (_hist = ratingsHistory(_pbp, season));
}
/** Game-level test: tile leans vs nflverse's closing spread and total. */
async function checkFile(season) {
  if (!_hist) throw new Error('ratings history not built');
  return gameCheck(W.parseCSV(await text('schedules/games.csv')), _hist, season);
}

/** Touchdown, interception and DraftKings-points inputs for the DFS tab (see dfs-data.mjs). */
async function dfsJob(season) {
  const [players, teams, games] = await Promise.all([
    text(`stats_player/stats_player_week_${season}.csv`), text(`stats_team/stats_team_week_${season}.csv`), text('schedules/games.csv')]);
  const r = await fetch(`https://github.com/nflverse/nflverse-data/releases/download/pbp/play_by_play_${season}.csv.gz`,
                        { headers: { 'User-Agent': 'nfl-slate-build' } });
  if (!r.ok) throw new Error(`upstream ${r.status} for play_by_play_${season}.csv.gz`);
  const pbp = parsePbp(zlib.gunzipSync(Buffer.from(await r.arrayBuffer())).toString('utf8'), DFS_COLS);
  return dfsFile({ season, pbp, players: W.parseCSV(players), teams: W.parseCSV(teams), games: W.parseCSV(games) });
}

/** DFS Matchups tab: every team-game's DraftKings points by role (see dvp-data.mjs). No play-by-play needed. */
async function dvpJob(season) {
  const [players, teams, games] = await Promise.all([
    text(`stats_player/stats_player_week_${season}.csv`), text(`stats_team/stats_team_week_${season}.csv`), text('schedules/games.csv')]);
  return dvpFile({ season, players: W.parseCSV(players), teams: W.parseCSV(teams), games: W.parseCSV(games) });
}

/** Per-game stat lines for the prop panel's "last games vs today's line" chart.
    Skill players only. Current season in full, plus last season's final 8 games so
    the chart isn't empty in September. Row: [season, week, opponent, pass yds, rush yds, rec yds, receptions]. */
const GL_POS = new Set(['QB', 'RB', 'WR', 'TE', 'FB']);
async function gamelogFile(season, prior) {
  const out = {};
  for (const [s, keep] of [[prior, 8], [season, 99]]) {
    let rows;
    try { rows = W.parseCSV(await text(`stats_player/stats_player_week_${s}.csv`)); }
    catch (e) { if (/404/.test(e.message) && s === season) continue; throw e; }
    const by = new Map();
    for (const r of rows) {
      if (!GL_POS.has(r.position) || !r.player_id) continue;
      if (r.season_type !== 'REG' && r.season_type !== 'POST') continue;
      const n = v => Math.round(+v || 0);
      const row = [s, +r.week, r.opponent_team || '', n(r.passing_yards), n(r.rushing_yards), n(r.receiving_yards), n(r.receptions)];
      if (!by.has(r.player_id)) by.set(r.player_id, []);
      by.get(r.player_id).push(row);
    }
    for (const [id, list] of by) {
      list.sort((a, b) => a[1] - b[1]);
      (out[id] = out[id] || []).push(...list.slice(-keep));
    }
  }
  return { season, cols: ['season', 'week', 'opp', 'pass_yds', 'rush_yds', 'rec_yds', 'rec'],
           players: Object.fromEntries(Object.keys(out).sort().map(k => [k, out[k]])) };
}

async function statsThroughWeek(season) {
  const rows = W.parseCSV(await text(`stats_team/stats_team_week_${season}.csv`));
  return rows.filter(r => r.season_type === 'REG').reduce((m, r) => Math.max(m, +r.week || 0), 0);
}

/* Write only on change, so an unchanged day produces no commit. */
fs.mkdirSync(OUT, { recursive: true });
const changed = [];
function put(name, obj) {
  const f = path.join(OUT, name), s = JSON.stringify(obj);
  if (fs.existsSync(f) && fs.readFileSync(f, 'utf8') === s) return;
  fs.writeFileSync(f, s);
  changed.push(name);
}

const files = [], errors = [];
async function job(name, fn) {
  try { put(name, await fn()); files.push(name); console.log('ok   ' + name); }
  catch (e) {
    // Current-season files legitimately don't exist yet in the summer.
    const expected = /upstream 404/.test(e.message);
    (expected ? console.log : console.error)((expected ? 'skip ' : 'FAIL ') + name + ' — ' + e.message);
    if (!expected) errors.push(`${name}: ${e.message}`);
    if (fs.existsSync(path.join(OUT, name))) files.push(name);   // keep serving the last good copy
  }
}

// Last season is final but cheap to rebuild — rebuilding means any logic change in
// the worker flows into the priors automatically. Unchanged output = no commit.
await job(`player-rates-${PRIOR}.json`, async () => {
  const d = await playerFile(PRIOR, []);
  for (const p of Object.values(d.players)) { delete p.lasts; delete p.snap_drift; }
  return d;
});
await job(`team-rates-${PRIOR}.json`,   () => call(W.teamRates, `season=${PRIOR}`));
await job(`player-rates-${SEASON}.json`, () => playerFile(SEASON, WINDOWS));
await job(`team-rates-${SEASON}.json`,  () => call(W.teamRates, `season=${SEASON}`));
await job(`roster-${SEASON}.json`,      () => rosterFile(SEASON));
await job(`team-weeks-${PRIOR}.json`,  () => teamWeeksFile(PRIOR));
await job(`team-weeks-${SEASON}.json`, () => teamWeeksFile(SEASON));
await job(`snaps-${SEASON}.json`,      () => snapsFile(SEASON, PRIOR));
await job(`gamelog-${SEASON}.json`,    () => gamelogFile(SEASON, PRIOR));
await job(`matchup-ratings-${SEASON}.json`, () => matchupFile(SEASON));
await job(`ratings-history-${SEASON}.json`, () => historyFile(SEASON));
await job(`ratings-check-${SEASON}.json`, () => checkFile(SEASON));
// Last season is final: build its DFS file once, then leave it alone (saves a 20 MB download a night).
if (fs.existsSync(path.join(OUT, `dfs-${PRIOR}.json`))) files.push(`dfs-${PRIOR}.json`);
else await job(`dfs-${PRIOR}.json`, () => dfsJob(PRIOR));
await job(`dfs-${SEASON}.json`, () => dfsJob(SEASON));
await job(`dvp-${PRIOR}.json`, () => dvpJob(PRIOR));      // cheap (no play-by-play), so rebuilt like the other priors
await job(`dvp-${SEASON}.json`, () => dvpJob(SEASON));
// Grading depends on the worker being up. A worker hiccup must never block the
// rate tables from committing, so its failure is logged, not fatal.
{ const n = errors.length;
  await job(`results-${SEASON}.json`, () => resultsFile(SEASON));
  if (errors.length > n) console.error('  (results failure is non-fatal: ' + errors.splice(n).join('; ') + ')'); }

let through = null;
try { through = await statsThroughWeek(SEASON); } catch (e) { /* offseason */ }

const metaPath = path.join(OUT, 'meta.json');
const old = fs.existsSync(metaPath) ? JSON.parse(fs.readFileSync(metaPath, 'utf8')) : {};
const meta = {
  season: SEASON, prior_season: PRIOR, windows: WINDOWS,
  stats_through_week: through, files: files.sort(),
  heartbeat: now.toISOString().slice(0, 7),   // YYYY-MM: one offseason commit a month keeps the schedule alive
  generated: old.generated || null,
};
const same = JSON.stringify({ ...old, generated: null }) === JSON.stringify({ ...meta, generated: null });
if (changed.length || !same) meta.generated = now.toISOString();
put('meta.json', meta);

console.log(`\nseason ${SEASON} (prior ${PRIOR}) · stats through week ${through} · changed: ${changed.join(', ') || 'nothing'}`);
if (errors.length) { console.error('\nFailures:\n  ' + errors.join('\n  ')); process.exit(1); }
