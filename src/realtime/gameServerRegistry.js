/**
 * Registro dos servidores do jogo (servidores do jogo, fatia S2; tabelas na migration 773).
 *
 * Um processo `game` com `GAME_SERVER_ID` grava um batimento a cada 5 s em
 * `mm_game_server` (status, jogadores) e sincroniza `mm_player_server` (quem está
 * nele agora). Sem batimento por mais de 20 s o servidor sai da lista: a conta é
 * feita na leitura por `heartbeat_at` (relógio do banco), então um processo que
 * morre sem avisar some sozinho.
 *
 * Sem `GAME_SERVER_ID` nada roda (é o caso de `PROCESS_ROLE=all` em produção hoje).
 * Falha do banco num batimento só gera aviso: o jogo nunca para por causa disto.
 */
const { monitorEventLoopDelay } = require("node:perf_hooks");
const { createLogger } = require("../utils/logger");

const log = createLogger("mm_game_server");

const HEARTBEAT_MS = 5000;
const STALE_MS = 20000;
const ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Lê a configuração do servidor do ambiente. `null` = este processo não se registra. */
function readConfig(env = process.env) {
  const raw = String(env.GAME_SERVER_ID == null ? "" : env.GAME_SERVER_ID).trim().toLowerCase();
  if (!raw) return null;
  if (!ID_RE.test(raw)) return { invalid: true, value: raw };
  const nome = String(env.GAME_SERVER_NAME || "").trim().slice(0, 80) || raw;
  const url = String(env.GAME_SERVER_PUBLIC_URL || "").trim() || null;
  return { id: raw, nome, url };
}

// Endereço público deste processo (servidores do jogo S4): `GAME_SERVER_PUBLIC_URL` ou,
// sem ele, a `url_publica` gravada no banco (o batimento devolve a linha). Só existe
// num processo com `GAME_SERVER_ID`; sem ele as respostas do jogo não levam `endpoint`.
let publicUrl = null;

const WS_PROTO = { "https:": "wss:", "wss:": "wss:", "http:": "ws:", "ws:": "ws:" };

/**
 * `https://jogo-1.exemplo` + `/mm-ws` → `wss://jogo-1.exemplo/mm-ws` (http → ws).
 * Sem esquema vale https. Endereço inválido ou de outro esquema = `null`.
 */
function toWsEndpoint(url, path = "") {
  let raw = String(url == null ? "" : url).trim();
  if (!raw) return null;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) raw = `https://${raw}`;
  let u;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  const proto = WS_PROTO[u.protocol];
  if (!proto || !u.host) return null;
  const base = u.pathname.replace(/\/+$/, "");
  const tail = path ? `/${String(path).replace(/^\/+/, "")}` : "";
  return `${proto}//${u.host}${base}${tail}`;
}

/** `wss://…` absoluto deste servidor do jogo (com `path`), ou `null` se não houver. */
function endpoint(path = "") {
  return publicUrl ? toWsEndpoint(publicUrl, path) : null;
}

/** `{ id, url }` deste servidor do jogo (para mandar outra pessoa para cá), ou `null`. */
function publicRef(env = process.env) {
  const cfg = readConfig(env);
  return cfg && !cfg.invalid && publicUrl ? { id: cfg.id, url: publicUrl } : null;
}

/** Só para teste. */
function _setPublicUrl(url) {
  publicUrl = url || null;
}

/** O servidor está no ar? (linha de `mm_game_server`, `now` em ms) */
function isOnline(row, now = Date.now(), staleMs = STALE_MS) {
  if (!row || row.status === "off" || !row.heartbeat_at) return false;
  const at = new Date(row.heartbeat_at).getTime();
  return Number.isFinite(at) && now - at <= staleMs;
}

const SQL_BEAT = `
  INSERT INTO public.mm_game_server (id, nome, url_publica, status, jogadores, heartbeat_at, cpu_pct, laco_ms)
  VALUES ($1, $2, $3, 'on', $4, now(), $6, $7)
  ON CONFLICT (id) DO UPDATE SET
    nome = EXCLUDED.nome,
    url_publica = COALESCE(EXCLUDED.url_publica, mm_game_server.url_publica),
    status = CASE WHEN mm_game_server.status = 'draining' AND mm_game_server.heartbeat_at > now() - make_interval(secs => $5)
                  THEN 'draining' ELSE 'on' END,
    jogadores = EXCLUDED.jogadores,
    heartbeat_at = now(),
    cpu_pct = EXCLUDED.cpu_pct,
    laco_ms = EXCLUDED.laco_ms
  RETURNING url_publica, vaga_publica, vaga_convite, status`;

// Duas escritas disjuntas na mesma tabela: sai quem não está mais aqui; entra (ou
// muda de servidor) quem está. Só ids que existem em tb_user (robôs de teste não).
// S5: quem entrou ou mudou neste batimento (o RETURNING só traz essas linhas; quem
// continua no mesmo servidor não passa pelo DO UPDATE) vira o "último servidor".
const SQL_PLAYERS = `
  WITH del AS (
    DELETE FROM public.mm_player_server
     WHERE server_id = $1 AND NOT (id_user = ANY($2::uuid[]))
  ), ins AS (
    INSERT INTO public.mm_player_server (id_user, server_id)
    SELECT u.id_user, $1 FROM public.tb_user u WHERE u.id_user = ANY($2::uuid[])
    ON CONFLICT (id_user) DO UPDATE SET server_id = EXCLUDED.server_id, desde = now()
     WHERE mm_player_server.server_id <> EXCLUDED.server_id
    RETURNING id_user, server_id
  ), hist AS (
    -- histórico (migration 783): linha nova na 1ª vez; \`ultimo_em\` renovado no máx. a cada 5 min
    INSERT INTO public.mm_player_server_history (id_user, server_id, primeiro_em, ultimo_em)
    SELECT u.id_user, $1, now(), now() FROM public.tb_user u WHERE u.id_user = ANY($2::uuid[])
    ON CONFLICT (id_user, server_id) DO UPDATE SET ultimo_em = now()
     WHERE mm_player_server_history.ultimo_em < now() - interval '5 minutes'
  )
  INSERT INTO public.mm_player_last_server (id_user, server_id, em)
  SELECT id_user, server_id, now() FROM ins
  ON CONFLICT (id_user) DO UPDATE SET server_id = EXCLUDED.server_id, em = EXCLUDED.em
   WHERE mm_player_last_server.server_id <> EXCLUDED.server_id`;

