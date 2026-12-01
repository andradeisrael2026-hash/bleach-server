// Jefes mundiales (Fase B): estado compartido del jefe en el servidor.
// Lógica pura: no abre sockets. server.js le pasa los mensajes y guarda el estado en disco.
//
// Reglas:
// - El calendario viene de config/worldboss.json. El estado se calcula con la hora del servidor.
// - Un evento no termina nunca: sigue activo hasta que el jefe es derrotado.
// - La vida del jefe solo baja. No existe ninguna función que la recupere.
// - El daño lo registra el servidor por jugador (identidad de rank_hello), con límites por golpe y por segundo
//   a escala de jefe.
// - Recompensa completa (títulos, emblemas, cosméticos y YEN) una sola vez por jefe y jugador.
//   Las participaciones siguientes dan solo repeatRewardYen (10 000 YEN por defecto), una vez por evento.

const fs = require("fs");
const path = require("path");

const MAX_HIT = 3000;             // daño máximo por informe (escala de jefe)
const MAX_REPORTS_PER_SEC = 8;    // informes por segundo y jugador
const MAX_DMG_PER_SEC = 12000;    // daño máximo por segundo y jugador
const DEFAULT_REPEAT_YEN = 10000;
const FIGHT_GAP_MS = 60 * 1000;             // informes separados más de 60 s: la pelea anterior ya terminó
const REST_MS = 5 * 60 * 60 * 1000;         // descanso obligatorio tras cada pelea: 5 horas
const MAX_DURATION_MS = 24 * 60 * 60 * 1000;
const ID_RE = /^[a-z0-9_-]{1,40}$/;
const REWARD_ID_RE = /^[a-z0-9_]{1,40}$/;
const PID_RE = /^[A-Za-z0-9_-]{1,40}$/;

// Calendario de respaldo: se usa si no se puede leer config/worldboss.json (p. ej. si la carpeta no se subió).
const DEFAULT_CONFIG = {
  "repeatRewardYen": 10000,
  "bosses": {
    "aizen_mundial": {
      "name": "Sosuke Aizen",
      "maxHp": 1200000,
      "rewards": {
        "yen": 3000,
        "xp": 300,
        "titles": [
          "titulo_rey_hueco"
        ],
        "emblems": [
          "emblema_rey_hueco"
        ],
        "cosmetics": [
          "cosmetico_mascara_rey"
        ]
      }
    }
  },
  "events": [
    { "id": "wb-ahora", "boss": "aizen_mundial", "start": "now", "durationMs": 18000000 },
    { "id": "wb-2026-12-05", "boss": "aizen_mundial", "start": "2026-12-05T20:00:00Z", "durationMs": 18000000 },
    { "id": "wb-2026-12-12", "boss": "aizen_mundial", "start": "2026-12-12T20:00:00Z", "durationMs": 18000000 }
  ]
};

function isInt(v) { return typeof v === "number" && isFinite(v) && Math.floor(v) === v; }

