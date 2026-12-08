'use strict';

// ============================================================================
// Harcal Stone Online — servidor multiplayer (fundação v34)
//
// Princípio central: o cliente envia INTENÇÕES, nunca resultados.
//   - O cliente diz "quero andar para leste a 200 px/s";
//   - o SERVIDOR valida (velocidade máxima, limites do mapa), integra a
//     posição no tick e transmite o estado autoritativo para a sala.
// Inventário, combate, drops e moedas NÃO são validados aqui ainda —
// nesta fundação o servidor é autoridade sobre POSIÇÃO, PRESENÇA e CHAT.
// A persistência continua no Firestore (save do cliente). Ver README.md.
//
// Transporte: HTTP (health) + WebSocket no mesmo processo/porta.
// ============================================================================

const http = require('http');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const config = require('./lib/config');
const { createAuth } = require('./lib/auth');
const { RoomManager, publicPlayer } = require('./lib/rooms');
const { RateLimiter } = require('./lib/ratelimit');

const auth = createAuth(config);
const rooms = new RoomManager();

const VALID_DIRS = new Set(['sul', 'norte', 'leste', 'oeste']);
const startedAt = Date.now();

// ---------------------------------------------------------------- HTTP ----

const httpServer = http.createServer((req, res) => {
  if (req.url === '/health') {
    const s = rooms.stats();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        ok: true,
        service: 'harcal-server',
        version: '0.34.0',
        authMode: auth.mode,
        uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
        rooms: s.rooms,
        players: s.players,
      })
    );
    return;
  }
  res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Harcal Stone Online — servidor multiplayer. WebSocket em /ws\n');
});

// ----------------------------------------------------------- WebSocket ----

const wss = new WebSocketServer({ noServer: true });

httpServer.on('upgrade', (req, socket, head) => {
  // Aceita o upgrade em qualquer caminho (/ws é o documentado).
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
});

function send(ws, obj) {
  if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(obj));
}

function broadcastRoom(room, obj, exceptId = null) {
  const data = JSON.stringify(obj);
  for (const p of room.players.values()) {
    if (p.id !== exceptId && p.ws.readyState === p.ws.OPEN) p.ws.send(data);
  }
}

function broadcastAll(obj) {
  const data = JSON.stringify(obj);
  for (const p of rooms.allPlayers()) {
    if (p.ws.readyState === p.ws.OPEN) p.ws.send(data);
  }
}

function broadcastPresence(room) {
  broadcastRoom(room, {
    type: 'presence',
    room: room.key,
    players: [...room.players.values()].map(publicPlayer),
  });
}

function clamp(v, min, max) {
  return v < min ? min : v > max ? max : v;
}

// ------------------------------------------------------------- Sessão -----

wss.on('connection', (ws) => {
  const session = {
    id: crypto.randomUUID(),
    player: null,
    chatLimiter: new RateLimiter(config.chatRateCount, config.chatRateWindowMs),
    joinTimer: setTimeout(() => {
      if (!session.player) {
        send(ws, { type: 'error', code: 'join_timeout', message: 'join não recebido a tempo' });
        ws.close(4000, 'join timeout');
      }
    }, config.joinTimeoutMs),
  };
  ws.session = session;
  ws.isAlive = true;
  ws.on('pong', () => (ws.isAlive = true));

  ws.on('message', async (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch (_e) {
      send(ws, { type: 'error', code: 'bad_json', message: 'JSON inválido' });
      return;
    }
    if (!msg || typeof msg.type !== 'string') return;

    try {
      switch (msg.type) {
        case 'join':
          await handleJoin(ws, session, msg);
          break;
        case 'move':
          handleMove(ws, session, msg);
          break;
        case 'chat':
          handleChat(ws, session, msg);
          break;
        case 'ping':
          send(ws, { type: 'pong', ts: msg.ts ?? null, serverTs: Date.now() });
          break;
        default:
          send(ws, { type: 'error', code: 'unknown_type', message: `tipo desconhecido: ${msg.type}` });
      }
    } catch (err) {
      send(ws, { type: 'error', code: 'internal', message: String(err && err.message) });
    }
  });

  ws.on('close', () => {
    clearTimeout(session.joinTimer);
    if (session.player) {
      const player = rooms.removePlayer(session.id);
      if (player) {
        const room = rooms.rooms.get(player.roomKey);
        if (room) broadcastPresence(room);
      }
      session.player = null;
    }
  });

  ws.on('error', () => {
    /* o 'close' cuida da limpeza */
  });
});