const SQL_OFF = `UPDATE public.mm_game_server SET status = 'off', jogadores = 0 WHERE id = $1`;
const SQL_OFF_PLAYERS = `DELETE FROM public.mm_player_server WHERE server_id = $1`;

const SQL_LIST_ONLINE = `
  SELECT id, nome, url_publica, status, jogadores, vaga_publica, vaga_convite, heartbeat_at
    FROM public.mm_game_server
   WHERE status <> 'off' AND heartbeat_at > now() - make_interval(secs => $1)
   ORDER BY id`;

/** Servidores no ar agora (batimento nos últimos 20 s). */
async function listOnline(pool, staleMs = STALE_MS) {
  const { rows } = await pool.query(SQL_LIST_ONLINE, [staleMs / 1000]);
  return rows;
}

/**
 * Medidor de saúde do processo para o painel (S12): CPU do processo desde a última
 * leitura (100 = um núcleo inteiro) e atraso do laço de eventos (p95, ms). Cada
 * `read()` zera a janela. Sem suporte (ambiente estranho) = `null`, nunca erro.
 */
function createHealthSampler({ now = () => process.hrtime.bigint(), cpu = () => process.cpuUsage() } = {}) {
  let lastT = now();
  let lastCpu = cpu();
  let h = null;
  try {
    h = monitorEventLoopDelay({ resolution: 20 });
    h.enable();
  } catch {
    h = null;
  }
  return {
    read() {
      let cpuPct = null;
      let lacoMs = null;
      try {
        const t = now();
        const c = cpu();
        const wallUs = Number(t - lastT) / 1000;
        const usedUs = c.user - lastCpu.user + (c.system - lastCpu.system);
        if (wallUs > 0) cpuPct = Math.round((usedUs / wallUs) * 1000) / 10;
        lastT = t;
        lastCpu = c;
      } catch {
        cpuPct = null;
      }
      if (h) {
        const p95 = h.percentile(95);
        if (Number.isFinite(p95) && p95 > 0) lacoMs = Math.round(p95 / 1e6);
        h.reset();
      }
      return { cpuPct, lacoMs };
    },
    stop() {
      if (h) h.disable();
    },
  };
}

/**
 * Liga o batimento. `listUsers()` devolve os ids de quem está no servidor agora.
 * Devolve `{ beat, stop }`; `stop()` marca `off` e limpa os jogadores (desligamento gracioso).
 */
function start({ pool, config, listUsers, onRow = null, intervalMs = HEARTBEAT_MS, staleMs = STALE_MS, logger = log, sampler = null }) {
  const health = sampler || createHealthSampler();
  let timer = null;
  let running = null;
  let stopped = false;
  let failing = false;
  publicUrl = config.url || null;

  async function beat() {
    if (stopped) return;
    // Contagem = todos os conectados (robô de teste também ocupa vaga); a tabela de
    // jogadores só recebe ids de conta (UUID).
    const online = [...new Set((listUsers() || []).map(String))];
    const users = online.filter((u) => UUID_RE.test(u));
    try {
      const { cpuPct, lacoMs } = health.read();
      const res = await pool.query(SQL_BEAT, [config.id, config.nome, config.url, online.length, staleMs / 1000, cpuPct, lacoMs]);
      const row = res && Array.isArray(res.rows) ? res.rows[0] : null;
      publicUrl = (row && row.url_publica) || config.url || null;
      // S7: as vagas (pública e de convite) são relidas do banco a cada batimento.
      if (row && onRow) onRow(row);
      await pool.query(SQL_PLAYERS, [config.id, users]);
      if (failing) logger.info("heartbeat.recovered", { id: config.id });
      failing = false;
    } catch (err) {
      if (!failing) logger.warn("heartbeat.failed", { id: config.id, message: err?.message });
      failing = true;
    }
  }

  function tick() {
    running = beat().finally(() => {
      running = null;
      if (!stopped) {
        timer = setTimeout(tick, intervalMs);
        if (timer.unref) timer.unref();
      }
    });
    return running;
  }

  const first = tick();
  logger.info("heartbeat.start", { id: config.id, interval_ms: intervalMs });

  async function stop() {
    stopped = true;
    if (timer) clearTimeout(timer);
    health.stop();
    if (running) await running.catch(() => {});
    try {
      await pool.query(SQL_OFF, [config.id]);
      await pool.query(SQL_OFF_PLAYERS, [config.id]);
      logger.info("heartbeat.stop", { id: config.id });
    } catch (err) {
      logger.warn("heartbeat.stop_failed", { id: config.id, message: err?.message });
    }
  }

  return { beat, stop, first };
}

module.exports = { HEARTBEAT_MS, STALE_MS, readConfig, isOnline, listOnline, start, createHealthSampler, toWsEndpoint, endpoint, publicRef, _setPublicUrl };
