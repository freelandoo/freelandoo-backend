/**
 * Troca de vaga (servidores do jogo, fatia S9).
 *
 * Quem quer entrar num servidor LOTADO para jogar com um amigo que está lá pede uma
 * troca ao PRÓPRIO processo desse servidor (`POST <servidor cheio>/meu-mundo/servers/troca`
 * `{ amigo }`). O pedido vai, pela sala de cada um, a quem está lá dentro: primeiro a
 * quem está parado ou sozinho, em ondas; nunca a quem está em luta ou minijogo.
 *
 * Aceite (`POST /troca/:id/aceitar`): no mesmo passo síncrono o pedido é tomado na
 * memória deste processo; o banco confirma com `UPDATE ... WHERE status = 'aberto'`
 * (dois aceites ao mesmo tempo: só um vale). Então a vaga fica guardada 30 s para quem
 * pediu (`admission.holdSwap`, a contagem da S7), quem aceitou sai pela troca da S8
 * (`sair`: estado no banco antes) e recebe um convite para o servidor de onde veio quem
 * pediu (o token da S7, válido lá). Quem pediu recebe o aviso pela ponte. Ninguém é
 * trocado à força: só sai quem apertou "aceitar".
 *
 * Recompensa: título cosmético "Bom vizinho" (`mm_player_title`), desligável com
 * `MM_SWAP_REWARD=off`. Limite: `MM_SWAP_DAILY_LIMIT` pedidos e aceites por pessoa por
 * dia de Brasília (padrão 3; 0 desliga a troca). O pedido expira em 5 min e então quem
 * pediu recebe a sugestão de chamar o amigo para o próprio servidor.
 *
 * Sem `GAME_SERVER_ID` (produção de hoje) nada disto liga: 409 `no_game_server`.
 */
const admission = require("../realtime/meuMundoAdmission");
const gameBridge = require("../realtime/gameBridge");
const { STALE_MS, toWsEndpoint } = require("../realtime/gameServerRegistry");
const MeuMundoStorage = require("../storages/MeuMundoStorage");
const { areFriends } = require("./MeuMundoServerInviteService");
const { createLogger } = require("../utils/logger");

const log = createLogger("mm_slot_swap");

const defaultDb = () => require("../databases");
const defaultRealtime = () => require("../realtime/meuMundo");
const defaultSwitcher = () => require("./MeuMundoServerSwitchService");

const TTL_MS = 5 * 60 * 1000;
const WAVE_MS = 45 * 1000; // intervalo entre as ondas de aviso
const WAVE_SIZE = 40; // quantos recebem o aviso por onda
const TICK_MS = 5 * 1000;
const DEFAULT_DAILY_LIMIT = 3;

const TITLES = {
  bom_vizinho: { key: "mmTitleGoodNeighbor", text: "Bom vizinho" },
};

const DAY_START = `(date_trunc('day', now() AT TIME ZONE 'America/Sao_Paulo') AT TIME ZONE 'America/Sao_Paulo')`;