// Valida la configuración. Lanza un error con el motivo si no es utilizable.
function validateConfig(cfg) {
  if (!cfg || typeof cfg !== "object" || !cfg.bosses || typeof cfg.bosses !== "object") throw new Error("falta 'bosses'");
  if (!Array.isArray(cfg.events)) throw new Error("falta 'events'");
  const repeatYen = cfg.repeatRewardYen === undefined ? DEFAULT_REPEAT_YEN : cfg.repeatRewardYen;
  if (!isInt(repeatYen) || repeatYen < 0 || repeatYen > 100000) throw new Error("repeatRewardYen fuera de rango");
  const bosses = {};
  for (const id of Object.keys(cfg.bosses)) {
    const b = cfg.bosses[id];
    if (!ID_RE.test(id)) throw new Error("id de jefe no válido: " + id);
    if (!b || typeof b.name !== "string" || !b.name.length || b.name.length > 40) throw new Error("nombre de jefe no válido: " + id);
    if (!isInt(b.maxHp) || b.maxHp < 1000 || b.maxHp > 100000000) throw new Error("maxHp fuera de rango: " + id);
    const r = b.rewards || {};
    const yen = r.yen || 0, xp = r.xp || 0;
    if (!isInt(yen) || yen < 0 || yen > 100000) throw new Error("yen fuera de rango: " + id);
    if (!isInt(xp) || xp < 0 || xp > 100000) throw new Error("xp fuera de rango: " + id);
    const lists = {};
    for (const k of ["titles", "emblems", "cosmetics"]) {
      const arr = r[k] || [];
      if (!Array.isArray(arr) || arr.length > 10 || arr.some(x => typeof x !== "string" || !REWARD_ID_RE.test(x))) {
        throw new Error("recompensa '" + k + "' no válida en " + id);
      }
      lists[k] = arr.slice();
    }
    bosses[id] = { id, name: b.name, maxHp: b.maxHp, rewards: { yen, xp, titles: lists.titles, emblems: lists.emblems, cosmetics: lists.cosmetics } };
  }
  const events = [];
  const seen = {};
  for (const e of cfg.events) {
    if (!e || typeof e.id !== "string" || !ID_RE.test(e.id)) throw new Error("id de evento no válido");
    if (seen[e.id]) throw new Error("evento duplicado: " + e.id);
    seen[e.id] = true;
    if (!bosses[e.boss]) throw new Error("evento " + e.id + " usa un jefe inexistente");
    // durationMs: el evento termina pasado ese tiempo si el jefe sigue vivo. Sin durationMs no termina nunca.
    let durationMs = 0;
    if (e.durationMs !== undefined) {
      if (!isInt(e.durationMs) || e.durationMs < 60000 || e.durationMs > MAX_DURATION_MS) throw new Error("durationMs fuera de rango (1 min a 24 h) en " + e.id);
      durationMs = e.durationMs;
    }
    // start "now": el evento empieza cuando se crea su estado (ver create)
    let start = null;
    if (e.start !== "now") {
      start = Date.parse(e.start);
      if (!isFinite(start)) throw new Error("fecha no válida en " + e.id);
    }
    events.push({ id: e.id, boss: e.boss, start, durationMs });
  }
  events.sort((a, b) => (a.start || 0) - (b.start || 0));
  return { bosses, events, repeatYen };
}

function phaseOf(hp, maxHp) {
  const f = hp / maxHp;
  if (f > 0.66) return 1;
  if (f > 0.33) return 2;
  return 3;
}

