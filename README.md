# Harcal Stone Online — Servidor Multiplayer (fundação v34)

Servidor autoritativo do jogo **Harcal Stone Online**, em Node.js + WebSocket
(biblioteca `ws`, sem framework pesado). Ele nasce para tirar a autoridade do
navegador aos poucos: nesta fundação, o servidor já é a autoridade sobre
**posição, presença e chat**. O cliente envia **intenções** — nunca resultados —
e o servidor valida, simula e transmite o estado oficial.

O jogo continua hospedado no GitHub Pages
([igorgauford.github.io](https://igorgauford.github.io/)) e a persistência
continua no Firebase Firestore. Este servidor é um processo separado, pensado
para rodar num plano gratuito de nuvem (Render/Railway/Fly) quando formos
publicar.

---

## Arquitetura

```
Cliente (site, Canvas)                Servidor (este projeto)
─────────────────────                 ────────────────────────
login Google (Firebase Auth)          valida o ID token (lib/auth.js)
        │                             ┌──────────────────────────────┐
        └──── WebSocket (intenções) ──►│ tick autoritativo (12 Hz)    │
              ◄── estado oficial ──────│ valida velocidade e limites │
                                       │ salas por mapa + canal      │
                                       │ presença + chat             │
                                       └──────────────────────────────┘
save (minaGame) ──► Firestore          estado em memória (volátil)
```

### Arquivos

| Arquivo | Papel |
|---|---|
| `server.js` | Processo principal: HTTP + WebSocket na mesma porta, loop de tick, handlers de mensagens, heartbeat. |
| `lib/config.js` | Toda a configuração via variáveis de ambiente. |
| `lib/auth.js` | Autenticação **substituível**: valida Firebase ID token (só com módulos nativos do Node) ou modo dev local. |
| `lib/rooms.js` | Salas por `mapa:canal`, jogadores conectados, presença. |
| `lib/ratelimit.js` | Limitador de taxa (janela deslizante) usado no chat. |
| `scripts/smoke-test.js` | Teste automático de ponta a ponta (sobe o servidor e conecta 2 clientes). |

### Conceitos

- **Sala (room):** chave `"<mapa>:<canal>"`, ex.: `cidade:1`. Quem está na
  mesma sala se vê e usa o chat de sala. O chat global atravessa todas as salas.
- **Tick autoritativo:** a cada `1000 / TICK_RATE_HZ` ms o servidor integra as
  intenções de movimento guardadas, limita as posições aos limites do mapa e
  transmite o estado da sala. O cliente interpola entre pacotes (payload já
  traz posição, direção e estado de animação, prontos para interpolar).
- **Intenção de movimento:** o cliente manda direção + velocidade desejada.
  O servidor limita a magnitude à velocidade máxima (`MAX_SPEED_PX_S`) e é
  ele quem move o jogador. Intenção absurda (ex.: 999999 px/s) é cortada.
- **Reconexão:** ao entrar, o cliente informa o nome do personagem. Se já
  existir um jogador com o mesmo nome na mesma sala (conexão antiga caída),
  a conexão antiga é encerrada com o código `4001 (replaced)` e a nova assume.

### Limites desta fundação (importante)

- O estado do servidor é **em memória**: posições e presença somem se o
  processo reiniciar. Isso é esperado nesta etapa.
- A **persistência continua no Firestore, salva pelo cliente** (campo
  `minaGame`), como é hoje. Inventário, equipamentos, ouro, drops e progresso
  ainda NÃO são validados pelo servidor — essa fronteira muda na v36, sistema
  por sistema, sem quebrar o que já funciona.
- A validação de movimento usa **clamp simples de limites do mapa**
  (retângulo `MAP_WIDTH_TILES × MAP_HEIGHT_TILES`). Colisão de tiles de
  verdade entra na v36, junto com os metadados por mapa.

---

## Protocolo (JSON)

Conexão WebSocket em `ws://<host>:<porta>/ws` (o upgrade é aceito em qualquer
caminho). Todas as mensagens são JSON com o campo `type`.

### Cliente → Servidor

**Entrar numa sala** — deve ser a primeira mensagem (em até 10 s):

```json
{ "type": "join", "name": "Kahvalo", "level": 150, "map": "cidade", "channel": 1,
  "x": 2400, "y": 2600, "dir": "sul", "token": "<firebase-id-token>" }
```

- `name` (obrigatório): nome do personagem (até 32 caracteres).
- `map` / `channel`: sala desejada (padrões: `cidade` / `1`).
- `x` / `y`: posição de nascimento sugerida — o servidor limita aos limites do mapa.
- `token`: Firebase ID token. **Obrigatório quando o servidor roda com
  `FIREBASE_PROJECT_ID`**; no modo dev local é ignorado.

**Intenção de movimento:**

```json
{ "type": "move", "dir": "leste", "vx": 200, "vy": 0 }
{ "type": "move", "moving": false, "vx": 0, "vy": 0 }
```

- `vx` / `vy`: velocidade desejada em px/s. O servidor limita a magnitude a
  `MAX_SPEED_PX_S`. `dir` aceita `sul | norte | leste | oeste`; se ausente, é
  derivada da velocidade.

**Chat:**

```json
{ "type": "chat", "scope": "room", "text": "alguém na mina?" }
{ "type": "chat", "scope": "global", "text": "bom dia, Harcal!" }
```

- Máximo de 200 caracteres (mesmo limite do chat atual do jogo) e rate limit
  de 6 mensagens a cada 10 s por jogador (configurável).

**Ping:** `{ "type": "ping", "ts": 123 }` → responde `pong`.

### Servidor → Cliente

| Tipo | Quando | Conteúdo |
|---|---|---|
| `joined` | após o join aceito | `id` da sessão, `room`, suas infos, lista de jogadores da sala, tamanho do mapa e `tickRateHz`. |
| `presence` | alguém entra/sai da sala | lista atualizada de jogadores da sala. |
| `state` | a cada tick | `ts` + lista de jogadores da sala: `{ id, name, level, x, y, dir, anim }` (`anim`: `idle` ou `walk`). |
| `chat` | mensagem de chat | `scope`, `room`, `from { id, name }`, `text`, `ts`. |
| `pong` | resposta ao ping | eco do `ts` + `serverTs`. |
| `error` | algo deu errado | `code` + `message`. Códigos: `bad_json`, `bad_name`, `auth_failed`, `already_joined`, `join_timeout`, `chat_rate_limit`, `replaced`, `unknown_type`, `internal`. |

Códigos de fechamento WebSocket usados: `1001` desligamento do servidor,
`4000` timeout de join, `4001` sessão substituída (reconexão), `4002` nome
inválido, `4003` autenticação falhou.

---

## Como rodar localmente

Requer Node.js 18+ (testado com Node 24).

```bash
cd harcal-server
npm install
npm start            # sobe em http://localhost:8080 (health: /health)
```

Teste automático (sobe o servidor numa porta de teste, conecta dois
clientes, move um e confere se o outro vê — além de presença, chat e o
limite de velocidade):

```bash
npm run smoke
```

Sem nenhuma configuração extra, o servidor roda em **modo dev de
autenticação** (aceita qualquer nome, sem token) e avisa isso no console.
Serve para testar na própria máquina — **nunca** usar assim em público.

Para testar com autenticação de verdade:

```bash
FIREBASE_PROJECT_ID=igor-gauford-portfolio npm start
```

Nesse modo, o `join` precisa trazer um Firebase ID token válido do projeto
(o cliente obtém com `getIdToken()` após o login Google). A validação é
feita em `lib/auth.js` só com módulos nativos do Node (assinatura RS256
contra as chaves públicas do Google, `aud`, `iss`, `exp`, `sub`).

## Variáveis de ambiente

| Variável | Padrão | O que faz |
|---|---|---|
| `PORT` | `8080` | Porta HTTP + WebSocket. No Render é injetada automaticamente. |
| `TICK_RATE_HZ` | `12` | Broadcasts de estado por segundo. |
| `MAX_SPEED_PX_S` | `240` | Velocidade máxima aceita do jogador (px/s). |
| `MAP_WIDTH_TILES` | `100` | Largura do mapa para o clamp de limites. |
| `MAP_HEIGHT_TILES` | `100` | Altura do mapa para o clamp de limites. |
| `TILE_SIZE_PX` | `48` | Tamanho do tile renderizado (px). |
| `CHAT_MAX_CHARS` | `200` | Tamanho máximo de cada mensagem de chat. |
| `CHAT_RATE_COUNT` | `6` | Mensagens de chat permitidas por janela. |
| `CHAT_RATE_WINDOW_MS` | `10000` | Janela do rate limit de chat (ms). |
| `JOIN_TIMEOUT_MS` | `10000` | Tempo máximo para a conexão enviar o `join`. |
| `FIREBASE_PROJECT_ID` | _(vazio)_ | Se definido, ativa a validação de Firebase ID token. Vazio = modo dev. |

---

## Publicação no plano gratuito (Render)

Ainda **não publicado** — quando formos publicar, o passo a passo é:

1. Criar a conta no Render (plano gratuito) e um **Web Service** apontando
   para este repositório/pasta.
2. Configurações do serviço:
   - **Build Command:** `npm install`
   - **Start Command:** `npm start`
   - **Variável `PORT`:** o Render injeta sozinho — o servidor já lê `PORT`.
   - **Variável `FIREBASE_PROJECT_ID`:** `igor-gauford-portfolio` (para a
     autenticação valer em produção; sem ela o servidor fica em modo dev!).
3. O endereço vira algo como `wss://harcal-server.onrender.com/ws`, que o
   cliente do jogo vai usar para conectar.

**Comportamento do plano gratuito (esperado, não é defeito):**

- O serviço **dorme após ~15 min sem uso**. A primeira conexão depois disso
  sofre um **cold start** (o serviço acorda; pode levar de ~30 s a 1 min).
  O cliente precisa tolerar essa espera ao conectar/reconectar.
- Recursos são pequenos (CPU/RAM limitados) — suficientes para esta fase de
  fundação e testes com poucos jogadores.
- Como o estado é em memória, **toda reinicialização do serviço zera
  posições e presença** (ninguém perde progresso: o save continua no
  Firestore).

Alternativas gratuitas equivalentes (Railway, Fly.io) usam os mesmos
comandos de build/start e a mesma variável `PORT`.

---

## Próximos passos — v36 (sincronização completa)

Sobre esta fundação, a v36 traz, nesta ordem sugerida:

1. **Cliente integrado:** o jogo conecta no servidor ao entrar (com o ID
   token do login Google), entra na sala do mapa/canal atual e passa a
   desenhar os outros jogadores a partir do `state` (com interpolação).
2. **Metadados por mapa no servidor:** tamanhos reais de cada mapa
   (cidade 100×100, Floresta 150×150, Caverna 80×80, Deserto 200×150 etc.)
   e **colisão de tiles** na validação de movimento.
3. **Monstros sincronizados:** spawn/respawn e posições de monstros passam
   a ser do servidor, iguais para todos na sala.
4. **Combate e drops validados:** o cliente pede a ação (intenção), o
   servidor decide acerto/dano/drop — nada de confiar em valores do navegador.
5. **Chat privado** (jogador → jogador), além do de sala e do global.
6. **Party, clãs e trocas** migrando para o servidor, com validação dos dois
   lados da troca.
7. **Persistência autoritativa (etapa final):** mover o save crítico
   (inventário, ouro, equipamentos) do Firestore-cliente para o servidor,
   sistema por sistema, mantendo o Firestore como espelho/backup durante a
   transição.
8. **Testes com várias conexões reais** de navegador ao mesmo tempo,
   incluindo reconexão no meio da partida e troca de mapa/canal.