const SQL = {
  countDay: `
    SELECT (SELECT count(*) FROM public.mm_slot_swap
             WHERE pedido_por = $1 AND criado_em >= ${DAY_START} AND status <> 'cancelado')::int AS pedidos,
           (SELECT count(*) FROM public.mm_slot_swap
             WHERE aceito_por = $1 AND aceito_em >= ${DAY_START})::int AS aceites`,
  openOf: `SELECT id, servidor_alvo, expira_em, (expira_em <= now()) AS vencido
             FROM public.mm_slot_swap WHERE pedido_por = $1 AND status = 'aberto'`,
  closeStale: `UPDATE public.mm_slot_swap
                  SET status = CASE WHEN expira_em <= now() THEN 'expirado' ELSE 'cancelado' END
                WHERE id = ANY($1::uuid[]) AND status = 'aberto'`,
  bootClean: `UPDATE public.mm_slot_swap SET status = 'cancelado'
               WHERE servidor_alvo = $1 AND status = 'aberto'`,
  origin: `SELECT g.id, g.nome, g.url_publica
             FROM public.mm_player_server ps
             JOIN public.mm_game_server g ON g.id = ps.server_id
            WHERE ps.id_user = $1 AND g.id <> $2 AND g.status = 'on'
              AND g.heartbeat_at > now() - make_interval(secs => $3)`,
  insert: `INSERT INTO public.mm_slot_swap (pedido_por, amigo, servidor_alvo, servidor_origem, expira_em)
           VALUES ($1, $2, $3, $4, now() + make_interval(secs => $5))
           RETURNING id, expira_em`,
  accept: `UPDATE public.mm_slot_swap SET status = 'aceito', aceito_por = $2, aceito_em = now()
            WHERE id = $1 AND servidor_alvo = $3 AND status = 'aberto' AND expira_em > now()
            RETURNING pedido_por, amigo, servidor_origem`,
  reopen: `UPDATE public.mm_slot_swap SET status = 'aberto', aceito_por = NULL, aceito_em = NULL
            WHERE id = $1 AND status = 'aceito' AND aceito_por = $2`,
  expire: `UPDATE public.mm_slot_swap SET status = 'expirado'
            WHERE servidor_alvo = $1 AND status = 'aberto' AND expira_em <= now()
            RETURNING id`,
  cancelMine: `UPDATE public.mm_slot_swap SET status = 'cancelado'
                WHERE id = $1 AND pedido_por = $2 AND status = 'aberto' RETURNING id`,
  server: `SELECT id, nome, url_publica FROM public.mm_game_server WHERE id = $1`,
  title: `INSERT INTO public.mm_player_title (id_user, titulo, origem) VALUES ($1, $2, 'troca_de_vaga')
          ON CONFLICT (id_user, titulo) DO UPDATE SET vezes = public.mm_player_title.vezes + 1
          RETURNING vezes`,
  titles: `SELECT titulo, origem, vezes, desde FROM public.mm_player_title WHERE id_user = $1 ORDER BY desde`,
};

