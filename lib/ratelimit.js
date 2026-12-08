'use strict';

// Limitador de taxa simples por janela deslizante (sliding window).
// Usado no chat para evitar flood. Um limiter por jogador.

class RateLimiter {
  constructor(maxCount, windowMs) {
    this.maxCount = maxCount;
    this.windowMs = windowMs;
    this.timestamps = [];
  }

  // Retorna true se a ação é permitida agora (e a registra).
  allow(now = Date.now()) {
    const cutoff = now - this.windowMs;
    while (this.timestamps.length && this.timestamps[0] <= cutoff) {
      this.timestamps.shift();
    }
    if (this.timestamps.length >= this.maxCount) return false;
    this.timestamps.push(now);
    return true;
  }
}

module.exports = { RateLimiter };
