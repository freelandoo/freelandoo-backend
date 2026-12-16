/**
 * Limite de entrada e vaga de convite (servidores do jogo, fatia S7).
 *
 * Quem decide é o PRÓPRIO processo do jogo: a contagem é a dele (fonte única), e
 * conferir + reservar acontece no mesmo passo síncrono do Node, então duas entradas
 * ao mesmo tempo nunca pegam a mesma última vaga.
 *
 *   dentro   = quem está numa sala deste processo (rua, casa, centro, minijogo)
 *   pendente = quem passou pela porta e ainda não conectou (reserva de 30 s) ou
 *              aceitou um convite (vaga reservada por 60 s)
 *   total    = |dentro ∪ pendente|
 *
 * Entra público se `total < vaga_publica`; com convite aceito, se
 * `total < vaga_publica + vaga_convite`. Os dois números vêm de `mm_game_server`
 * (o batimento devolve a linha a cada 5 s; antes do primeiro, 1500 + 100).
 *
 * A trava vale só na ENTRADA do servidor (`enter`/`reconnect`): quem já está dentro
 * troca de sala, vai a um minijogo ou recarrega a página sem passar por ela.
 *
 * Sem `GAME_SERVER_ID` (produção de hoje) nada disto é ligado: `admit` sempre deixa.
 */
const crypto = require("crypto");

const DEFAULT_PUBLIC = 1500;
const DEFAULT_INVITE = 100;
const PUBLIC_HOLD_MS = 30 * 1000; // reserva do Colyseus (20 s) + folga
const INVITE_HOLD_MS = 60 * 1000;
const SWAP_HOLD_MS = 30 * 1000; // S9: vaga guardada para quem pediu a troca
const INVITE_TTL_MS = 10 * 60 * 1000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const FULL = {
  statusCode: 503,
  code: "server_full",
  key: "mmServerFull",
  error: "Este servidor está lotado. Escolha outro ou entre pelo convite de um amigo.",
};
const FULL_INVITE = {
  statusCode: 503,
  code: "server_full_invite",
  key: "mmServerFullInvite",
  error: "Este servidor está lotado, até nas vagas de convite. Tente outro servidor.",
};

// S11: servidor em `draining` (o vigia mandou esvaziar) não recebe ninguém novo, nem por
// convite; quem já está dentro (ou tem reserva feita antes) segue normalmente.
const DRAINING = {
  statusCode: 503,
  code: "server_draining",
  key: "mmServerDraining",
  error: "Este servidor está sendo desligado. Escolha outro servidor.",
};

let state = null; // { serverId, vagaPublica, vagaConvite, insideFn, draining }
const pending = new Map(); // userId → { until, invite }

/** Liga a trava neste processo (só com `GAME_SERVER_ID`). `insideFn()` = ids dentro agora. */
function configure({ serverId, nome = null, insideFn, vagaPublica = DEFAULT_PUBLIC, vagaConvite = DEFAULT_INVITE }) {
  state = { serverId, nome: nome || serverId, insideFn, vagaPublica: DEFAULT_PUBLIC, vagaConvite: DEFAULT_INVITE };
  setLimits({ vagaPublica, vagaConvite });
}

/** Valores lidos do banco (batimento). Número inválido mantém o atual. */
function setLimits({ vagaPublica, vagaConvite, status } = {}) {
  if (!state) return;
  if (status === "draining") state.draining = true;
  else if (status === "on" || status === "off") state.draining = false;
  const p = Number(vagaPublica);
  const c = Number(vagaConvite);
  if (Number.isInteger(p) && p >= 0) state.vagaPublica = p;
  if (Number.isInteger(c) && c >= 0) state.vagaConvite = c;
}

function enabled() {
  return !!state;
}

function insideSet() {
  return new Set(((state && state.insideFn && state.insideFn()) || []).map(String));
}

/** Contagem que decide (limpa reservas vencidas e as de quem já conectou). */
function snapshot(now = Date.now()) {
  const inside = insideSet();
  let extra = 0;
  for (const [u, p] of pending) {
    if (p.until <= now || inside.has(u)) pending.delete(u);
    else extra++;
  }
  return { inside, total: inside.size + extra };
}

/**
 * Porta do servidor. `null` = pode entrar; senão o erro de lotação (o serviço o
 * devolve como resposta). Quem já está dentro ou tem reserva passa sem contar.
 */
function admit(userId, now = Date.now()) {
  if (!state) return null;
  const id = String(userId);
  const { inside, total } = snapshot(now);
  if (inside.has(id)) return null;
  const mine = pending.get(id);
  if (mine) {
    // Reserva pública renovada a cada tentativa; a de convite mantém o prazo dela.
    if (!mine.invite) mine.until = now + PUBLIC_HOLD_MS;
    return null;
  }
  if (state.draining) return { ...DRAINING };
  if (total < state.vagaPublica) {
    pending.set(id, { until: now + PUBLIC_HOLD_MS, invite: false });
    return null;
  }
  return { ...FULL };
}

/**
 * S9: o servidor está lotado para quem chega pela porta pública (`admit` recusaria)?
 * É a condição para pedir uma troca de vaga.
 */
function isFull(userId = null, now = Date.now()) {
  if (!state) return false;
  const id = userId == null ? null : String(userId);
  const { inside, total } = snapshot(now);
  if (id && (inside.has(id) || pending.has(id))) return false;
  return total >= state.vagaPublica;
}

/**
 * S9 (troca de vaga): alguém daqui aceitou trocar de servidor para `userId` entrar.
 * A vaga fica guardada por 30 s acima de qualquer limite (quem aceitou sai na mesma
 * hora, então a soma não cresce). Síncrono, como a porta: nenhuma entrada pública
 * passa no meio.
 */
