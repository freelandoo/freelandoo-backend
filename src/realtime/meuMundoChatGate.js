// src/realtime/meuMundoChatGate.js — servidores do jogo S10: travas do chat Global.
//
// O Global é POR SERVIDOR (cada processo de jogo tem a sua sala no chat ao vivo
// e entrega só a quem está nele) e nunca passa pela ponte (gameBridge). Aqui,
// tudo em memória do processo, sem banco:
//   - 1 mensagem a cada 3 s por pessoa (10 s com o modo lento ligado);
//   - modo lento automático: liga acima de SLOW_ON mensagens/s (média de 5 s) e
//     só desliga abaixo de SLOW_OFF, depois de ficar ligado pelo menos 30 s;
//   - quem insiste acima do limite (STRIKES recusas em 30 s) fica sem falar
//     por MUTE_MS;
//   - entrega agrupada: as linhas vão para uma fila por destinatário e saem a
//     cada 100 ms. Cliente que mandou "chatv" (aviso do cliente novo) recebe um "chats"
//     (lista) por rodada; o cliente antigo segue recebendo um "chat" por linha.
// A recusa leva `code` + `key` (chave do i18n do front) + `error` (fallback pt)
// + `wait` (segundos).

const presence = require("./meuMundoPresence");

const num = (v, d) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d);
const CFG = {
  intervalMs: num(process.env.MM_CHAT_INTERVAL_MS, 3000),
  slowIntervalMs: num(process.env.MM_CHAT_SLOW_INTERVAL_MS, 10000),
  slowOn: num(process.env.MM_CHAT_SLOW_ON, 8), // mensagens/s no servidor
  slowOff: num(process.env.MM_CHAT_SLOW_OFF, 4),
  slowMinMs: 30000,
  rateWindowMs: 5000,
  strikes: num(process.env.MM_CHAT_STRIKES, 3),
  strikeWindowMs: 30000,
  muteMs: num(process.env.MM_CHAT_MUTE_MS, 3 * 60 * 1000),
  flushMs: 100,
  maxQueue: 40, // por destinatário e rodada; acima disso a mais antiga cai
};

const people = new Map(); // userId → { last, strikes: number[], mutedUntil }
let accepted = []; // instantes das mensagens aceitas (janela de 5 s)
let slow = { on: false, since: 0 };

function rate(now) {
  const from = now - CFG.rateWindowMs;
  if (accepted.length && accepted[0] < from) accepted = accepted.filter((t) => t >= from);
  return accepted.length / (CFG.rateWindowMs / 1000);
}

function updateSlow(now) {
  const r = rate(now);
  if (!slow.on && r > CFG.slowOn) slow = { on: true, since: now };
  else if (slow.on && r < CFG.slowOff && now - slow.since >= CFG.slowMinMs) slow = { on: false, since: now };
  return slow.on;
}

const secs = (ms) => Math.max(1, Math.ceil(ms / 1000));

function refuse(code, wait) {
  if (code === "mute_temp") {
    return { error: "Você está sem falar no chat por um tempo.", code, key: "chMuted", wait, statusCode: 429 };
  }
  if (code === "slow_mode") {
    return { error: "O chat está no modo lento. Espere alguns segundos.", code, key: "chSlowMode", wait, statusCode: 429 };
  }
  return { error: "Calma! Espere alguns segundos para mandar outra.", code: "slow", key: "chSlow", wait, statusCode: 429 };
}

/**
 * Pode mandar agora? null = sim (e já conta a mensagem); senão a recusa.
 * Chamar ANTES de qualquer banco: é a trava que segura a enxurrada.
 */
function check(userId, now = Date.now()) {
  const id = String(userId || "");
  if (!id) return refuse("slow", 1);
  let p = people.get(id);
  if (!p) {
    p = { last: 0, strikes: [], mutedUntil: 0 };
    people.set(id, p);
  }
  if (p.mutedUntil > now) return refuse("mute_temp", secs(p.mutedUntil - now));
  const isSlow = updateSlow(now);
  const gap = isSlow ? CFG.slowIntervalMs : CFG.intervalMs;
  if (p.last && now - p.last < gap) {
    p.strikes = p.strikes.filter((t) => now - t < CFG.strikeWindowMs);
    p.strikes.push(now);
    if (p.strikes.length >= CFG.strikes) {
      p.strikes = [];
      p.mutedUntil = now + CFG.muteMs;
      return refuse("mute_temp", secs(CFG.muteMs));
    }
    return refuse(isSlow ? "slow_mode" : "slow", secs(gap - (now - p.last)));
  }
  p.last = now;
  accepted.push(now);
  updateSlow(now);
  return null;
}

/** A mensagem aceita não chegou a sair (moderação recusou, banco falhou): devolve a vez. */
function undo(userId, now = Date.now()) {
  const p = people.get(String(userId || ""));
  if (!p || !p.last) return;
  const i = accepted.lastIndexOf(p.last);
  if (i >= 0) accepted.splice(i, 1);
  p.last = 0;
  updateSlow(now);
}

// ─── Entrega agrupada (100 ms) ──────────────────────────────────────────────
const batchClients = new WeakSet(); // clientes do Colyseus que entendem "chats"
const queue = new Map(); // userId → linhas
let timer = null;

/** Na entrada da sala: o cliente novo avisa que entende a lista ("chats"). */
function noteClient(client, options) {
  if (client && options && options.chatBatch) batchClients.add(client);
}

function clientOf(userId) {
  const p = presence.get(userId);
  if (!p || !p.room || !Array.isArray(p.room.clients)) return null;
  return p.room.clients.find((c) => c.sessionId === p.sessionId) || null;
}

function flush() {
  timer = null;
  if (!queue.size) return 0;
  const batch = [...queue];
  queue.clear();
  let frames = 0;
  for (const [userId, lines] of batch) {
    const c = clientOf(userId);
    if (!c) continue;
    try {
      if (batchClients.has(c)) {
        c.send("chats", lines);
        frames++;
      } else {
        for (const l of lines) c.send("chat", l);
        frames += lines.length;
      }
    } catch (_) {
      /* cliente saindo: a linha some com ele */
    }
  }
  return frames;
}

/** Põe a linha na fila de `userId`; sai na próxima rodada de 100 ms. */
function enqueue(userId, line) {
  if (!userId || !line) return false;
  const id = String(userId);
  let lines = queue.get(id);
  if (!lines) queue.set(id, (lines = []));
  lines.push(line);
  if (lines.length > CFG.maxQueue) lines.shift();
  if (!timer) {
    timer = setTimeout(flush, CFG.flushMs);
    if (timer.unref) timer.unref();
  }
  return true;
}

/** Estado para o painel/teste. */
function stats(now = Date.now()) {
  return { slow: updateSlow(now), rate: rate(now), people: people.size, queued: queue.size };
}

/** Limpa quem não fala há muito (chamado de tempos em tempos). */
function sweep(now = Date.now()) {
  for (const [id, p] of people) {
    if (p.mutedUntil <= now && now - p.last > 10 * 60 * 1000) people.delete(id);
  }
}
const sweeper = setInterval(sweep, 5 * 60 * 1000);
if (sweeper.unref) sweeper.unref();

/** Só teste: zera tudo. */
function _reset() {
  people.clear();
  accepted = [];
  slow = { on: false, since: 0 };
  queue.clear();
  if (timer) clearTimeout(timer);
  timer = null;
}

module.exports = { check, undo, enqueue, flush, noteClient, stats, sweep, CFG, _reset };
