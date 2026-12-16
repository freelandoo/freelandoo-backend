/**
 * Painel admin dos servidores do jogo (servidores do jogo, fatia S12):
 * `/administracao/meu-mundo/servidores` no front, `/admin/meu-mundo/servers` no back.
 *
 * Lista (jogadores, vagas, CPU, eco, batimento, alertas) e quatro ações. As ações
 * seguem as MESMAS regras do vigia (gameServerVigia.js): **nunca derrubar servidor
 * com gente dentro**.
 *   - ligar: `draining` no ar volta a `on` (sem custo); desligado = adaptador liga.
 *   - drenar: `on` → `draining` (ninguém é expulso; só não entra gente nova). Nunca o
 *     último `on`, e só se os que ficam não passariam do teto de ocupação do vigia.
 *   - desligar: só um `draining` RELIDO vazio (0 jogadores e ninguém em
 *     `mm_player_server`); o adaptador para o processo, que se marca `off` ao sair.
 *   - vagas: muda `vaga_publica`/`vaga_convite` (a porta relê a cada batimento;
 *     baixar a vaga não expulsa quem já está dentro).
 */
const pool = require("../databases");
const { createLogger } = require("../utils/logger");
const { STALE_MS } = require("../realtime/gameServerRegistry");
const vigiaMod = require("../realtime/gameServerVigia");
const adapters = require("../realtime/gameServerVigiaAdapters");

const log = createLogger("mm_server_admin");

const ALERT_PCT = 0.9;
const VAGA_MAX = 100000;
const ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;

const SQL_LIST = `
  SELECT s.id, s.nome, s.url_publica, s.status, s.jogadores, s.vaga_publica, s.vaga_convite,
         s.heartbeat_at, s.criado_em, s.cpu_pct, s.laco_ms,
         (s.status <> 'off' AND s.heartbeat_at > now() - make_interval(secs => $1)) AS online,
         CASE WHEN s.heartbeat_at IS NULL THEN NULL
              ELSE (EXTRACT(EPOCH FROM (now() - s.heartbeat_at)) * 1000)::bigint END AS age_ms,
         (SELECT count(*)::int FROM public.mm_player_server p WHERE p.server_id = s.id) AS presos
    FROM public.mm_game_server s
   ORDER BY s.id`;

const SQL_DRAIN = `UPDATE public.mm_game_server SET status = 'draining' WHERE id = $1 AND status = 'on' RETURNING id`;
const SQL_REACTIVATE = `UPDATE public.mm_game_server SET status = 'on' WHERE id = $1 AND status = 'draining' RETURNING id`;
const SQL_VAGAS = `
  UPDATE public.mm_game_server
     SET vaga_publica = COALESCE($2, vaga_publica), vaga_convite = COALESCE($3, vaga_convite)
   WHERE id = $1
   RETURNING id, vaga_publica, vaga_convite, jogadores`;

const fail = (statusCode, code, error, extra = {}) => ({ error, code, statusCode, ...extra });

function config(env = process.env) {
  return vigiaMod.readConfig(env);
}

function adapterFor(cfg) {
  return adapters.sharedAdapter(cfg);
}

/** Ocupação pública (0..∞); vaga 0 com gente = ∞. */
function pct(s) {
  const vaga = Number(s.vaga_publica) || 0;
  const n = Number(s.jogadores) || 0;
  if (vaga <= 0) return n > 0 ? Infinity : 0;
  return n / vaga;
}

/** Alertas de uma linha já com `online`: lotado (≥ 90 %) e sem batimento. Puro. */
function alertas(s) {
  const out = [];
  if (s.online && pct(s) >= ALERT_PCT) out.push("lotado");
  if (s.status !== "off" && !s.online) out.push("sem_batimento");
  return out;
}

/** Projeção de uma linha para o painel. Puro (entra a linha do banco). */
function project(r, adapter) {
  const online = r.online === true;
  const s = { ...r, online };
  const p = pct(s);
  return {
    id: r.id,
    nome: r.nome,
    url: r.url_publica || null,
    status: r.status,
    online,
    jogadores: Number(r.jogadores) || 0,
    presos: Number(r.presos) || 0,
    vaga_publica: Number(r.vaga_publica) || 0,
    vaga_convite: Number(r.vaga_convite) || 0,
    ocupacao: Number.isFinite(p) ? Math.round(p * 1000) / 10 : null,
    cpu_pct: online && r.cpu_pct != null ? Number(r.cpu_pct) : null,
    eco_ms: online && r.laco_ms != null ? Number(r.laco_ms) : null,
    batimento_s: r.age_ms == null ? null : Math.round(Number(r.age_ms) / 1000),
    heartbeat_at: r.heartbeat_at || null,
    criado_em: r.criado_em || null,
    controlavel: !!(adapter && adapter.controls(r.id)),
    alertas: alertas(s),
  };
}

async function read() {
  const { rows } = await pool.query(SQL_LIST, [STALE_MS / 1000]);
  return rows;
}

async function listar() {
  const cfg = config();
  const adapter = adapterFor(cfg);
  const rows = await read();
  const servers = rows.map((r) => project(r, adapter));
  return {
    servers,
    alertas: servers.flatMap((s) => s.alertas.map((tipo) => ({ id: s.id, tipo }))),
    vigia: {
      modo: cfg.mode,
      adaptador: adapter ? adapter.name : cfg.adapter,
      max: cfg.max,
      sobe_pct: Math.round(cfg.upPct * 100),
      desce_pct: Math.round(cfg.downPct * 100),
    },
    limites: { alerta_pct: ALERT_PCT * 100, batimento_max_s: STALE_MS / 1000 },
  };
}

