'use strict';

// Gerenciamento de salas (rooms).
//
// Uma sala é identificada por mapa + canal: chave "<map>:<channel>"
// (ex.: "cidade:1"). Jogadores na mesma sala se veem e conversam pelo
// chat de sala; o chat global atravessa todas as salas.
//
// O estado aqui é VOLÁTIL (memória): posições e presença vivem enquanto o
// servidor está no ar. A persistência do jogo (inventário, equipamentos,
// progresso) continua no Firestore, salva pelo cliente, nesta etapa —
// ver README.md, seção "Limites desta fundação".

class Room {
  constructor(key, map, channel) {
    this.key = key;
    this.map = map;
    this.channel = channel;
    this.players = new Map(); // sessionId -> player
  }
}

class RoomManager {
  constructor() {
    this.rooms = new Map(); // key -> Room
    this.players = new Map(); // sessionId -> player (índice global)
  }

  static keyFor(map, channel) {
    return `${map}:${channel}`;
  }

  getOrCreateRoom(map, channel) {
    const key = RoomManager.keyFor(map, channel);
    let room = this.rooms.get(key);
    if (!room) {
      room = new Room(key, map, channel);
      this.rooms.set(key, room);
    }
    return room;
  }

  addPlayer(player) {
    const room = this.getOrCreateRoom(player.map, player.channel);
    room.players.set(player.id, player);
    this.players.set(player.id, player);
    player.roomKey = room.key;
    return room;
  }

  removePlayer(sessionId) {
    const player = this.players.get(sessionId);
    if (!player) return null;
    this.players.delete(sessionId);
    const room = this.rooms.get(player.roomKey);
    if (room) {
      room.players.delete(sessionId);
      if (room.players.size === 0) this.rooms.delete(room.key);
    }
    return player;
  }

  // Encontra um jogador pelo nome (case-insensitive) dentro de uma sala —
  // usado para tratar entradas duplicadas (reconexão) com elegância.
  findByName(roomKey, name) {
    const room = this.rooms.get(roomKey);
    if (!room) return null;
    const target = String(name).toLowerCase();
    for (const p of room.players.values()) {
      if (p.name.toLowerCase() === target) return p;
    }
    return null;
  }

  roomOf(player) {
    return this.rooms.get(player.roomKey) || null;
  }

  *allPlayers() {
    yield* this.players.values();
  }

  stats() {
    return { rooms: this.rooms.size, players: this.players.size };
  }
}

// Formato público de um jogador nas mensagens de estado/presença.
// Payload pensado para interpolação no cliente: posição, direção,
// estado de animação, nome e nível — nada além do necessário.
function publicPlayer(p) {
  return {
    id: p.id,
    name: p.name,
    level: p.level,
    x: Math.round(p.x),
    y: Math.round(p.y),
    dir: p.dir,
    anim: p.anim,
  };
}

module.exports = { RoomManager, publicPlayer };
