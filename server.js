// Servidor de salas para Bleach: Soul Warriors (multijugador en línea).
// Sin dependencias externas: usa solo módulos integrados de Node.js.
// Uso: node server.js  (puerto por defecto 8080, o variable PORT)
const http = require("http");
const crypto = require("crypto");

const PORT = process.env.PORT || 8080;
const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const CODE_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // sin caracteres ambiguos
const rooms = new Map(); // código -> { players: [socket, socket] }
// Clasificación online (v8.66): estado en disco, ruta configurable.
const RANK = require("./ranking");
const RANK_FILE = process.env.RANK_FILE || require("path").join(__dirname, "data", "ranking.json");
let rankStore = RANK.load(RANK_FILE);
const RIVAL = require("./rivals");
// Identidad estable de rivalidad: cuenta si hay sesión, si no el ID de dispositivo.
function identOf(s) { return s.accountId ? "a:" + s.accountId : (s.pid ? "d:" + s.pid : ""); }
function rankSave() { try { RANK.save(RANK_FILE, rankStore); } catch (e) { console.error("No se pudo guardar la clasificación:", e.message); } }

// Jefes mundiales (Fase B): estado compartido. Si la configuración no es válida, el resto del servidor sigue funcionando.
const WB = require("./worldboss");
const WB_CONFIG = process.env.WB_CONFIG || require("path").join(__dirname, "config", "worldboss.json");
const WB_STATE = process.env.WB_STATE || require("path").join(__dirname, "data", "worldboss.json");
let wb = null;
try {
  wb = WB.load(WB_CONFIG, WB_STATE, { saveDelayMs: 1000 });
  console.log("Jefes mundiales listos: " + wb.status(Date.now()).length + " evento(s) programado(s).");
} catch (e) { console.error("Jefes mundiales desactivados:", e.message); }
// Al cerrar el servidor se escribe el daño pendiente del jefe.
process.on("exit", () => { try { if (wb) wb.flush(); } catch (e) { /* nada más que hacer al cerrar */ } });
process.on("SIGTERM", () => process.exit(0));
process.on("SIGINT", () => process.exit(0));
// Cuentas para los jefes: el daño y las recompensas se atribuyen a la cuenta, no al dispositivo.
const ACCOUNTS = require("./accounts");
const CODES = require("./codes");   // códigos de canje (hash en el servidor)
const ACCOUNTS_FILE = process.env.ACCOUNTS_FILE || require("path").join(__dirname, "data", "accounts.json");
const accounts = ACCOUNTS.create({ file: ACCOUNTS_FILE });

// ---------- Utilidades de frames WebSocket (RFC 6455) ----------

