// Cuentas de jugador para los jefes mundiales. Lógica pura: el servidor le pasa los mensajes.
// - Contraseñas con scrypt (módulo crypto de Node, sin dependencias externas).
// - Sesiones con token aleatorio y caducidad. El token se guarda en el dispositivo del jugador.
// - Bloqueo temporal tras varios intentos fallidos (contra adivinación de contraseñas).

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const os = require("os");

const USER_RE = /^[A-Za-z0-9_]{3,14}$/;
const SESSION_MS = 30 * 24 * 60 * 60 * 1000;   // 30 días
const MAX_FAILS = 5;
const LOCK_MS = 15 * 60 * 1000;

function hashPassword(password, salt) {
  return crypto.scryptSync(password, salt, 64).toString("hex");
}

function create(opts) {
  opts = opts || {};
  const file = opts.file || null;
  // Respaldo: si la carpeta del proyecto no se puede escribir (p. ej. en un hosting), se usa la carpeta temporal del sistema.
  // El respaldo depende de la ruta principal: cada almacén tiene su propio respaldo y no se mezclan cuentas entre instancias.
  const fallback = opts.fallbackFile !== undefined ? opts.fallbackFile : (file
    ? path.join(os.tmpdir(), "bleach-soul-warriors", crypto.createHash("sha1").update(path.resolve(file)).digest("hex").slice(0, 12), "accounts.json")
    : null);
  const now = opts.now || (() => Date.now());
  let store = { users: {}, sessions: {} };
  function readStore(f) {
    try {
      const raw = JSON.parse(fs.readFileSync(f, "utf8"));
      if (raw && typeof raw === "object" && raw.users && raw.sessions) return raw;
    } catch (e) { /* sin cuentas en esa ruta */ }
    return null;
  }
  if (file) {
    store = readStore(file) || (fallback && fallback !== file ? readStore(fallback) : null) || store;
  }
  const fails = {}; // usuario -> { n, until } (solo en memoria)

  function writeTo(f) {
    fs.mkdirSync(path.dirname(f), { recursive: true });
    const tmp = f + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(store));
    fs.renameSync(tmp, f);
  }
  function save() {
    if (!file) return true;
    // Limpia sesiones caducadas antes de guardar
    const t = now();
    Object.keys(store.sessions).forEach(k => { if (store.sessions[k].exp < t) delete store.sessions[k]; });
    const targets = [file];
    if (fallback && fallback !== file) targets.push(fallback);
    for (const f of targets) {
      try { writeTo(f); return true; }
      catch (e) { console.error("Cuentas: no se pudo guardar en " + f + " (" + (e.code || e.message) + ")"); }
    }
    return false;
  }

  function session(token) {
    if (typeof token !== "string" || token.length !== 64) return null;
    const s = store.sessions[token];
    if (!s || s.exp < now()) return null;
    const u = store.users[s.user];
    if (!u) return null;
    return { id: u.id, name: u.name };
  }

  function newSession(userKey) {
    const token = crypto.randomBytes(32).toString("hex");
    store.sessions[token] = { user: userKey, exp: now() + SESSION_MS };
    return token;
  }

  function register(name, password) {
    if (typeof name !== "string" || !USER_RE.test(name)) return { ok: false, reason: "nombre_no_valido" };
    if (typeof password !== "string" || password.length < 6 || password.length > 100) return { ok: false, reason: "contraseña_no_valida" };
    const key = name.toLowerCase();
    if (store.users[key]) return { ok: false, reason: "nombre_en_uso" };
    const salt = crypto.randomBytes(16).toString("hex");
    const id = "u" + crypto.randomBytes(12).toString("hex");
    store.users[key] = { id, name, salt, hash: hashPassword(password, salt), createdAt: now() };
    const token = newSession(key);
    if (!save()) { delete store.users[key]; delete store.sessions[token]; return { ok: false, reason: "error_guardado" }; }
    return { ok: true, token, id, name };
  }

  function login(name, password) {
    if (typeof name !== "string" || !USER_RE.test(name) || typeof password !== "string") return { ok: false, reason: "datos_no_validos" };
    const key = name.toLowerCase();
    const f = fails[key];
    if (f && f.until > now()) return { ok: false, reason: "demasiados_intentos" };
    const u = store.users[key];
    // Se compara siempre con un hash, exista o no el usuario, para no revelar nombres registrados
    // Las cuentas creadas solo con nombre (sin contraseña) no tienen hash: nunca coinciden
    const hasPass = !!(u && u.hash && u.salt);
    const salt = hasPass ? u.salt : "00000000000000000000000000000000";
    const h = hashPassword(password, salt);
    const good = hasPass && crypto.timingSafeEqual(Buffer.from(h, "hex"), Buffer.from(u.hash, "hex"));
    if (!good) {
      const n = (f && f.until > 0 && f.until <= now() ? 0 : (f ? f.n : 0)) + 1;
      fails[key] = { n, until: n >= MAX_FAILS ? now() + LOCK_MS : 0 };
      return { ok: false, reason: "datos_incorrectos" };
    }
    delete fails[key];
    const token = newSession(key);
    save();
    return { ok: true, token, id: u.id, name: u.name };
  }

  // Entrada solo con nombre (JEFE MUNDIAL), reservada a un dispositivo. Sin contraseña.
  // El cliente guarda un secreto aleatorio por dispositivo; el servidor guarda solo su hash (sha256).
  // - Nombre nuevo: se crea la cuenta "nombre" y queda reservada a ese secreto.
  // - Nombre reservado a ese mismo secreto: entra con su id (se conservan puntuaciones).
  // - Nombre reservado a OTRO secreto: se rechaza (nombre_reservado). No se modifica la cuenta.
  // - Cuenta "nombre" creada antes de la v8.100 (sin secreto): el primer dispositivo que entra la reclama.
  //   Después queda reservada igual que las demás.
  // - Nombre de una cuenta CON contraseña: se rechaza (nombre_protegido). No se modifica la cuenta.
  // Limitación: si el jugador borra los datos de la app, pierde el secreto y no puede volver a usar su nombre.
  function devHash(secret) { return crypto.createHash("sha256").update(secret).digest("hex"); }
  function sameDevice(a, b) {
    return typeof a === "string" && typeof b === "string" && a.length === b.length &&
      crypto.timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"));
  }
  function enterByName(name, secret) {
    if (typeof name !== "string" || !USER_RE.test(name)) return { ok: false, reason: "nombre_no_valido" };
    if (typeof secret !== "string" || !/^[0-9a-f]{32,128}$/.test(secret)) return { ok: false, reason: "dispositivo_no_valido" };
    const key = name.toLowerCase();
    const dev = devHash(secret);
    const u = store.users[key];
    if (u) {
      if (u.hash) return { ok: false, reason: "nombre_protegido" };
      if (!u.dev) {
        u.dev = dev;                                  // cuenta antigua sin reserva: la reclama este dispositivo
        if (!save()) { delete u.dev; return { ok: false, reason: "error_guardado_cuenta" }; }
        return { ok: true, id: u.id, name: u.name };
      }
      if (!sameDevice(u.dev, dev)) return { ok: false, reason: "nombre_reservado" };
      return { ok: true, id: u.id, name: u.name };
    }
    const id = "u" + crypto.randomBytes(12).toString("hex");
    store.users[key] = { id, name, kind: "nombre", dev, createdAt: now() };
    if (!save()) { delete store.users[key]; return { ok: false, reason: "error_guardado_cuenta" }; }
    return { ok: true, id, name };
  }

  function resume(token) {
    const s = session(token);
    return s ? { ok: true, id: s.id, name: s.name } : { ok: false, reason: "sesion_no_valida" };
  }

  function logout(token) {
    if (typeof token === "string" && store.sessions[token]) { delete store.sessions[token]; save(); }
    return { ok: true };
  }

  // Códigos de canje: cada cuenta guarda los códigos que ya canjeó (una sola vez por código).
  function findById(id) {
    if (typeof id !== "string") return null;
    const keys = Object.keys(store.users);
    for (const k of keys) if (store.users[k].id === id) return store.users[k];
    return null;
  }
  function redeemedOf(id) {
    const u = findById(id);
    return u && u.redeemed ? Object.keys(u.redeemed) : [];
  }
  // Marca el código como canjeado. Si ya estaba canjeado, o no se puede guardar, no cambia nada.
  function markRedeemed(id, codeId, now) {
    const u = findById(id);
    if (!u) return { ok: false, reason: "sin_cuenta" };
    u.redeemed = u.redeemed || {};
    if (u.redeemed[codeId]) return { ok: false, reason: "ya_canjeado" };
    u.redeemed[codeId] = now;
    if (!save()) { delete u.redeemed[codeId]; return { ok: false, reason: "error_guardado_cuenta" }; }
    return { ok: true };
  }

  return { register, login, enterByName, resume, logout, redeemedOf, markRedeemed, _store: () => store };
}

module.exports = { create, USER_RE, MAX_FAILS, SESSION_MS };
