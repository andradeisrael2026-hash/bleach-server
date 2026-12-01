// Rivales personales de Bleach: Soul Warriors.
// Lógica pura: no abre sockets. Se guarda dentro del mismo ranking.json (persistencia existente).
// Solo se registra un enfrentamiento cuando la partida ya quedó CONTADA por la clasificación,
// es decir, cuando los dos jugadores informaron resultados opuestos. Por eso las desconexiones
// nunca crean rivalidades ni victorias.
//
// Identidad de cada jugador (string estable):
//   "a:<accountId>"  si tiene sesión de cuenta activa (la rivalidad sigue al jugador entre teléfonos)
//   "d:<pid>"        si no tiene cuenta (ID de dispositivo)

const crypto = require("crypto");

const DAY = 24 * 60 * 60 * 1000;
const REVENGE_YEN = 150;
const MAX_HIST = 50;
const NAME_MAX = 14;
const CHAR_RE = /^[a-z0-9_]{1,30}$/;
const CLAIM_KEEP_MS = 30 * DAY;

function dayKey(now) {
  return String(Math.floor(now / DAY));
}

function pairKey(a, b) {
  return [a, b].sort().join("|");
}

// Identificador opaco de una rivalidad para el cliente (no expone las identidades de los dos jugadores).
function rivalId(pk) {
  return crypto.createHash("sha256").update(pk).digest("hex").slice(0, 16);
}

function cleanName(name) {
  const s = String(name || "").replace(/[\u0000-\u001f<>]/g, "").trim().slice(0, NAME_MAX);
  return s || "Jugador";
}

function cleanChar(c) {
  return typeof c === "string" && CHAR_RE.test(c) ? c : "";
}

function ensureStores(store) {
  if (!store.rivals || typeof store.rivals !== "object") store.rivals = {};
  if (!store.revenge || typeof store.revenge !== "object") store.revenge = {};
}

// Registra un enfrentamiento contado. A y B: { id, name, char, won }.
// Devuelve { status: "recorded", revenge: null | { key, amount, grantKey } }.
function record(store, { now, A, B }) {
  ensureStores(store);
  if (!A || !B || !A.id || !B.id || A.id === B.id) return { status: "invalid" };
  const winner = A.won ? A : B;
  const loser = A.won ? B : A;
  const pk = pairKey(A.id, B.id);
  const e = store.rivals[pk] || (store.rivals[pk] = {
    ids: [A.id, B.id].sort(), names: {}, w: {}, l: {}, lastChar: {}, lastWinner: "", last: 0, hist: []
  });

  // Revancha: el ganador de ahora perdió el enfrentamiento anterior contra este mismo rival.
  const isRevenge = !!e.lastWinner && e.lastWinner === loser.id;

  e.names[A.id] = cleanName(A.name);
  e.names[B.id] = cleanName(B.name);
  e.w[winner.id] = (e.w[winner.id] || 0) + 1;
  e.l[loser.id] = (e.l[loser.id] || 0) + 1;
  const ca = cleanChar(A.char), cb = cleanChar(B.char);
  if (ca) e.lastChar[A.id] = ca;
  if (cb) e.lastChar[B.id] = cb;
  e.lastWinner = winner.id;
  e.last = now;
  e.hist.push({ t: now, winner: winner.id, chars: { [A.id]: ca, [B.id]: cb } });
  if (e.hist.length > MAX_HIST) e.hist = e.hist.slice(-MAX_HIST);

  let revenge = null;
  if (isRevenge) {
    // Una sola recompensa por rival y por día: la clave incluye el día, el par y el ganador.
    const key = "rv_" + rivalId(pk) + "_" + dayKey(now) + "_" + rivalId(winner.id);
    if (!store.revenge[key]) {
      store.revenge[key] = { winner: winner.id, pk, at: now, amount: REVENGE_YEN, claimed: false };
      revenge = { key, amount: REVENGE_YEN, grantKey: key.slice(0, 60) };
    }
  }
  return { status: "recorded", revenge, pk };
}

// Reclamo de la recompensa de revancha: solo el ganador original, una sola vez.
function claimRevenge(store, { key, identity, now }) {
  ensureStores(store);
  const r = typeof key === "string" ? store.revenge[key] : null;
  if (!r) return { status: "no_valid" };
  if (r.winner !== identity) return { status: "forbidden" };
  if (r.claimed) return { status: "already" };
  r.claimed = true;
  r.claimedAt = now;
  return { status: "ok", amount: r.amount, grantKey: key.slice(0, 60) };
}

// Limpia reclamos antiguos para que el archivo no crezca sin límite.
function prune(store, now) {
  ensureStores(store);
  for (const k of Object.keys(store.revenge)) {
    const r = store.revenge[k];
    if (r.claimed && now - (r.claimedAt || r.at) > CLAIM_KEEP_MS) delete store.revenge[k];
  }
}

// Vista para un jugador: todas sus rivalidades, con sus propias estadísticas.
function view(store, { identity, now }) {
  ensureStores(store);
  const rows = [];
  for (const pk of Object.keys(store.rivals)) {
    const e = store.rivals[pk];
    if (!e.ids.includes(identity)) continue;
    const opp = e.ids[0] === identity ? e.ids[1] : e.ids[0];
    const mine = e.w[identity] || 0, theirs = e.l[identity] || 0;
    const status = mine > theirs ? "Vas ganando" : mine < theirs ? "Te lleva ventaja" : "Igualados";
    // Revancha ganada y aún no reclamada (puede ser de otro día: se guarda hasta reclamarla)
    let pendingRevenge = null;
    for (const k of Object.keys(store.revenge)) {
      const r = store.revenge[k];
      if (r.pk === pk && r.winner === identity && !r.claimed) {
        pendingRevenge = { key: k, amount: r.amount, grantKey: k.slice(0, 60) };
      }
    }
    rows.push({
      id: rivalId(pk),
      name: e.names[opp] || "Jugador",
      rivalChar: e.lastChar[opp] || "",
      myChar: e.lastChar[identity] || "",
      wins: mine,
      losses: theirs,
      total: mine + theirs,
      last: e.last,
      status: status,
      lastWinnerIsMe: e.lastWinner === identity,
      pendingRevenge: pendingRevenge,
      history: e.hist.slice().reverse().map(h => ({
        t: h.t,
        winner: h.winner === identity ? "me" : "rival",
        myChar: h.chars[identity] || "",
        rivalChar: h.chars[opp] || ""
      }))
    });
  }
  rows.sort((a, b) => b.last - a.last);
  return { rivals: rows };
}

// Busca una rivalidad por su id opaco (solo si pertenece al jugador).
function findByRivalId(store, rid, identity) {
  ensureStores(store);
  for (const pk of Object.keys(store.rivals)) {
    if (rivalId(pk) === rid && store.rivals[pk].ids.includes(identity)) return pk;
  }
  return null;
}

module.exports = { REVENGE_YEN, MAX_HIST, pairKey, rivalId, record, claimRevenge, prune, view, findByRivalId, cleanName, dayKey };