function encodeFrame(text) {
  const payload = Buffer.from(text, "utf8");
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.from([0x81, len]);
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x81;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

// Parsea frames del buffer acumulado. Devuelve { frames, rest }.
function parseFrames(buf) {
  const frames = [];
  let offset = 0;
  while (buf.length - offset >= 2) {
    const b0 = buf[offset];
    const b1 = buf[offset + 1];
    const opcode = b0 & 0x0f;
    const masked = (b1 & 0x80) !== 0;
    let len = b1 & 0x7f;
    let p = offset + 2;
    if (len === 126) {
      if (buf.length - p < 2) break;
      len = buf.readUInt16BE(p);
      p += 2;
    } else if (len === 127) {
      if (buf.length - p < 8) break;
      len = Number(buf.readBigUInt64BE(p));
      p += 8;
    }
    // Tamaño máximo por mensaje: 64 KB (los estados del juego son pequeños).
    if (len > 65536) throw new Error("frame demasiado grande");
    let mask = null;
    if (masked) {
      if (buf.length - p < 4) break;
      mask = buf.subarray(p, p + 4);
      p += 4;
    }
    if (buf.length - p < len) break;
    let payload = Buffer.from(buf.subarray(p, p + len));
    if (mask) {
      for (let i = 0; i < len; i++) payload[i] ^= mask[i % 4];
    }
    frames.push({ opcode, payload });
    offset = p + len;
  }
  return { frames, rest: buf.subarray(offset) };
}

// ---------- Lógica de salas ----------

function makeCode() {
  let code;
  do {
    code = "";
    for (let i = 0; i < 4; i++) {
      code += CODE_CHARS[crypto.randomInt(CODE_CHARS.length)];
    }
  } while (rooms.has(code));
  return code;
}

function send(socket, msg) {
  if (!socket.destroyed) socket.write(encodeFrame(JSON.stringify(msg)));
}

// Equipos: en 2 vs 2 los slots 1 y 3 son el equipo A, los slots 2 y 4 el equipo B.
// Modo 1 vs 1 (por defecto) mantiene el comportamiento anterior.
function teamOf(slot) { return slot % 2 === 1 ? "A" : "B"; }

function rosterOf(room) {
  return room.players.map((s, i) => ({ slot: i + 1, team: teamOf(i + 1), ready: !!s.ready, host: i === 0 }));
}

// Avisa a todos de quién está en la sala y quién está listo.
function broadcastRoster(room) {
  const roster = rosterOf(room);
  for (const s of room.players) send(s, { type: "roster", mode: room.mode, max: room.max, players: roster });
}

// ---------- Torneo: 1 vs 1 por rondas, eliminación directa ----------
// El lobby tiene hasta 5 participantes. Cada combate es una sala propia de 2 jugadores.
// Quien no tiene pareja en una ronda pasa automáticamente (BYE) y espera en el lobby.

function tournamentState(room) {
  const t = room.tournament;
  return {
    type: "tournament",
    state: t.state,
    round: t.round,
    alive: t.alive.map(s => s.tslot),
    eliminated: [...t.eliminated].map(s => s.tslot),
    matches: t.matches.map(m => ({ round: m.round, a: m.a.tslot, b: m.b.tslot, winner: m.winner ? m.winner.tslot : null })),
    bye: t.bye ? t.bye.tslot : null,
    champion: t.champion ? t.champion.tslot : null
  };
}

function broadcastTournament(room) {
  const st = tournamentState(room);
  for (const s of room.players) send(s, st);
}

function startRound(room) {
  const t = room.tournament;
  if (t.alive.length === 1) {
    t.champion = t.alive[0];
    t.state = "done";
    for (const s of room.players) send(s, { type: "tournament_end", champion: t.champion.tslot });
    broadcastTournament(room);
    return;
  }
  t.round++;
  t.matches = [];
  t.bye = null;
  const list = [...t.alive];
  if (list.length % 2 === 1) {
    // BYE: el último que todavía no ha tenido pase (si todos tuvieron, el último de la lista)
    let idx = -1;
    for (let i = list.length - 1; i >= 0; i--) {
      if (!t.hadBye.has(list[i])) { idx = i; break; }
    }
    if (idx < 0) idx = list.length - 1;
    t.bye = list.splice(idx, 1)[0];
    t.hadBye.add(t.bye);
    send(t.bye, { type: "tournament_bye", round: t.round });
  }
  for (let i = 0; i < list.length; i += 2) {
    const a = list[i], b = list[i + 1];
    const code = makeCode();
    const mroom = { mode: "match", isMatch: true, players: [a, b], max: 2, lobby: room, round: t.round, resolved: false, code };
    rooms.set(code, mroom);
    t.matches.push({ round: t.round, a, b, winner: null, room: mroom });
    a.roomCode = code;
    b.roomCode = code;
    send(a, { type: "match_start", code, round: t.round, mySlot: 1, oppSlot: b.tslot });
    send(b, { type: "match_start", code, round: t.round, mySlot: 2, oppSlot: a.tslot });
  }
  t.pending = t.matches.length;
  broadcastTournament(room);
}

// Cierra un combate: registra ganador y perdedor, y si era el último de la ronda, avanza.
function finishMatch(mroom, winner, loser) {
  if (mroom.resolved) return;
  mroom.resolved = true;
  const room = mroom.lobby;
  const t = room.tournament;
  const m = t.matches.find(x => x.room === mroom);
  if (m) m.winner = winner;
  t.alive = t.alive.filter(s => s !== loser);
  t.eliminated.add(loser);
  loser.eliminated = true;
  winner.roomCode = room.code;
  loser.roomCode = room.code;
  rooms.delete(mroom.code);
  send(winner, { type: "match_over", won: true, round: mroom.round });
  send(loser, { type: "match_over", won: false, round: mroom.round });
  t.pending--;
  broadcastTournament(room);
  if (t.pending <= 0) startRound(room);
}

function leaveRoom(socket) {
  const code = socket.roomCode;
  if (!code) return;
  const room = rooms.get(code);
  socket.roomCode = null;
  socket.ready = false;
  if (!room) return;

  if (room.isMatch) {
    // Se fue durante su combate: pierde, y el rival gana.
    const other = room.players.find(s => s !== socket);
    if (other) finishMatch(room, other, socket);
    room.players = room.players.filter(s => s !== socket);
    if (room.players.length === 0) rooms.delete(code);
    const lobby = room.lobby;
    lobby.players = lobby.players.filter(s => s !== socket);
    if (lobby.tournament) broadcastTournament(lobby);
    if (lobby.players.length) broadcastRoster(lobby);
    return;
  }

  room.players = room.players.filter(s => s !== socket);
  for (const other of room.players) {
    send(other, { type: "peer_left" });
    other.roomCode = null;
  }
  if (room.tournament && room.tournament.state === "running") {
    // Quien se va del lobby queda eliminado y no vuelve a entrar.
    const t = room.tournament;
    t.alive = t.alive.filter(s => s !== socket);
    t.eliminated.add(socket);
    socket.eliminated = true;
    broadcastTournament(room);
  }
  if (room.players.length === 0) rooms.delete(code);
  else if (room.max > 2) { room.players.forEach(s => { s.ready = false; }); broadcastRoster(room); }
}

// Un mensaje válido es un objeto JSON plano con un "type" de texto.
function isValidMessage(msg) {
  return msg !== null && typeof msg === "object" && !Array.isArray(msg) &&
    typeof msg.type === "string" && msg.type.length > 0 && msg.type.length <= 32;
}

function handleMessage(socket, msg) {
  switch (msg.type) {
    case "create": {
      if (socket.roomCode) leaveRoom(socket);
      const code = makeCode();
      const mode = msg.mode === "2v2" || msg.mode === "torneo" ? msg.mode : "1v1";
      const max = mode === "torneo" ? 5 : mode === "2v2" ? 4 : 2;
      rooms.set(code, { code, players: [socket], mode, max, tournament: null });
      socket.roomCode = code;
      socket.ready = false;
      send(socket, { type: "created", code, slot: 1, mode, max, team: teamOf(1) });
      if (max > 2) broadcastRoster(rooms.get(code));
      break;
    }
    case "join": {
      if (socket.roomCode) leaveRoom(socket);
      const code = String(msg.code || "").toUpperCase().trim();
      const room = rooms.get(code);
      if (!room || room.isMatch) return send(socket, { type: "error", reason: "sala_no_existe" });
      if (room.tournament && room.tournament.state === "running") return send(socket, { type: "error", reason: "torneo_en_curso" });
      if (room.players.length >= room.max) return send(socket, { type: "error", reason: "sala_llena" });
      room.players.push(socket);
      socket.roomCode = code;
      socket.ready = false;
      const slot = room.players.length;
      send(socket, { type: "joined", code, slot, mode: room.mode, max: room.max, team: teamOf(slot) });
      send(room.players[0], { type: "peer_joined" });
      if (room.max > 2) broadcastRoster(room);
      break;
    }
    case "ready": {
      // Un jugador confirma que está listo (no el anfitrión, que decide cuándo empezar).
      const room = rooms.get(socket.roomCode);
      if (!room || room.isMatch || room.max <= 2) return;
      socket.ready = msg.ready !== false;
      broadcastRoster(room);
      break;
    }
    case "start": {
      // Solo el anfitrión (slot 1) puede empezar, cuando todos los demás confirmaron.
      const room = rooms.get(socket.roomCode);
      if (!room || room.isMatch || room.max <= 2) return;
      if (room.players[0] !== socket) return send(socket, { type: "error", reason: "solo_anfitrion" });
      const others = room.players.slice(1);
      if (others.length < 1) return send(socket, { type: "error", reason: "faltan_jugadores" });
      if (!others.every(s => s.ready)) return send(socket, { type: "error", reason: "faltan_confirmar" });
      if (room.mode === "torneo") {
        if (room.tournament) return send(socket, { type: "error", reason: "torneo_en_curso" });
        room.players.forEach((s, i) => { s.tslot = i + 1; s.eliminated = false; });
        room.tournament = {
          state: "running", round: 0, alive: [...room.players], eliminated: new Set(),
          hadBye: new Set(), matches: [], bye: null, champion: null, pending: 0
        };
        startRound(room);
        break;
      }
      const roster = rosterOf(room);
      for (const s of room.players) send(s, { type: "start", mode: room.mode, players: roster });
      break;
    }
    case "match_result": {
      // Un jugador avisa si ganó o perdió su combate del torneo; el servidor registra el resultado una sola vez.
      // Solo true/false estrictos: un valor cualquiera (texto, null, objeto) no cuenta como resultado.
      if (msg.won !== true && msg.won !== false) {
        return send(socket, { type: "error", reason: "resultado_invalido" });
      }
      const mroom = rooms.get(socket.roomCode);
      if (!mroom || !mroom.isMatch || mroom.resolved) return;
      const other = mroom.players.find(s => s !== socket);
      if (!other) return;
      if (msg.won) finishMatch(mroom, socket, other);
      else finishMatch(mroom, other, socket);
      break;
    }
    case "leave": {
      leaveRoom(socket);
      break;
    }
    case "rank_hello": {
      // Identidad estable del jugador (la genera y guarda el cliente).
      const id = String(msg.pid || "").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 40);
      if (id) socket.pid = id;
      socket.rankName = RANK.cleanName(msg.name);
      break;
    }
    case "rank_report": {
      // Cada jugador informa si ganó su combate 1 contra 1 en línea. Cuenta si el rival informa lo contrario.
      const room = rooms.get(socket.roomCode);
      if (!room || room.isMatch || room.mode !== "1v1" || !socket.pid) return send(socket, { type: "rank_result", status: "invalid" });
      const other = room.players.find(s => s !== socket);
      if (!other || !other.pid) return send(socket, { type: "rank_result", status: "pending" });
      const r = RANK.report(rankStore, {
        matchKey: room.code + ":" + (room.rankGen || 0), pid: socket.pid, name: socket.accountName || socket.rankName,
        oppId: other.pid, won: msg.won === true ? true : msg.won === false ? false : "x", now: Date.now(),
        char: typeof msg.char === "string" ? msg.char : "", ident: identOf(socket)
      });
      if (r.status === "counted" || r.status === "conflict") room.rankGen = (room.rankGen || 0) + 1;
      // Cuando la partida queda contada, ambos jugadores reciben su resultado validado por el servidor
      if (r.status === "counted") {
        // Rivalidad: solo entre partidas ya contadas (desconexiones y resultados sin pareja no entran aquí)
        const ra = r.reports[socket.pid], rb = r.reports[other.pid];
        const rec = RIVAL.record(rankStore, {
          now: Date.now(),
          A: { id: ra.ident, name: ra.name, char: ra.char, won: ra.won === true },
          B: { id: rb.ident, name: rb.name, char: rb.char, won: rb.won === true }
        });
        RIVAL.prune(rankStore, Date.now());
        rankSave();
        // La recompensa de revancha solo la recibe el ganador, con la clave validada por el servidor
        const winnerSock = socket.pid === r.winner ? socket : other;
        const rev = rec.revenge || null;
        send(socket, { type: "rank_result", status: "counted", won: socket.pid === r.winner, revenge: winnerSock === socket ? rev : null });
        send(other, { type: "rank_result", status: "counted", won: other.pid === r.winner, revenge: winnerSock === other ? rev : null });
      } else {
        send(socket, { type: "rank_result", status: r.status });
      }
      break;
    }
    case "rival_query": {
      // Rivales del jugador (cuenta o dispositivo). Solo aparecen los que tuvieron un enfrentamiento contado.
      const id = identOf(socket);
      if (!id) return send(socket, { type: "rival_state", status: "sin_identidad", rivals: [] });
      const v = RIVAL.view(rankStore, { identity: id, now: Date.now() });
      send(socket, { type: "rival_state", status: "ok", rivals: v.rivals });
      break;
    }
    case "revenge_claim": {
      const id = identOf(socket);
      if (!id) return send(socket, { type: "revenge_claimed", status: "sin_identidad", amount: 0, grantKey: "" });
      const key = typeof msg.key === "string" && msg.key.length <= 64 ? msg.key : "";
      const c = RIVAL.claimRevenge(rankStore, { key, identity: id, now: Date.now() });
      if (c.status === "ok") rankSave();
      send(socket, { type: "revenge_claimed", status: c.status, amount: c.amount || 0, grantKey: c.grantKey || "" });
      break;
    }
    case "rank_query": {
      send(socket, { type: "rank_state", view: RANK.view(rankStore, { pid: socket.pid || "", now: Date.now() }) });
      break;
    }
    case "rank_claim": {
      if (!socket.pid) return send(socket, { type: "rank_claimed", status: "invalid" });
      const season = Number(msg.season);
      const c = RANK.claim(rankStore, { pid: socket.pid, season, now: Date.now() });
      if (c.status === "ok") rankSave();
      send(socket, { type: "rank_claimed", status: c.status, amount: c.amount || 0, place: c.place || 0, season });
      break;
    }
    case "relay": {
      // Reenvía el estado o las acciones del jugador al rival de la sala.
      const room = rooms.get(socket.roomCode);
      if (!room) return;
      for (const other of room.players) {
        if (other !== socket) send(other, { type: "relay", data: msg.data });
      }
      break;
    }
    case "boss_status": {
      // serverNow permite al cliente calcular la cuenta atrás con la hora del servidor, no con la suya.
      const now = Date.now();
      // restUntil: hasta cuándo debe descansar esta cuenta tras su última pelea (0 = puede combatir)
      const restUntil = wb && socket.accountId ? wb.restUntil(socket.accountId, now) : 0;
      send(socket, { type: "boss_status", serverNow: now, events: wb ? wb.status(now) : [], restUntil });
      break;
    }
    case "account_register":
    case "account_login": {
      const r = msg.type === "account_register"
        ? accounts.register(msg.name, msg.password)
        : accounts.login(msg.name, msg.password);
      if (r.ok) { socket.accountId = r.id; socket.accountName = r.name; }
      send(socket, { type: "account_result", ok: r.ok, reason: r.reason || null,
        token: r.ok ? r.token : null, name: r.ok ? r.name : null, perks: r.ok ? CODES.perksOf(accounts.redeemedOf(r.id)) : null });
      break;
    }
    case "boss_enter": {
      // JEFE MUNDIAL sin contraseña: identidad = nombre (ver accounts.enterByName)
      const r = accounts.enterByName(msg.name, msg.secret);
      if (r.ok) { socket.accountId = r.id; socket.accountName = r.name; }
      send(socket, { type: "account_result", ok: r.ok, reason: r.reason || null, token: null, name: r.ok ? r.name : null, perks: r.ok ? CODES.perksOf(accounts.redeemedOf(r.id)) : null });
      break;
    }
    case "account_resume": {
      const r = accounts.resume(msg.token);
      if (r.ok) { socket.accountId = r.id; socket.accountName = r.name; }
      send(socket, { type: "account_result", ok: r.ok, reason: r.reason || null,
        token: null, name: r.ok ? r.name : null, perks: r.ok ? CODES.perksOf(accounts.redeemedOf(r.id)) : null });
      break;
    }
    case "account_logout": {
      accounts.logout(msg.token);
      socket.accountId = null; socket.accountName = null;
      send(socket, { type: "account_result", ok: false, reason: "cerrada", token: null, name: null });
      break;
    }
    case "redeem_code": {
      // Canje de código: la cuenta sale del socket, nunca del mensaje. Un código incorrecto no cambia el progreso.
      const r = CODES.redeem(accounts, socket.accountId, msg.code, Date.now());
      send(socket, { type: "redeem_result", ok: !!r.ok, reason: r.reason || null, codeId: r.codeId || null,
        perks: r.ok ? r.perks : null });
      break;
    }
    case "boss_damage": {
      // La identidad es la cuenta iniciada en este socket; el mensaje nunca la aporta.
      if (!wb) { send(socket, { type: "boss_update", ok: false, reason: "no_disponible" }); break; }
      if (!socket.accountId) { send(socket, { type: "boss_update", ok: false, reason: "sin_cuenta" }); break; }
      const r = wb.damage(msg.eventId, socket.accountId, socket.accountName, msg.amount, Date.now());
      send(socket, Object.assign({ type: "boss_update", eventId: msg.eventId }, r));
      break;
    }
    case "boss_claim": {
      if (!wb) { send(socket, { type: "boss_claim_result", ok: false, reason: "no_disponible" }); break; }
      if (!socket.accountId) { send(socket, { type: "boss_claim_result", ok: false, reason: "sin_cuenta" }); break; }
      const r = wb.claim(msg.eventId, socket.accountId, Date.now());
      send(socket, Object.assign({ type: "boss_claim_result", eventId: msg.eventId }, r));
      break;
    }
    default:
      send(socket, { type: "error", reason: "tipo_desconocido" });
  }
}

