// Clasificación online de Bleach: Soul Warriors (v8.66).
// Lógica pura: no abre sockets. El servidor le pasa mensajes y guarda el estado en disco.

const fs = require("fs");
const path = require("path");

const DAY = 24 * 60 * 60 * 1000;
const SEASON_LEN = 30 * DAY;
const SEASON_EPOCH = Date.UTC(2026, 10, 28); // temporada 1 empieza el 28 de noviembre de 2026
const PTS_WIN = 25;
const PTS_LOSS = -10;
const MIN_GAMES_PRIZE = 3;
const PRIZES = [1000, 600, 300];
const MAX_GAMES_PER_DAY = 20;
const MAX_PAIR_PER_DAY = 3;
const PENDING_TTL = 10 * 60 * 1000;
const NAME_MAX = 14;

function seasonOf(now) {
  const n = Math.floor((now - SEASON_EPOCH) / SEASON_LEN);
  return Math.max(1, n + 1);
}
function seasonBounds(id) {
  const start = SEASON_EPOCH + (id - 1) * SEASON_LEN;
  return { id, start, end: start + SEASON_LEN };
}

function emptyStore() {
  return { seasons: {}, claimed: {}, daily: {}, pending: {}, rivals: {}, revenge: {} };
}

// Carga y guarda de forma atómica (escribe a .tmp y renombra).
function load(file) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    return Object.assign(emptyStore(), raw);
  } catch {
    return emptyStore();
  }
}
function save(file, store) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(store));
  fs.renameSync(tmp, file);
}

function cleanName(name) {
  const s = String(name || "").replace(/[\u0000-\u001f<>]/g, "").trim().slice(0, NAME_MAX);
  return s || "Jugador";
}

function seasonTable(store, id) {
  if (!store.seasons[id]) store.seasons[id] = { players: {} };
  return store.seasons[id].players;
}

function ensurePlayer(table, pid, name) {
  if (!table[pid]) table[pid] = { name: cleanName(name), pts: 0, w: 0, l: 0 };
  else if (name) table[pid].name = cleanName(name);
  return table[pid];
}

function dayKey(now) {
  return String(Math.floor(now / DAY));
}

function dailyCount(store, now, key) {
  const d = store.daily[dayKey(now)] || {};
  return d[key] || 0;
}
function bumpDaily(store, now, key) {
  const dk = dayKey(now);
  // Limpia días anteriores para no crecer sin límite.
  for (const k of Object.keys(store.daily)) if (k !== dk) delete store.daily[k];
  store.daily[dk] = store.daily[dk] || {};
  store.daily[dk][key] = (store.daily[dk][key] || 0) + 1;
}

// Informe de un jugador sobre su combate. matchKey identifica el combate (lo da el servidor).
// Un resultado cuenta solo cuando el rival informa lo contrario.
// Devuelve { status: "pending" | "counted" | "conflict" | "limit" | "invalid", ... }
function report(store, { matchKey, pid, name, oppId, won, now, char, ident }) {
  if (!matchKey || !pid || !oppId || pid === oppId || typeof won !== "boolean") {
    return { status: "invalid" };
  }
  pruneTemp(store, now);
  const pairKey = [pid, oppId].sort().join("|");
  if (dailyCount(store, now, pid) >= MAX_GAMES_PER_DAY) return { status: "limit" };
  if (dailyCount(store, now, "pair:" + pairKey) >= MAX_PAIR_PER_DAY) return { status: "limit" };

  const entry = store.pending[matchKey] || (store.pending[matchKey] = { at: now, reports: {} });
  entry.reports[pid] = { oppId, won, name, at: now, char: char || "", ident: ident || "" };
  const mine = entry.reports[pid];
  const theirs = entry.reports[oppId];
  if (!theirs) return { status: "pending" };

  delete store.pending[matchKey];
  if (theirs.oppId !== pid || theirs.won === won) return { status: "conflict" };

  const winner = won ? pid : oppId;
  const loser = won ? oppId : pid;
  const wName = won ? mine.name : theirs.name;
  const lName = won ? theirs.name : mine.name;
  const season = seasonOf(now);
  const table = seasonTable(store, season);
  const w = ensurePlayer(table, winner, wName);
  const l = ensurePlayer(table, loser, lName);
  w.pts += PTS_WIN; w.w += 1;
  l.pts = Math.max(0, l.pts + PTS_LOSS); l.l += 1;
  bumpDaily(store, now, pid);
  bumpDaily(store, now, oppId);
  bumpDaily(store, now, "pair:" + pairKey);
  return { status: "counted", season, winner, loser, reports: { [pid]: mine, [oppId]: theirs } };
}

function pruneTemp(store, now) {
  for (const k of Object.keys(store.pending)) {
    if (now - store.pending[k].at > PENDING_TTL) delete store.pending[k];
  }
}

// Tabla ordenada: puntos, luego victorias (más), luego partidas (menos), luego nombre.
function standings(store, id) {
  const table = (store.seasons[id] && store.seasons[id].players) || {};
  return Object.keys(table)
    .map(pid => ({ pid, ...table[pid], games: table[pid].w + table[pid].l }))
    .sort((a, b) => b.pts - a.pts || b.w - a.w || a.games - b.games || a.name.localeCompare(b.name));
}

// Premios de una temporada ya terminada: top 3 con mínimo de partidas.
function prizeList(store, id) {
  return standings(store, id)
    .filter(p => p.games >= MIN_GAMES_PRIZE)
    .slice(0, 3)
    .map((p, i) => ({ pid: p.pid, place: i + 1, amount: PRIZES[i] }));
}

// Reclamo: solo premios de temporadas cerradas, una vez por jugador y temporada.
function claim(store, { pid, season, now }) {
  const cur = seasonOf(now);
  if (season >= cur) return { status: "not_ended" };
  const key = pid + "|" + season;
  if (store.claimed[key]) return { status: "already" };
  const prize = prizeList(store, season).find(p => p.pid === pid);
  if (!prize) return { status: "no_prize" };
  store.claimed[key] = { at: now, amount: prize.amount };
  return { status: "ok", amount: prize.amount, place: prize.place };
}

// Vista para un jugador: su puesto y el top 10 de la temporada actual.
function view(store, { pid, now }) {
  const cur = seasonOf(now);
  const rows = standings(store, cur);
  const idx = rows.findIndex(r => r.pid === pid);
  const me = idx >= 0 ? rows[idx] : null;
  const prev = cur > 1 ? cur - 1 : null;
  const prevPrize = prev ? prizeList(store, prev) : [];
  const mine = prev ? prevPrize.find(p => p.pid === pid) : null;
  return {
    season: cur,
    bounds: seasonBounds(cur),
    me: me ? { rank: idx + 1, pts: me.pts, w: me.w, l: me.l, name: me.name } : null,
    top: rows.slice(0, 10).map((r, i) => ({ rank: i + 1, name: r.name, pts: r.pts, w: r.w, l: r.l })),
    prev: prev ? {
      season: prev,
      claimable: !!mine && !store.claimed[pid + "|" + prev],
      amount: mine ? mine.amount : 0,
      place: mine ? mine.place : 0
    } : null
  };
}

module.exports = {
  PTS_WIN, PTS_LOSS, MIN_GAMES_PRIZE, PRIZES, MAX_GAMES_PER_DAY, MAX_PAIR_PER_DAY,
  seasonOf, seasonBounds, emptyStore, load, save, report, standings, prizeList, claim, view, cleanName
};
