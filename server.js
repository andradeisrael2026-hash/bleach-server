// Servidor de salas para Bleach: Soul Warriors (multijugador en línea).
// Sin dependencias externas: usa solo módulos integrados de Node.js.
// Uso: node server.js  (puerto por defecto 8080, o variable PORT)
const http = require("http");
const crypto = require("crypto");

const PORT = process.env.PORT || 8080;
const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const CODE_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // sin caracteres ambiguos
const rooms = new Map(); // código -> { players: [socket, socket] }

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

function leaveRoom(socket) {
  const code = socket.roomCode;
  if (!code) return;
  const room = rooms.get(code);
  socket.roomCode = null;
  socket.ready = false;
  if (!room) return;
  room.players = room.players.filter(s => s !== socket);
  for (const other of room.players) {
    send(other, { type: "peer_left" });
    other.roomCode = null;
  }
  if (room.players.length === 0) rooms.delete(code);
  else if (room.max > 2) { room.players.forEach(s => { s.ready = false; }); broadcastRoster(room); }
}

function handleMessage(socket, msg) {
  switch (msg.type) {
    case "create": {
      if (socket.roomCode) leaveRoom(socket);
      const code = makeCode();
      const mode = msg.mode === "2v2" || msg.mode === "torneo" ? msg.mode : "1v1";
      const max = mode === "torneo" ? 5 : mode === "2v2" ? 4 : 2;
      rooms.set(code, { players: [socket], mode, max });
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
      if (!room) return send(socket, { type: "error", reason: "sala_no_existe" });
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
      if (!room || room.max <= 2) return;
      socket.ready = msg.ready !== false;
      broadcastRoster(room);
      break;
    }
    case "start": {
      // Solo el anfitrión (slot 1) puede empezar, cuando todos los demás confirmaron.
      const room = rooms.get(socket.roomCode);
      if (!room || room.max <= 2) return;
      if (room.players[0] !== socket) return send(socket, { type: "error", reason: "solo_anfitrion" });
      const others = room.players.slice(1);
      if (others.length < 1) return send(socket, { type: "error", reason: "faltan_jugadores" });
      if (!others.every(s => s.ready)) return send(socket, { type: "error", reason: "faltan_confirmar" });
      const roster = rosterOf(room);
      for (const s of room.players) send(s, { type: "start", mode: room.mode, players: roster });
      break;
    }
    case "leave": {
      leaveRoom(socket);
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
        handleMessage(socket, msg);
      }
    }
  });
  socket.on("close", () => leaveRoom(socket));
  socket.on("error", () => leaveRoom(socket));
});

if (require.main === module) {
  server.listen(PORT, () => {
    console.log(`Servidor de salas escuchando en puerto ${PORT} (ruta /ws)`);
  });
}

module.exports = { server, parseFrames, encodeFrame, rooms };