// ---------- Servidor HTTP + upgrade a WebSocket ----------

const server = http.createServer((req, res) => {
  // Endpoint de salud para comprobar que el servidor está arriba.
  if (req.url === "/" || req.url === "/health") {
    res.writeHead(200, { "Content-Type": "text/plain" });
    return res.end("ok");
  }
  res.writeHead(404);
  res.end();
});

server.on("upgrade", (req, socket) => {
  if (req.url !== "/ws") {
    socket.destroy();
    return;
  }
  const key = req.headers["sec-websocket-key"];
  if (!key) {
    socket.destroy();
    return;
  }
  const accept = crypto
    .createHash("sha1")
    .update(key + GUID)
    .digest("base64");
  socket.write(
    "HTTP/1.1 101 Switching Protocols\r\n" +
      "Upgrade: websocket\r\n" +
      "Connection: Upgrade\r\n" +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
  );

  let buffer = Buffer.alloc(0);
  socket.roomCode = null;
  socket.on("data", chunk => {
    buffer = Buffer.concat([buffer, chunk]);
    let parsed;
    try {
      parsed = parseFrames(buffer);
    } catch (e) {
      socket.destroy();
      return;
    }
    buffer = parsed.rest;
    for (const f of parsed.frames) {
      if (f.opcode === 0x8) {
        // Cierre
        socket.end();
        return;
      }
      if (f.opcode === 0x9) {
        // Ping -> pong
        socket.write(Buffer.from([0x8a, 0x00]));
        continue;
      }
      if (f.opcode === 0x1) {
        let msg;
        try {
          msg = JSON.parse(f.payload.toString("utf8"));
        } catch {
          send(socket, { type: "error", reason: "json_invalido" });
          continue;
        }
        // Un JSON válido no siempre es un mensaje: null, números o listas se rechazan.
        if (!isValidMessage(msg)) {
          send(socket, { type: "error", reason: "mensaje_invalido" });
          continue;
        }
        try {
          handleMessage(socket, msg);
        } catch (err) {
          // Un fallo al procesar un mensaje no debe tumbar el servidor ni afectar a otros jugadores.
          console.error("Error procesando mensaje:", err && err.message);
          send(socket, { type: "error", reason: "error_interno" });
        }
      }
    }
  });
  socket.on("close", () => leaveRoom(socket));
  socket.on("error", () => leaveRoom(socket));
});

// Red de seguridad: un error inesperado se registra y el servidor sigue atendiendo a los demás.
process.on("uncaughtException", err => {
  console.error("Error no controlado (el servidor sigue activo):", err && err.stack);
});

if (require.main === module) {
  server.listen(PORT, () => {
    console.log(`Servidor de salas escuchando en puerto ${PORT} (ruta /ws)`);
  });
}

module.exports = { server, parseFrames, encodeFrame, rooms, RANK_FILE, isValidMessage };
