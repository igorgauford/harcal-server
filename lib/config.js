'use strict';

// Configuração do servidor — tudo via variáveis de ambiente, com padrões
// sensatos para rodar local. Ver README.md para a lista completa.

function intFromEnv(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = parseInt(raw, 10);
  return Number.isFinite(n) ? n : fallback;
}

const config = {
  // Porta HTTP + WebSocket (o Render injeta PORT automaticamente).
  port: intFromEnv('PORT', 8080),

  // Taxa de atualização do estado do mundo (broadcasts por segundo).
  // 12 Hz é um bom equilíbrio entre fluidez e banda no plano gratuito;
  // o cliente interpola entre atualizações.
  tickRateHz: intFromEnv('TICK_RATE_HZ', 12),

  // Velocidade máxima aceita do jogador, em pixels por segundo.
  // O mundo usa tile renderizado de 48px; 240 px/s = 5 tiles/s.
  maxSpeedPxS: intFromEnv('MAX_SPEED_PX_S', 240),

  // Tamanho padrão do mapa (a cidade atual é 100x100 tiles).
  // Serve para o clamp simples de limites nesta fundação; na v36 cada
  // mapa terá metadados próprios (e colisão de tiles de verdade).
  mapWidthTiles: intFromEnv('MAP_WIDTH_TILES', 100),
  mapHeightTiles: intFromEnv('MAP_HEIGHT_TILES', 100),
  tileSizePx: intFromEnv('TILE_SIZE_PX', 48),

  // Chat: mesmo limite de 200 caracteres do chat atual do jogo.
  chatMaxChars: intFromEnv('CHAT_MAX_CHARS', 200),
  // Rate limit de chat: no máximo N mensagens por janela (ms) por jogador.
  chatRateCount: intFromEnv('CHAT_RATE_COUNT', 6),
  chatRateWindowMs: intFromEnv('CHAT_RATE_WINDOW_MS', 10000),

  // Tempo (ms) que uma conexão pode ficar sem enviar o "join".
  joinTimeoutMs: intFromEnv('JOIN_TIMEOUT_MS', 10000),

  // Projeto Firebase para validar ID tokens (ex.: "igor-gauford-portfolio").
  // Se NÃO for configurado, o servidor roda em MODO DEV de autenticação
  // (aceita qualquer token / nenhum token) — SOMENTE para teste local.
  firebaseProjectId: process.env.FIREBASE_PROJECT_ID || null,
};

config.mapWidthPx = config.mapWidthTiles * config.tileSizePx;
config.mapHeightPx = config.mapHeightTiles * config.tileSizePx;
config.authMode = config.firebaseProjectId ? 'firebase' : 'dev';

module.exports = config;
