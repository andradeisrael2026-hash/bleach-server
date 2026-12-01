// Códigos de canje. Lógica pura: server.js le pasa el código y la cuenta.
// - Solo se guarda el hash (scrypt con sal) de cada código, nunca el texto. El cliente no recibe nada de esto.
// - Cada cuenta puede canjear cada código una sola vez. El canje queda guardado en la cuenta (accounts.js).
// - Los intentos fallidos se limitan por cuenta, igual que los inicios de sesión.
// - Un canje incorrecto no cambia ningún progreso.

const crypto = require("crypto");

// Recompensas de cada código. El título "titulo_admin" se muestra como ADMIN en el perfil.
// storyAll: desbloquea todos los capítulos del modo historia, incluidos los que se añadan después.
const CODES = [
  {
    id: "admin2026",
    salt: "6bdc7fae449508238765108c155e4783",
    hash: "eec51e83da8d8de35b6ac53b2ea484c695aa70495f87efaf82effea255bc0fa8",
    perks: { titles: ["titulo_admin"], storyAll: true }
  }
];

const MAX_INPUT = 64;
const MAX_FAILS = 5;
const LOCK_MS = 15 * 60 * 1000;
const fails = {};   // accountId -> { n, until } (solo en memoria)

function normalize(code) { return String(code).trim().toUpperCase(); }

function hashOf(code, salt) { return crypto.scryptSync(normalize(code), salt, 32).toString("hex"); }

// Devuelve la definición del código si el texto coincide, o null.
function findCode(input) {
  for (const c of CODES) {
    const h = hashOf(input, c.salt);
    if (h.length === c.hash.length && crypto.timingSafeEqual(Buffer.from(h, "hex"), Buffer.from(c.hash, "hex"))) return c;
  }
  return null;
}

// Recompensas totales de una cuenta según los códigos que ya canjeó.
function perksOf(codeIds) {
  const out = { titles: [], storyAll: false };
  for (const c of CODES) {
    if (codeIds.indexOf(c.id) < 0) continue;
    c.perks.titles.forEach(t => { if (out.titles.indexOf(t) < 0) out.titles.push(t); });
    if (c.perks.storyAll) out.storyAll = true;
  }
  return out;
}

// accounts: el módulo de cuentas. Devuelve { ok, codeId, perks } o { ok:false, reason }.
function redeem(accounts, accountId, input, now) {
  if (!accountId) return { ok: false, reason: "sin_cuenta" };
  if (typeof input !== "string" || input.length === 0 || input.length > MAX_INPUT) return { ok: false, reason: "codigo_incorrecto" };

  let f = fails[accountId] || { n: 0, until: 0 };
  if (f.until && f.until <= now) f = { n: 0, until: 0 };
  if (f.until > now) return { ok: false, reason: "demasiados_intentos", until: f.until };

  const c = findCode(input);
  if (!c) {
    f.n += 1;
    if (f.n >= MAX_FAILS) { f = { n: 0, until: now + LOCK_MS }; }
    fails[accountId] = f;
    return { ok: false, reason: "codigo_incorrecto" };
  }
  delete fails[accountId];

  const r = accounts.markRedeemed(accountId, c.id, now);
  if (!r.ok) return { ok: false, reason: r.reason };
  return { ok: true, codeId: c.id, perks: perksOf(accounts.redeemedOf(accountId)) };
}

module.exports = { redeem, perksOf, findCode, normalize, CODES, MAX_FAILS, LOCK_MS };