function holdSwap(userId, now = Date.now()) {
  if (!state) return null;
  const until = now + SWAP_HOLD_MS;
  pending.set(String(userId), { until, invite: true, swap: true });
  return new Date(until).toISOString();
}

/** S9: a troca não aconteceu (quem aceitou não pôde sair) → a vaga guardada volta. */
function dropHold(userId) {
  const p = pending.get(String(userId));
  if (p && p.swap) pending.delete(String(userId));
}

/** Quantos estão contando agora e os limites (para status e testes). */
function status(now = Date.now()) {
  if (!state) return null;
  const { total } = snapshot(now);
  return { server_id: state.serverId, nome: state.nome, jogadores: total, vaga_publica: state.vagaPublica, vaga_convite: state.vagaConvite, draining: !!state.draining };
}

// ── Convite ────────────────────────────────────────────────────────────────
// Token = base64url(JSON) + "." + HMAC-SHA256. Chave própria (`MM_INVITE_SECRET`)
// ou derivada do `JWT_SECRET`, que todos os servidores do jogo compartilham.

function secret(env = process.env) {
  const own = String(env.MM_INVITE_SECRET || "").trim();
  if (own) return own;
  const jwt = String(env.JWT_SECRET || "").trim();
  if (!jwt) return null;
  return crypto.createHmac("sha256", jwt).update("mm-invite-v1").digest("hex");
}

const b64 = (s) => Buffer.from(s).toString("base64url");
const sign = (body, key) => crypto.createHmac("sha256", key).update(body).digest("base64url");

/** Token de `from` (que está dentro de `serverId`) para `to`, válido por 10 min. */
function issueInvite({ serverId, from, to, now = Date.now(), key = secret() }) {
  if (!key) throw new Error("segredo do convite ausente");
  const exp = now + INVITE_TTL_MS;
  const body = b64(JSON.stringify({ v: 1, s: serverId, f: String(from), t: String(to), e: exp }));
  return { token: `${body}.${sign(body, key)}`, expira_em: new Date(exp).toISOString() };
}

/** `{ ok: true, payload }` ou `{ ok: false, reason }` (`invalid` | `expired` | `other_server` | `not_for_you`). */
function verifyInvite(token, { serverId, userId, now = Date.now(), key = secret() } = {}) {
  const raw = String(token == null ? "" : token);
  const dot = raw.indexOf(".");
  if (!key || dot <= 0 || raw.length > 600) return { ok: false, reason: "invalid" };
  const body = raw.slice(0, dot);
  const sig = raw.slice(dot + 1);
  const want = sign(body, key);
  const a = Buffer.from(sig);
  const b = Buffer.from(want);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return { ok: false, reason: "invalid" };
  let p;
  try {
    p = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
  } catch {
    return { ok: false, reason: "invalid" };
  }
  if (!p || p.v !== 1 || typeof p.s !== "string" || !Number.isFinite(p.e)) return { ok: false, reason: "invalid" };
  if (p.e <= now) return { ok: false, reason: "expired" };
  if (serverId && p.s !== serverId) return { ok: false, reason: "other_server" };
  if (userId && p.t !== String(userId)) return { ok: false, reason: "not_for_you" };
  return { ok: true, payload: p };
}

const INVITE_ERRORS = {
  invalid: { statusCode: 400, code: "invite_invalid", key: "mmInviteInvalid", error: "Convite inválido." },
  expired: { statusCode: 410, code: "invite_expired", key: "mmInviteExpired", error: "Este convite expirou. Peça um novo ao seu amigo." },
  other_server: { statusCode: 409, code: "invite_other_server", key: "mmInviteOtherServer", error: "Este convite é de outro servidor." },
  not_for_you: { statusCode: 403, code: "invite_not_for_you", key: "mmInviteNotForYou", error: "Este convite é para outra pessoa." },
};

/**
 * Aceite: confere o token e reserva a vaga por 60 s (dentro do total público +
 * convite). Quem já está dentro só confirma. Devolve `{ ok, reservada_ate }` ou erro.
 */
function acceptInvite(userId, token, now = Date.now()) {
  if (!state) return { statusCode: 409, code: "no_game_server", key: "mmNoGameServer", error: "Este servidor não recebe convites." };
  const v = verifyInvite(token, { serverId: state.serverId, userId, now });
  if (!v.ok) return { ...INVITE_ERRORS[v.reason] };
  const id = String(userId);
  const { inside, total } = snapshot(now);
  if (inside.has(id)) return { ok: true, server_id: state.serverId, reservada_ate: null };
  const mine = pending.get(id);
  if (state.draining && !mine) return { ...DRAINING };
  if (!(mine && mine.invite) && total - (mine ? 1 : 0) >= state.vagaPublica + state.vagaConvite) return { ...FULL_INVITE };
  const until = now + INVITE_HOLD_MS;
  pending.set(id, { until, invite: true });
  return { ok: true, server_id: state.serverId, reservada_ate: new Date(until).toISOString() };
}

function isUuid(v) {
  return UUID_RE.test(String(v || ""));
}

/** Só para teste. */
function _reset() {
  state = null;
  pending.clear();
}

module.exports = {
  DRAINING,
  DEFAULT_PUBLIC,
  DEFAULT_INVITE,
  PUBLIC_HOLD_MS,
  INVITE_HOLD_MS,
  INVITE_TTL_MS,
  SWAP_HOLD_MS,
  isFull,
  holdSwap,
  dropHold,
  configure,
  setLimits,
  enabled,
  admit,
  status,
  insideSet,
  issueInvite,
  verifyInvite,
  acceptInvite,
  isUuid,
  _reset,
};