async function find(id) {
  const key = String(id || "").trim().toLowerCase();
  if (!ID_RE.test(key)) return { err: fail(400, "bad_id", "Servidor inválido.") };
  const rows = await read();
  const row = rows.find((r) => r.id === key);
  if (!row) return { err: fail(404, "not_found", "Servidor não encontrado.") };
  return { row: { ...row, online: row.online === true }, rows: rows.map((r) => ({ ...r, online: r.online === true })) };
}

async function ligar(id, adminId) {
  const { row, err } = await find(id);
  if (err) return err;
  if (row.online && row.status === "draining") {
    const r = await pool.query(SQL_REACTIVATE, [row.id]);
    if (!r.rows.length) return fail(409, "changed", "O servidor mudou de estado. Atualize a lista.");
    log.info("admin.reativar", { id: row.id, admin: adminId });
    return { ok: true, acao: "reativado", id: row.id };
  }
  if (row.online) return fail(409, "already_on", "O servidor já está ligado.");
  const adapter = adapterFor(config());
  if (!adapter || !adapter.controls(row.id)) {
    return fail(409, "not_controllable", "Este servidor não está configurado para ligar pelo painel (MM_VIGIA_RAILWAY_SERVICES).");
  }
  try {
    await adapter.ligar(row);
  } catch (e) {
    log.error("admin.ligar_falhou", { id: row.id, message: e && e.message });
    return fail(502, "adapter_failed", `Não foi possível ligar: ${String((e && e.message) || "").slice(0, 200)}`);
  }
  log.info("admin.ligar", { id: row.id, admin: adminId, adapter: adapter.name });
  return { ok: true, acao: "ligando", id: row.id, statusCode: 202 };
}

async function drenar(id, adminId) {
  const { row, rows, err } = await find(id);
  if (err) return err;
  if (!row.online) return fail(409, "offline", "O servidor não está no ar.");
  if (row.status !== "on") return fail(409, "not_on", "Só um servidor ligado pode ser drenado.");
  const onS = rows.filter((r) => r.online && r.status === "on");
  const rest = onS.filter((r) => r.id !== row.id);
  if (rest.length === 0) return fail(409, "last_server", "É o último servidor ligado: drenar fecharia a entrada do jogo.");
  const cfg = config();
  const players = onS.reduce((n, r) => n + (Number(r.jogadores) || 0), 0);
  const cap = rest.reduce((n, r) => n + (Number(r.vaga_publica) || 0), 0);
  if (cap <= 0 || players / cap >= cfg.upPct) {
    return fail(409, "rest_would_overflow", `Os outros servidores passariam de ${Math.round(cfg.upPct * 100)} % com estes jogadores.`);
  }
  const r = await pool.query(SQL_DRAIN, [row.id]);
  if (!r.rows.length) return fail(409, "changed", "O servidor mudou de estado. Atualize a lista.");
  log.info("admin.drenar", { id: row.id, admin: adminId, jogadores: Number(row.jogadores) || 0 });
  return { ok: true, acao: "drenando", id: row.id };
}

async function desligar(id, adminId) {
  const { row, err } = await find(id);
  if (err) return err;
  if (!row.online) return fail(409, "offline", "O servidor não está no ar.");
  if (row.status !== "draining") return fail(409, "not_draining", "Drene o servidor antes de desligar.");
  // A última palavra é do banco, relida agora: com gente dentro = nunca.
  if (!(await vigiaMod.isReallyEmpty(pool, row.id, STALE_MS))) {
    return fail(409, "has_players", "Ainda há jogadores neste servidor. Ele desliga quando esvaziar.");
  }
  const adapter = adapterFor(config());
  if (!adapter || !adapter.controls(row.id)) {
    return fail(409, "not_controllable", "Este servidor não está configurado para desligar pelo painel (MM_VIGIA_RAILWAY_SERVICES).");
  }
  try {
    await adapter.desligar(row);
  } catch (e) {
    log.error("admin.desligar_falhou", { id: row.id, message: e && e.message });
    return fail(502, "adapter_failed", `Não foi possível desligar: ${String((e && e.message) || "").slice(0, 200)}`);
  }
  log.info("admin.desligar", { id: row.id, admin: adminId, adapter: adapter.name });
  return { ok: true, acao: "desligando", id: row.id, statusCode: 202 };
}

function vagaOf(v) {
  if (v === undefined || v === null || v === "") return { value: null };
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0 || n > VAGA_MAX) return { bad: true };
  return { value: n };
}

async function vagas(id, body, adminId) {
  const pub = vagaOf(body && body.vaga_publica);
  const conv = vagaOf(body && body.vaga_convite);
  if (pub.bad || conv.bad) return fail(400, "bad_vaga", `Vaga deve ser um número inteiro de 0 a ${VAGA_MAX}.`);
  if (pub.value === null && conv.value === null) return fail(400, "bad_vaga", "Informe a vaga pública ou a de convite.");
  const { row, err } = await find(id);
  if (err) return err;
  const r = await pool.query(SQL_VAGAS, [row.id, pub.value, conv.value]);
  const out = r.rows[0];
  log.info("admin.vagas", { id: row.id, admin: adminId, vaga_publica: out.vaga_publica, vaga_convite: out.vaga_convite });
  return {
    ok: true,
    id: row.id,
    vaga_publica: out.vaga_publica,
    vaga_convite: out.vaga_convite,
    // a porta relê no próximo batimento (≤ 5 s); baixar a vaga não expulsa ninguém
    aviso: Number(out.jogadores) > out.vaga_publica + out.vaga_convite ? "acima_da_vaga" : null,
  };
}

module.exports = { listar, ligar, drenar, desligar, vagas, _pure: { pct, alertas, project, ALERT_PCT } };
