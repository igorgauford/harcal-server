'use strict';

// ============================================================================
// Módulo de autenticação — SUBSTITUÍVEL por design.
//
// O cliente do jogo já entra com a conta Google via Firebase Auth no site
// (projeto igor-gauford-portfolio). O fluxo pretendido em produção:
//
//   1. O cliente obtém um Firebase ID token (getIdToken()) após o login.
//   2. Ao conectar no WebSocket, envia esse token na mensagem "join".
//   3. O servidor valida o token aqui e usa o `uid` como identidade —
//      nunca confia no nome/nível que o cliente alega sem o token.
//
// Dois modos:
//   - "firebase": exige FIREBASE_PROJECT_ID configurado. Valida o JWT
//     (RS256) contra as chaves públicas do Google, confere aud/iss/exp/sub.
//     Implementado só com módulos nativos do Node (https + crypto), sem SDK.
//   - "dev": SEM projeto configurado. Aceita qualquer token (ou nenhum) e
//     deriva a identidade do nome informado. >>> SOMENTE PARA TESTE LOCAL <<<
//     Nunca usar em produção: qualquer um pode se passar por qualquer um.
//
// Para trocar a estratégia (ex.: usar o firebase-admin SDK, ou sessões
// próprias), basta substituir `createAuth` mantendo a interface:
//   auth.mode                 -> 'firebase' | 'dev'
//   auth.verify(token, name)  -> Promise<{ uid, email, name } | null>
// ============================================================================

const https = require('https');
const crypto = require('crypto');

const CERTS_URL =
  'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com';

let certCache = { certs: null, expiresAt: 0 };

function fetchCerts() {
  return new Promise((resolve, reject) => {
    https
      .get(CERTS_URL, (res) => {
        let data = '';
        res.on('data', (chunk) => (data += chunk));
        res.on('end', () => {
          try {
            const certs = JSON.parse(data);
            const m = /max-age=(\d+)/.exec(res.headers['cache-control'] || '');
            const ttlSec = m ? parseInt(m[1], 10) : 3600;
            certCache = { certs, expiresAt: Date.now() + ttlSec * 1000 };
            resolve(certs);
          } catch (err) {
            reject(err);
          }
        });
      })
      .on('error', reject);
  });
}

async function getCerts() {
  if (certCache.certs && Date.now() < certCache.expiresAt) return certCache.certs;
  return fetchCerts();
}

function b64urlToBuffer(s) {
  return Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
}

// Valida um Firebase ID token. Lança Error com o motivo se inválido.
async function verifyFirebaseIdToken(token, projectId) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) throw new Error('token malformado');

  const header = JSON.parse(b64urlToBuffer(parts[0]).toString('utf8'));
  const payload = JSON.parse(b64urlToBuffer(parts[1]).toString('utf8'));

  if (header.alg !== 'RS256' || !header.kid) throw new Error('cabeçalho do token inválido');

  const now = Math.floor(Date.now() / 1000);
  if (payload.aud !== projectId) throw new Error('aud inválido');
  if (payload.iss !== `https://securetoken.google.com/${projectId}`) {
    throw new Error('iss inválido');
  }
  if (!payload.sub) throw new Error('sub vazio');
  if (payload.exp <= now) throw new Error('token expirado');
  if (payload.iat > now + 300) throw new Error('iat no futuro');

  const certs = await getCerts();
  const pem = certs[header.kid];
  if (!pem) throw new Error('certificado do token não encontrado');

  const publicKey = new crypto.X509Certificate(pem).publicKey;
  const verifier = crypto.createVerify('RSA-SHA256');
  verifier.update(`${parts[0]}.${parts[1]}`);
  if (!verifier.verify(publicKey, b64urlToBuffer(parts[2]))) {
    throw new Error('assinatura inválida');
  }

  return { uid: payload.sub, email: payload.email || null, name: payload.name || null };
}

function createAuth(config) {
  if (config.firebaseProjectId) {
    return {
      mode: 'firebase',
      async verify(token, _claimedName) {
        if (!token) return null;
        try {
          return await verifyFirebaseIdToken(token, config.firebaseProjectId);
        } catch (_err) {
          return null;
        }
      },
    };
  }

  // ---- MODO DEV (somente teste local) ----
  return {
    mode: 'dev',
    async verify(_token, claimedName) {
      const name = String(claimedName || 'anon').slice(0, 32);
      return { uid: `dev:${name.toLowerCase()}`, email: null, name };
    },
  };
}

module.exports = { createAuth, verifyFirebaseIdToken };