// -------------------------------------------------------------- Join ------

async function handleJoin(ws, session, msg) {
  if (session.player) {
    send(ws, { type: 'error', code: 'already_joined', message: 'esta conexão já entrou numa sala' });
    return;
  }

  const name = String(msg.name || '').trim().slice(0, 32);
  if (!name) {
    send(ws, { type: 'error', code: 'bad_name', message: 'nome do personagem é obrigatório' });
    ws.close(4002, 'bad name');
    return;
  }

  // Autenticação: em modo "firebase" o token é obrigatório e validado;
  // em modo "dev" (teste local) a identidade deriva do nome. Ver lib/auth.js.
  const identity = await auth.verify(msg.token, name);
  if (!identity) {
    send(ws, { type: 'error', code: 'auth_failed', message: 'token inválido ou ausente' });
    ws.close(4003, 'auth failed');
    return;
  }

  const map = String(msg.map || 'cidade').slice(0, 32);
  const channel = clamp(parseInt(msg.channel, 10) || 1, 1, 99);
  const level = clamp(parseInt(msg.level, 10) || 1, 1, 9999);

  // Reconexão amigável: se já existe um jogador com o mesmo nome nesta
  // sala (ex.: caiu e voltou rápido), a conexão antiga é substituída.
  const roomKey = `${map}:${channel}`;
  const existing = rooms.findByName(roomKey, name);
  if (existing && existing.id !== session.id) {
    send(existing.ws, { type: 'error', code: 'replaced', message: 'sessão substituída por nova conexão' });
    existing.ws.close(4001, 'replaced');
    rooms.removePlayer(existing.id);
    if (existing.ws.session) existing.ws.session.player = null;
  }

  // Posição inicial: a sugerida pelo cliente é aceita apenas como ponto
  // de nascimento e SEMPRE limitada aos limites do mapa.
  const spawnX = config.mapWidthPx / 2;
  const spawnY = config.mapHeightPx / 2;
  const player = {
    id: session.id,
    uid: identity.uid,
    name,
    level,
    map,
    channel,
    roomKey,
    x: clamp(Number(msg.x) || spawnX, 0, config.mapWidthPx),
    y: clamp(Number(msg.y) || spawnY, 0, config.mapHeightPx),
    vx: 0,
    vy: 0,
    dir: VALID_DIRS.has(msg.dir) ? msg.dir : 'sul',
    anim: 'idle',
    ws,
  };

  session.player = player;
  clearTimeout(session.joinTimer);
  const room = rooms.addPlayer(player);

  send(ws, {
    type: 'joined',
    id: player.id,
    room: room.key,
    authMode: auth.mode,
    tickRateHz: config.tickRateHz,
    map: { widthPx: config.mapWidthPx, heightPx: config.mapHeightPx, tileSizePx: config.tileSizePx },
    you: publicPlayer(player),
    players: [...room.players.values()].map(publicPlayer),
  });
  broadcastPresence(room);
}

// -------------------------------------------------------------- Move ------

