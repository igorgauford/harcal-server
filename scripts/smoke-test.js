'use strict';

// ============================================================================
// Smoke test do harcal-server.
//
// Sobe o servidor num processo filho (porta de teste), conecta DOIS
// clientes WebSocket, coloca os dois na mesma sala, move um deles e
// verifica se o outro recebe as atualizações de posição autoritativas.
// Também confere presença e o chat de sala.
//
// Uso:  npm run smoke        (ou: node scripts/smoke-test.js)
// Sai com código 0 se tudo passar, 1 se algo falhar.
// ============================================================================

const { spawn } = require('child_process');
const http = require('http');
const path = require('path');
const WebSocket = require('ws');

const PORT = process.env.SMOKE_PORT || 18099;
const BASE = `http://127.0.0.1:${PORT}`;
const WS_URL = `ws://127.0.0.1:${PORT}/ws`;

function fail(msg) {
  console.error(`[smoke] FALHOU: ${msg}`);
  process.exitCode = 1;
  throw new Error(msg);
}

function waitForHealth(timeoutMs = 10000) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const tryOnce = () => {
      http
        .get(`${BASE}/health`, (res) => {
          let data = '';
          res.on('data', (c) => (data += c));
          res.on('end', () => {
            try {
              const json = JSON.parse(data);
              if (json.ok) return resolve(json);
            } catch (_e) { /* tenta de novo */ }
            retry();
          });
        })
        .on('error', retry);
    };
    const retry = () => {
      if (Date.now() - start > timeoutMs) return reject(new Error('servidor não respondeu ao /health'));
      setTimeout(tryOnce, 150);
    };
    tryOnce();
  });
}

// Cliente de teste mínimo: guarda as mensagens recebidas e permite
// esperar por um tipo/condição com timeout.
function makeClient(name) {
  const ws = new WebSocket(WS_URL);
  const received = [];
  const waiters = [];
  ws.on('message', (data) => {
    let msg;
    try { msg = JSON.parse(data.toString()); } catch (_e) { return; }
    received.push(msg);
    for (let i = waiters.length - 1; i >= 0; i--) {
      if (waiters[i].pred(msg)) {
        const w = waiters.splice(i, 1)[0];
        clearTimeout(w.timer);
        w.resolve(msg);
      }
    }
  });
  return {
    ws,
    received,
    name,
    open: () =>
      new Promise((resolve, reject) => {
        ws.once('open', resolve);
        ws.once('error', reject);
      }),
    send: (obj) => ws.send(JSON.stringify(obj)),
    waitFor: (pred, timeoutMs = 5000, label = 'mensagem') =>
      new Promise((resolve, reject) => {
        // Primeiro procura no que já chegou.
        const found = received.find(pred);
        if (found) return resolve(found);
        const timer = setTimeout(() => reject(new Error(`timeout esperando ${label}`)), timeoutMs);
        waiters.push({ pred, resolve, timer });
      }),
    close: () => ws.close(),
  };
}

async function main() {
  console.log(`[smoke] subindo o servidor na porta ${PORT}...`);
  const serverProc = spawn('node', [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT: String(PORT) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  serverProc.stdout.on('data', (d) => process.stdout.write(`[server] ${d}`));
  serverProc.stderr.on('data', (d) => process.stderr.write(`[server:err] ${d}`));

  try {
    const health = await waitForHealth();
    console.log(`[smoke] /health ok: ${JSON.stringify(health)}`);
    if (health.authMode !== 'dev') fail(`authMode esperado "dev" no teste, veio "${health.authMode}"`);

    // --- Cliente A e B entram na mesma sala (cidade, canal 1) ---
    const a = makeClient('TesteA');
    const b = makeClient('TesteB');
    await Promise.all([a.open(), b.open()]);

    a.send({ type: 'join', name: 'TesteA', level: 10, map: 'cidade', channel: 1, x: 1000, y: 1000 });
    const joinedA = await a.waitFor((m) => m.type === 'joined', 5000, 'joined de A');
    console.log(`[smoke] A entrou na sala ${joinedA.room} em (${joinedA.you.x}, ${joinedA.you.y})`);

    b.send({ type: 'join', name: 'TesteB', level: 12, map: 'cidade', channel: 1, x: 1100, y: 1000 });
    const joinedB = await b.waitFor((m) => m.type === 'joined', 5000, 'joined de B');
    if (!joinedB.players.some((p) => p.name === 'TesteA')) {
      fail('B não viu A na lista de jogadores ao entrar');
    }
    console.log('[smoke] B entrou e já vê A na sala');

    // Presença: A deve ser avisado de que B entrou.
    await a.waitFor(
      (m) => m.type === 'presence' && m.players.some((p) => p.name === 'TesteB'),
      5000,
      'presence de B para A'
    );
    console.log('[smoke] A recebeu a presença de B');

    // --- Movimento: A anda para leste; B tem que ver a posição mudar ---
    const startX = joinedA.you.x;
    a.send({ type: 'move', dir: 'leste', vx: 200, vy: 0 });
    const state = await b.waitFor(
      (m) =>
        m.type === 'state' &&
        m.players.some((p) => p.name === 'TesteA' && p.x > startX + 20 && p.dir === 'leste' && p.anim === 'walk'),
      5000,
      'state com A andando para leste'
    );
    const pa = state.players.find((p) => p.name === 'TesteA');
    console.log(`[smoke] B viu A se mover: x ${startX} -> ${pa.x} (dir=${pa.dir}, anim=${pa.anim})`);

    // A para; o estado deve voltar a idle.
    a.send({ type: 'move', moving: false, vx: 0, vy: 0 });
    await b.waitFor(
      (m) => m.type === 'state' && m.players.some((p) => p.name === 'TesteA' && p.anim === 'idle'),
      5000,
      'state com A parado (idle)'
    );
    console.log('[smoke] B viu A parar (anim=idle)');

    // Validação de velocidade: intenção absurda não pode teleportar.
    const before = (await b.waitFor((m) => m.type === 'state', 5000, 'state atual')).players.find(
      (p) => p.name === 'TesteA'
    );
    a.send({ type: 'move', dir: 'leste', vx: 999999, vy: 0 });
    await new Promise((r) => setTimeout(r, 600));
    const after = b.received
      .filter((m) => m.type === 'state')
      .pop()
      .players.find((p) => p.name === 'TesteA');
    const dx = after.x - before.x;
    if (dx > 240 * 0.6 + 30) fail(`validação de velocidade falhou: A andou ${dx}px em ~0,6s`);
    console.log(`[smoke] velocidade limitada pelo servidor (andou ${dx}px em ~0,6s com intenção absurda)`);
    a.send({ type: 'move', moving: false, vx: 0, vy: 0 });

    // --- Chat de sala: A fala, B recebe ---
    a.send({ type: 'chat', scope: 'room', text: 'Olá do teste!' });
    const chat = await b.waitFor(
      (m) => m.type === 'chat' && m.from.name === 'TesteA' && m.text === 'Olá do teste!',
      5000,
      'chat de A para B'
    );
    console.log(`[smoke] B recebeu o chat de A: "${chat.text}"`);

    a.close();
    b.close();
    console.log('[smoke] PASSOU — servidor, salas, presença, movimento autoritativo e chat OK.');
  } finally {
    serverProc.kill('SIGTERM');
  }
}

main().catch((err) => {
  console.error(`[smoke] ERRO: ${err.message}`);
  process.exit(1);
});