const ERR = {
  noServer: { statusCode: 409, code: "no_game_server", key: "mmNoGameServer", error: "Este servidor não faz troca de vaga." },
  disabled: { statusCode: 403, code: "swap_disabled", key: "mmSlotSwapDisabled", error: "A troca de vaga está desligada." },
  badFriend: { statusCode: 400, code: "swap_bad_friend", key: "mmSlotSwapBadFriend", error: "Escolha o amigo com quem quer jogar." },
  alreadyInside: { statusCode: 409, code: "swap_already_inside", key: "mmSlotSwapAlreadyInside", error: "Você já está neste servidor." },
  friendNotHere: { statusCode: 409, code: "swap_friend_not_here", key: "mmSlotSwapFriendNotHere", error: "Seu amigo não está neste servidor agora." },
  notNeeded: { statusCode: 409, code: "swap_not_needed", key: "mmSlotSwapNotNeeded", error: "Este servidor tem vaga: entre direto." },
  notFriend: { statusCode: 403, code: "swap_not_friend", key: "mmSlotSwapNotFriend", error: "Só dá para pedir troca para jogar com um amigo (vocês se seguem)." },
  alreadyOpen: { statusCode: 409, code: "swap_already_open", key: "mmSlotSwapAlreadyOpen", error: "Você já tem um pedido de troca aberto." },
  dailyLimit: { statusCode: 429, code: "swap_daily_limit", key: "mmSlotSwapDailyLimit", error: "Você chegou ao limite de trocas de hoje." },
  notFound: { statusCode: 404, code: "swap_not_found", key: "mmSlotSwapGone", error: "Este pedido de troca não está mais aberto." },
  taken: { statusCode: 409, code: "swap_taken", key: "mmSlotSwapTaken", error: "Outra pessoa já aceitou esta troca." },
  self: { statusCode: 400, code: "swap_self", key: "mmSlotSwapSelf", error: "Você não pode aceitar este pedido." },
  notInside: { statusCode: 409, code: "swap_not_inside", key: "mmSlotSwapNotInside", error: "Só quem está neste servidor pode aceitar a troca." },
  busy: { statusCode: 409, code: "swap_busy", key: "mmSlotSwapBusy", error: "Termine a luta ou o minijogo antes de trocar de servidor." },
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// ── Configuração ────────────────────────────────────────────────────────────

/** Recompensa do aceite: `{ tipo, id, key, text }` ou `null` (`MM_SWAP_REWARD=off`). */
function reward(env = process.env) {
  const raw = String(env.MM_SWAP_REWARD == null ? "" : env.MM_SWAP_REWARD).trim().toLowerCase();
  if (["off", "0", "false", "nenhuma", "none", "nada"].includes(raw)) return null;
  const id = raw && raw !== "titulo" && TITLES[raw] ? raw : "bom_vizinho";
  return { tipo: "titulo", id, ...TITLES[id] };
}

/** Trocas por pessoa por dia (pedidos e aceites contam separado). 0 = troca desligada. */
function dailyLimit(env = process.env) {
  const n = Number(env.MM_SWAP_DAILY_LIMIT);
  return env.MM_SWAP_DAILY_LIMIT != null && String(env.MM_SWAP_DAILY_LIMIT).trim() !== "" && Number.isInteger(n) && n >= 0
    ? n
    : DEFAULT_DAILY_LIMIT;
}

// ── Memória do processo (o servidor cheio) ────────────────────────────────────
// id → { id, pedidoPor, amigo, nome, amigoNome, origem, expiraAt, notified:Set, lastWave, claimed }
const open = new Map();
let ticker = null;
let bootCleaned = false;
let deps = null; // { db, realtime } do último uso (o ticker precisa)

function requestPayload(e) {
  const rec = reward();
  return {
    id: e.id,
    key: "mmSlotSwapRequest",
    text: `${e.nome} quer entrar neste servidor para jogar com ${e.amigoNome}. Aceita trocar de servidor para liberar a vaga?`,
    vars: { nome: e.nome, amigo: e.amigoNome },
    destino: e.origem ? { server_id: e.origem.id, server_nome: e.origem.nome } : null,
    recompensa: rec ? { ...rec, aviso: { key: "mmSlotSwapRewardTitle", text: `Você ganha o título "${rec.text}".`, vars: { titulo: rec.text } } } : null,
    expira_em: new Date(e.expiraAt).toISOString(),
  };
}

/**
 * Uma onda de avisos: até WAVE_SIZE pessoas ainda não avisadas, primeiro as paradas ou
 * sozinhas. Na primeira onda só elas (se houver alguma).
 */
function wave(e, realtime, now = Date.now()) {
  const all = realtime.swapCandidates([e.pedidoPor, e.amigo]).filter((c) => !e.notified.has(c.userId));
  const firsts = all.filter((c) => c.first);
  let pick = e.lastWave === 0 && firsts.length ? firsts : [...firsts, ...all.filter((c) => !c.first)];
  pick = pick.slice(0, WAVE_SIZE);
  const payload = requestPayload(e);
  let n = 0;
  for (const c of pick) {
    e.notified.add(c.userId);
    if (realtime.sendToPlayer(c.userId, "slot_swap_request", payload)) n++;
  }
  e.lastWave = now;
  return n;
}

function closeNotice(e, realtime, motivo) {
  for (const u of e.notified) {
    try {
      realtime.sendToPlayer(u, "slot_swap_closed", { id: e.id, motivo });
    } catch {
      /* best-effort */
    }
  }
}

function expiredPayload(e) {
  return {
    id: e.id,
    key: "mmSlotSwapExpired",
    text: `Ninguém aceitou trocar a tempo. Que tal chamar ${e.amigoNome} para o seu servidor?`,
    vars: { amigo: e.amigoNome },
    sugestao: "convidar_amigo",
    amigo: { id_user: e.amigo, nome: e.amigoNome },
  };
}

/** Passo do relógio: expira pedidos vencidos e manda as ondas seguintes. */
async function tick(now = Date.now(), d = deps) {
  if (!d || !admission.enabled()) return;
  const st = admission.status();
  const due = [...open.values()].filter((e) => !e.claimed && e.expiraAt <= now);
  if (due.length) {
    try {
      await d.db.query(SQL.expire, [st.server_id]);
    } catch (err) {
      log.warn("slot_swap.expire_fail", { message: err.message });
    }
    for (const e of due) {
      if (e.claimed || open.get(e.id) !== e) continue;
      open.delete(e.id);
      closeNotice(e, d.realtime, "expirado");
      try {
        gameBridge.deliver(e.pedidoPor, "slot_swap_expired", expiredPayload(e));
      } catch {
        /* best-effort */
      }
    }
  }
  for (const e of open.values()) {
    if (!e.claimed && e.expiraAt > now && now - e.lastWave >= WAVE_MS) wave(e, d.realtime, now);
  }
  if (!open.size) stopTicker();
}

function ensureTicker() {
  if (ticker) return;
  ticker = setInterval(() => tick().catch(() => {}), TICK_MS);
  if (ticker.unref) ticker.unref();
}

function stopTicker() {
  if (ticker) clearInterval(ticker);
  ticker = null;
}

const err = (e) => ({ ...e });

// ── Pedido ─────────────────────────────────────────────────────────────────

/** `POST /meu-mundo/servers/troca` `{ amigo }` (no servidor cheio) → `{ id, status, expira_em, avisados, … }`. */
async function pedir(idUser, body = {}, db = defaultDb(), realtime = defaultRealtime()) {
  if (!admission.enabled()) return err(ERR.noServer);
  const limit = dailyLimit();
  if (limit === 0) return err(ERR.disabled);
  const me = String(idUser);
  const amigo = String((body && body.amigo) || "").trim();
  if (!UUID_RE.test(amigo) || amigo === me) return err(ERR.badFriend);
  const inside = admission.insideSet();
  if (inside.has(me)) return err(ERR.alreadyInside);
  if (!inside.has(amigo)) return err(ERR.friendNotHere);
  // S11: servidor sendo desligado não recebe ninguém, nem por troca de vaga.
  if ((admission.status() || {}).draining) return err(admission.DRAINING);
  if (!admission.isFull(me)) return err(ERR.notNeeded);
  if (!(await areFriends(db, me, amigo))) return err(ERR.notFriend);
  deps = { db, realtime };
  const st = admission.status();

  if (!bootCleaned) {
    // Pedidos abertos de antes de o processo reiniciar não estão mais na memória.
    bootCleaned = true;
    await db.query(SQL.bootClean, [st.server_id]).catch(() => {});
  }

  // Já tem pedido aberto? Neste servidor = o mesmo (idempotente); noutro, ainda valendo = recusa.
  const { rows: mine } = await db.query(SQL.openOf, [me]);
  const stale = [];
  for (const r of mine) {
    const e = open.get(String(r.id));
    if (e && !e.claimed) return { id: e.id, status: "aberto", expira_em: new Date(e.expiraAt).toISOString(), servidor: { id: st.server_id, nome: st.nome }, avisados: e.notified.size, ja_aberto: true };
    if (r.servidor_alvo !== st.server_id && !r.vencido) return err(ERR.alreadyOpen);
    stale.push(r.id);
  }
  if (stale.length) await db.query(SQL.closeStale, [stale]);

  const { rows: cnt } = await db.query(SQL.countDay, [me]);
  if (((cnt[0] && cnt[0].pedidos) || 0) >= limit) return err(ERR.dailyLimit);

  const { rows: org } = await db.query(SQL.origin, [me, st.server_id, Math.round(STALE_MS / 1000)]);
  const origem = org[0] ? { id: org[0].id, nome: org[0].nome } : null;

  let row;
  try {
    ({
      rows: [row],
    } = await db.query(SQL.insert, [me, amigo, st.server_id, origem && origem.id, Math.round(TTL_MS / 1000)]));
  } catch (e) {
    if (e && e.code === "23505") return err(ERR.alreadyOpen); // outro pedido no mesmo instante
    throw e;
  }
  const [nome, amigoNome] = await Promise.all([MeuMundoStorage.getPublicName(db, me), MeuMundoStorage.getPublicName(db, amigo)]);
  const e = {
    id: String(row.id),
    pedidoPor: me,
    amigo,
    nome,
    amigoNome,
    origem,
    expiraAt: new Date(row.expira_em).getTime(),
    notified: new Set(),
    lastWave: 0,
    claimed: null,
  };
  open.set(e.id, e);
  const avisados = wave(e, realtime);
  ensureTicker();
  log.info("slot_swap.open", { id: e.id, server: st.server_id, avisados });
  return { id: e.id, status: "aberto", expira_em: new Date(e.expiraAt).toISOString(), servidor: { id: st.server_id, nome: st.nome }, avisados };
}

// ── Aceite ─────────────────────────────────────────────────────────────────

async function grantReward(db, idUser) {
  const rec = reward();
  if (!rec) return null;
  try {
    const { rows } = await db.query(SQL.title, [idUser, rec.id]);
    return { tipo: rec.tipo, id: rec.id, key: rec.key, text: rec.text, vezes: (rows[0] && rows[0].vezes) || 1 };
  } catch (e) {
    log.warn("slot_swap.reward_fail", { message: e.message });
    return null;
  }
}

async function destinoDe(db, e, idUser, serverId) {
  if (!e.origem) {
    // Quem pediu tinha acabado de entrar (o batimento grava em até 5 s): confere de novo.
    try {
      const { rows } = await db.query(SQL.origin, [e.pedidoPor, serverId, Math.round(STALE_MS / 1000)]);
      if (rows[0]) e.origem = { id: rows[0].id, nome: rows[0].nome };
    } catch {
      /* segue sem destino */
    }
  }
  if (!e.origem) return null; // quem pediu não estava em servidor: o front usa o recomendado
  let url = null;
  try {
    const { rows } = await db.query(SQL.server, [e.origem.id]);
    url = (rows[0] && rows[0].url_publica) || null;
  } catch {
    /* sem endereço: o front acha pela lista */
  }
  let token = null;
  let expira_em = null;
  try {
    // O convite da S7, para o servidor de onde veio quem pediu (a vaga dele lá fica livre).
    ({ token, expira_em } = admission.issueInvite({ serverId: e.origem.id, from: e.pedidoPor, to: idUser }));
  } catch {
    /* sem segredo: entra pela porta pública de lá */
  }
  return { server_id: e.origem.id, server_nome: e.origem.nome, url, endpoint: toWsEndpoint(url, "/mm-ws"), token, expira_em };
}

/**
 * `POST /meu-mundo/servers/troca/:id/aceitar` → `{ ok, id, destino, recompensa, reservada_ate }`.
 * Só quem está aqui, fora de luta e minijogo. Dois aceites ao mesmo tempo: só um vale.
 */
async function aceitar(idUser, id, db = defaultDb(), realtime = defaultRealtime(), switcher = defaultSwitcher()) {
  if (!admission.enabled()) return err(ERR.noServer);
  const me = String(idUser);
  const e = open.get(String(id || ""));
  if (!e) return err(ERR.notFound);
  if (e.claimed) return err(ERR.taken);
  if (me === e.pedidoPor || me === e.amigo) return err(ERR.self);
  if (!admission.insideSet().has(me)) return err(ERR.notInside);
  if (!realtime.swapCandidates([e.pedidoPor, e.amigo]).some((c) => c.userId === me)) return err(ERR.busy);
  // Tomado na memória no mesmo passo síncrono da conferência: o segundo aceite cai em `taken`.
  e.claimed = me;
  deps = { db, realtime };
  const release = () => {
    if (e.claimed === me) e.claimed = null;
  };
  try {
    const { rows: cnt } = await db.query(SQL.countDay, [me]);
    if (((cnt[0] && cnt[0].aceites) || 0) >= dailyLimit()) {
      release();
      return err(ERR.dailyLimit);
    }
    const st = admission.status();
    const { rows } = await db.query(SQL.accept, [e.id, me, st.server_id]);
    if (!rows.length) {
      release();
      if (e.expiraAt <= Date.now()) return err(ERR.notFound);
      return err(ERR.taken);
    }
    // Vaga guardada para quem pediu ANTES de quem aceitou sair: ninguém do público entra no meio.
    const reservada_ate = admission.holdSwap(e.pedidoPor);
    const out = await switcher.sair(me, db, realtime);
    if (out && out.error) {
      admission.dropHold(e.pedidoPor);
      await db.query(SQL.reopen, [e.id, me]).catch(() => {});
      release();
      return out;
    }
    open.delete(e.id);
    closeNotice(e, realtime, "aceito");
    const [aceitouNome, destino, recompensa] = await Promise.all([
      MeuMundoStorage.getPublicName(db, me).catch(() => "morador"),
      destinoDe(db, e, me, st.server_id),
      grantReward(db, me),
    ]);
    const servidor = st.nome || st.server_id;
    try {
      gameBridge.deliver(e.pedidoPor, "slot_swap_ready", {
        id: e.id,
        key: "mmSlotSwapReady",
        text: `${aceitouNome} trocou de servidor para você entrar no servidor ${servidor}. A vaga fica guardada por 30 s.`,
        vars: { nome: aceitouNome, servidor },
        server_id: st.server_id,
        server_nome: servidor,
        endpoint: require("../realtime/gameServerRegistry").endpoint("/mm-ws"),
        reservada_ate,
        amigo: { id_user: e.amigo, nome: e.amigoNome },
      });
    } catch {
      /* best-effort: quem pediu também pode entrar direto (a vaga está guardada) */
    }
    log.info("slot_swap.accepted", { id: e.id, server: st.server_id });
    return { ok: true, id: e.id, saiu: !!(out && out.saiu), destino, recompensa, reservada_ate };
  } catch (x) {
    release();
    throw x;
  }
}

/** `POST /meu-mundo/servers/troca/:id/cancelar` (quem pediu desiste). */
async function cancelar(idUser, id, db = defaultDb(), realtime = defaultRealtime()) {
  if (!admission.enabled()) return err(ERR.noServer);
  const sid = String(id || "");
  if (!UUID_RE.test(sid)) return err(ERR.notFound);
  const e = open.get(sid);
  if (e && e.claimed) return err(ERR.taken);
  const { rows } = await db.query(SQL.cancelMine, [sid, String(idUser)]);
  if (!rows.length) return err(ERR.notFound);
  if (e) {
    open.delete(sid);
    closeNotice(e, realtime, "cancelado");
  }
  return { ok: true, id: sid, status: "cancelado" };
}

/** `GET /meu-mundo/servers/titulos` → `{ titulos: [{ id, key, text, vezes, desde }] }` (qualquer papel). */
async function titulos(idUser, db = defaultDb()) {
  const { rows } = await db.query(SQL.titles, [String(idUser)]);
  return {
    titulos: rows.map((r) => ({ id: r.titulo, ...(TITLES[r.titulo] || { key: null, text: r.titulo }), origem: r.origem, vezes: r.vezes, desde: r.desde })),
  };
}

/** Só para teste. */
function _reset() {
  open.clear();
  stopTicker();
  bootCleaned = false;
  deps = null;
}
function _open() {
  return open;
}

module.exports = {
  TTL_MS,
  WAVE_MS,
  WAVE_SIZE,
  TITLES,
  SQL,
  ERR,
  reward,
  dailyLimit,
  pedir,
  aceitar,
  cancelar,
  titulos,
  tick,
  wave,
  _reset,
  _open,
};