// Crea el estado. state: { events: {...}, rewarded: { [bossId]: { [pid]: true } } }
function create(config, opts) {
  opts = opts || {};
  const saveDelay = opts.saveDelayMs || 0;   // 0 = escribe al instante; el servidor usa un retardo para agrupar golpes
  const model = validateConfig(config);
  const file = opts.file || null;
  let state = { events: {}, rewarded: {}, fights: {} };
  if (file) {
    try {
      const raw = JSON.parse(fs.readFileSync(file, "utf8"));
      if (raw && typeof raw === "object" && raw.events && typeof raw.events === "object") {
        state = { events: raw.events, rewarded: raw.rewarded && typeof raw.rewarded === "object" ? raw.rewarded : {}, fights: raw.fights && typeof raw.fights === "object" ? raw.fights : {} };
      }
    } catch (e) { /* sin estado previo: se empieza de cero */ }
  }
  const rate = {}; // pid -> { t, n, dmg } (solo en memoria)

  function ev(id) { return model.events.find(e => e.id === id) || null; }

  function record(e) {
    let r = state.events[e.id];
    if (!r) {
      const boss = model.bosses[e.boss];
      r = state.events[e.id] = { hp: boss.maxHp, defeated: false, defeatedAt: 0, damage: {}, claimed: {} };
    }
    return r;
  }

  function writeFile() {
    if (!file) return true;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = file + ".tmp";
      fs.writeFileSync(tmp, JSON.stringify(state));
      fs.renameSync(tmp, file);
      return true;
    } catch (e) { return false; }
  }

  let saveTimer = 0, dirty = false;
  // Guardado de daño: diferido si hay retardo configurado (así no bloquea el servidor en cada golpe).
  function save() {
    if (!file) return true;
    if (!saveDelay) return writeFile();
    dirty = true;
    if (!saveTimer) {
      saveTimer = setTimeout(() => { saveTimer = 0; if (dirty) { dirty = false; writeFile(); } }, saveDelay);
      if (saveTimer.unref) saveTimer.unref();
    }
    return true;
  }
  // Guardado inmediato (recompensas): no se puede perder un cobro.
  function saveNow() {
    clearTimeout(saveTimer); saveTimer = 0; dirty = false;
    return writeFile();
  }
  // Escribe lo pendiente (al cerrar el servidor).
  function flush() { if (dirty) { clearTimeout(saveTimer); saveTimer = 0; dirty = false; writeFile(); } }

  // Estado según la hora del servidor. Sin fin de tiempo: solo cambia al ser derrotado.
  function statusOf(e, now) {
    const r = state.events[e.id];
    if (r && r.defeated) return "derrotado";
    if (now < e.start) return "programado";
    if (e.durationMs && now >= e.start + e.durationMs) return "terminado";
    return "activo";
  }

  // Descanso pendiente de un jugador (0 si puede combatir). Una pelea termina cuando pasan más de FIGHT_GAP_MS sin informes.
  function restUntil(pid, now) {
    const f = state.fights[pid];
    if (!f) return 0;
    let until = f.until || 0;
    if (f.last && now - f.last > FIGHT_GAP_MS) until = Math.max(until, f.last + REST_MS);
    return until > now ? until : 0;
  }

  // Lista para mostrar en el cliente. Solo datos públicos.
  function status(now) {
    return model.events.map(e => {
      const boss = model.bosses[e.boss];
      const r = state.events[e.id];
      const hp = r ? r.hp : boss.maxHp;
      const damage = r ? r.damage : {};
      const participants = Object.keys(damage).map(pid => ({ name: damage[pid].name || "Jugador", damage: damage[pid].dmg }))
        .filter(p => p.damage > 0).sort((a, b) => b.damage - a.damage).slice(0, 10);
      const st = statusOf(e, now);
      return {
        id: e.id, boss: e.boss, name: boss.name, status: st,
        start: e.start, hp, maxHp: boss.maxHp,
        phase: st === "activo" || st === "derrotado" || st === "terminado" ? phaseOf(hp, boss.maxHp) : 1,
        end: e.durationMs ? e.start + e.durationMs : 0,
        participants: participants.length, top: participants,
        nextStart: st === "programado" ? e.start : null
      };
    });
  }

  // Registra daño de un jugador. Devuelve { ok, hp, defeated, phase } o { ok:false, reason }.
  function damage(eventId, pid, name, amount, now) {
    if (typeof eventId !== "string" || !ID_RE.test(eventId)) return { ok: false, reason: "evento_no_valido" };
    if (typeof pid !== "string" || !PID_RE.test(pid)) return { ok: false, reason: "sin_identidad" };
    if (!isInt(amount) || amount < 1 || amount > MAX_HIT) return { ok: false, reason: "daño_no_valido" };
    const e = ev(eventId);
    if (!e) return { ok: false, reason: "evento_no_existe" };
    if (statusOf(e, now) !== "activo") return { ok: false, reason: "evento_no_activo" };
    const r = record(e);
    if (r.hp <= 0) return { ok: false, reason: "evento_no_activo" };

    // Límite por jugador: informes y daño por segundo (se limpian los jugadores inactivos)
    if (Object.keys(rate).length > 2000) for (const k of Object.keys(rate)) { if (now - rate[k].t > 10000) delete rate[k]; }
    let rt = rate[pid];
    if (!rt || now - rt.t >= 1000) rt = rate[pid] = { t: now, n: 0, dmg: 0 };
    if (rt.n >= MAX_REPORTS_PER_SEC || rt.dmg + amount > MAX_DMG_PER_SEC) return { ok: false, reason: "demasiados_informes" };
    rt.n++; rt.dmg += amount;

    const rest = restUntil(pid, now);
    if (rest) return { ok: false, reason: "en_descanso", until: rest };
    const f = state.fights[pid] || { last: 0, until: 0 };
    if (f.last && now - f.last > FIGHT_GAP_MS) f.until = Math.max(f.until || 0, f.last + REST_MS);   // la pelea anterior termina: empieza su descanso
    f.last = now; state.fights[pid] = f;

    const boss = model.bosses[e.boss];
    const applied = Math.min(amount, r.hp);       // nunca baja de 0
    r.hp = r.hp - applied;                         // solo baja: no hay regeneración
    const cur = r.damage[pid] || { dmg: 0, name: "" };
    cur.dmg += applied;
    cur.name = typeof name === "string" ? name.replace(/[^\w \-áéíóúñÁÉÍÓÚÑ]/g, "").slice(0, 14) : cur.name;
    r.damage[pid] = cur;
    if (r.hp === 0) { r.defeated = true; r.defeatedAt = now; }
    save();
    return { ok: true, hp: r.hp, maxHp: boss.maxHp, phase: phaseOf(r.hp, boss.maxHp), defeated: r.defeated };
  }

  // Reclamar recompensa:
  // - una vez por evento y jugador, solo si el jefe fue derrotado y el jugador aportó daño;
  // - la recompensa completa solo la recibe la primera vez por jefe; después, repeatYen.
  function claim(eventId, pid, now) {
    if (typeof eventId !== "string" || !ID_RE.test(eventId)) return { ok: false, reason: "evento_no_valido" };
    if (typeof pid !== "string" || !PID_RE.test(pid)) return { ok: false, reason: "sin_identidad" };
    const e = ev(eventId);
    if (!e) return { ok: false, reason: "evento_no_existe" };
    const r = state.events[eventId];
    if (!r || !r.defeated) return { ok: false, reason: "jefe_no_derrotado" };
    const d = r.damage[pid];
    if (!d || d.dmg <= 0) return { ok: false, reason: "sin_participacion" };
    if (r.claimed[pid]) return { ok: false, reason: "ya_reclamada" };

    const rw = model.bosses[e.boss].rewards;
    const bossRewarded = state.rewarded[e.boss] || {};
    const firstTime = !bossRewarded[pid];
    const reward = firstTime
      ? { key: "boss:" + eventId, yen: rw.yen, xp: rw.xp, titles: rw.titles.slice(), emblems: rw.emblems.slice(), cosmetics: rw.cosmetics.slice() }
      : { key: "boss:" + eventId, yen: model.repeatYen, xp: 0, titles: [], emblems: [], cosmetics: [] };

    r.claimed[pid] = true;
    if (firstTime) { state.rewarded[e.boss] = Object.assign({}, bossRewarded, { [pid]: true }); }
    if (!saveNow()) {
      delete r.claimed[pid];
      if (firstTime) { delete state.rewarded[e.boss][pid]; }
      return { ok: false, reason: "error_guardado" };
    }
    return { ok: true, reward };
  }

  // Eventos con start "now": su inicio queda guardado la primera vez que se crea su estado.
  let changed = false;
  for (const e of model.events) {
    if (e.start !== null) continue;
    const boss = model.bosses[e.boss];
    let r = state.events[e.id];
    if (!r) { r = state.events[e.id] = { hp: boss.maxHp, defeated: false, defeatedAt: 0, damage: {}, claimed: {}, startedAt: Date.now() }; changed = true; }
    if (!r.startedAt) { r.startedAt = Date.now(); changed = true; }
    e.start = r.startedAt;
  }
  if (changed) writeFile();

  return { status, damage, claim, flush, restUntil: (pid, now) => restUntil(pid, now), statusOf: (id, now) => { const e = ev(id); return e ? statusOf(e, now) : null; }, _state: () => state, _model: model, _save: save };
}

function load(configFile, stateFile, opts) {
  let config;
  try {
    config = JSON.parse(fs.readFileSync(configFile, "utf8"));
  } catch (e) {
    console.error("Jefes mundiales: no se pudo leer " + configFile + " (" + e.code + "). Se usa el calendario de respaldo.");
    config = DEFAULT_CONFIG;
  }
  return create(config, Object.assign({ file: stateFile }, opts || {}));
}

module.exports = { create, load, DEFAULT_CONFIG, validateConfig, phaseOf, MAX_HIT, MAX_REPORTS_PER_SEC, MAX_DMG_PER_SEC, DEFAULT_REPEAT_YEN, FIGHT_GAP_MS, REST_MS };