// O cliente envia a INTENÇÃO de movimento: direção + velocidade desejada
// (vx, vy em px/s) — ou { dir, moving:false } para parar.
// O servidor limita a velocidade ao máximo permitido e guarda a intenção;
// quem integra a posição é o tick, nunca o cliente.
function handleMove(ws, session, msg) {
  const p = session.player;
  if (!p) return;

  let vx = Number(msg.vx) || 0;
  let vy = Number(msg.vy) || 0;
  if (msg.moving === false) {
    vx = 0;
    vy = 0;
  }

  // Validação de velocidade: limita a magnitude ao máximo do servidor.
  const mag = Math.hypot(vx, vy);
  if (mag > config.maxSpeedPxS) {
    const scale = config.maxSpeedPxS / mag;
    vx *= scale;
    vy *= scale;
  }
  p.vx = vx;
  p.vy = vy;

  if (VALID_DIRS.has(msg.dir)) {
    p.dir = msg.dir;
  } else if (mag > 0) {
    // Deriva a direção dominante da velocidade, se o cliente não mandou.
    p.dir = Math.abs(vx) > Math.abs(vy) ? (vx > 0 ? 'leste' : 'oeste') : vy > 0 ? 'sul' : 'norte';
  }
}

// -------------------------------------------------------------- Chat ------

function handleChat(ws, session, msg) {
  const p = session.player;
  if (!p) return;

  const text = String(msg.text || '').trim().slice(0, config.chatMaxChars);
  if (!text) return;

  if (!session.chatLimiter.allow()) {
    send(ws, { type: 'error', code: 'chat_rate_limit', message: 'muitas mensagens; aguarde um pouco' });
    return;
  }

  const scope = msg.scope === 'global' ? 'global' : 'room';
  const payload = {
    type: 'chat',
    scope,
    room: p.roomKey,
    from: { id: p.id, name: p.name },
    text,
    ts: Date.now(),
  };
  if (scope === 'global') {
    broadcastAll(payload);
  } else {
    const room = rooms.roomOf(p);
    if (room) broadcastRoom(room, payload);
  }
}

// --------------------------------------------------------------- Tick -----

// Loop autoritativo: integra as intenções de movimento, aplica os limites
// do mapa (clamp simples nesta fundação) e transmite o estado da sala.
let lastTick = Date.now();
setInterval(() => {
  const now = Date.now();
  const dt = Math.min((now - lastTick) / 1000, 0.25); // trava picos de dt
  lastTick = now;

  for (const room of rooms.rooms.values()) {
    let anyMoving = false;
    for (const p of room.players.values()) {
      if (p.vx !== 0 || p.vy !== 0) {
        anyMoving = true;
        p.x = clamp(p.x + p.vx * dt, 0, config.mapWidthPx);
        p.y = clamp(p.y + p.vy * dt, 0, config.mapHeightPx);
        p.anim = 'walk';
      } else if (p.anim !== 'idle') {
        p.anim = 'idle';
        anyMoving = true; // garante um último broadcast com anim idle
      }
    }
    // Broadcast a cada tick enquanto houver gente na sala — o cliente
    // interpola entre os pacotes. (Otimização futura: enviar só em mudança.)
    void anyMoving;
    broadcastRoom(room, {
      type: 'state',
      room: room.key,
      ts: now,
      players: [...room.players.values()].map(publicPlayer),
    });
  }
}, Math.round(1000 / config.tickRateHz));

// Heartbeat: derruba conexões mortas (aba fechada sem close limpo etc.).
const heartbeat = setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.isAlive === false) {
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    ws.ping();
  }
}, 30000);

// -------------------------------------------------------------- Start -----

httpServer.listen(config.port, () => {
  console.log(`[harcal-server] ouvindo na porta ${config.port} (HTTP + WebSocket)`);
  console.log(`[harcal-server] tick ${config.tickRateHz} Hz | velocidade máx ${config.maxSpeedPxS} px/s | mapa ${config.mapWidthTiles}x${config.mapHeightTiles} tiles`);
  if (auth.mode === 'dev') {
    console.log('[harcal-server] ATENÇÃO: autenticação em MODO DEV (sem FIREBASE_PROJECT_ID) — somente para teste local!');
  } else {
    console.log(`[harcal-server] autenticação Firebase ativa (projeto ${config.firebaseProjectId})`);
  }
});

function shutdown(signal) {
  console.log(`[harcal-server] encerrando (${signal})...`);
  clearInterval(heartbeat);
  for (const ws of wss.clients) ws.close(1001, 'server shutdown');
  httpServer.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
