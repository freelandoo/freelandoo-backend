/**
 * O vigia dos servidores do jogo (servidores do jogo, fatia S11): o nosso autoscaling.
 *
 * O Railway não escala por carga sozinho, então o líder do site olha `mm_game_server`
 * a cada 30 s e decide:
 *
 *   - LIGAR: se TODOS os servidores `on` no ar passam de 80 % da vaga pública (ou não
 *     há nenhum `on`), liga o próximo servidor desligado. Se houver um `draining` no
 *     ar, ele volta a `on` antes (não custa nada a mais).
 *   - DRENAR: um servidor abaixo de 20 % por 30 min, que não é o último `on`, vira
 *     `draining`: não aceita gente nova (porta da S7), ninguém é expulso.
 *   - DESLIGAR: um `draining` vazio (0 jogadores e ninguém em `mm_player_server`)
 *     por 60 s é desligado. **Nunca derruba servidor com jogador dentro.**
 *   - TETO: com `ligados (no ar + subindo) >= teto`, avisa o admin em vez de ligar.
 *
 * Como liga e desliga fica atrás de um adaptador (`gameServerVigiaAdapters.js`):
 * `railway` (API do Railway, token só por variável de ambiente) ou `local` (sobe e
 * derruba um processo `game` numa porta, para teste).
 *
 * PADRÃO = DESLIGADO (`MM_VIGIA=off`, teto 0). Nada liga sozinho em produção até o
 * Alex ativar (fatia S14). `MM_VIGIA=dry` decide e registra no log, sem agir.
 *
 * `decide()` é pura (entra a foto do banco + a memória, sai a lista de ações); o
 * `tick()` lê o banco, chama `decide()` e executa, conferindo de novo no banco antes
 * de cada passo que mexe em servidor.
 */
const { createLogger } = require("../utils/logger");
const { STALE_MS } = require("./gameServerRegistry");

const log = createLogger("mm_vigia");

const MODES = Object.freeze(["off", "dry", "on"]);

function num(raw, def, { min = 0, max = Infinity } = {}) {
  if (raw == null || String(raw).trim() === "") return def;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < min || n > max) return def;
  return n;
}

/** Configuração do vigia a partir do ambiente. Qualquer valor estranho cai no padrão seguro. */
function readConfig(env = process.env) {
  const rawMode = String(env.MM_VIGIA == null ? "" : env.MM_VIGIA).trim().toLowerCase();
  const mode = MODES.includes(rawMode) ? rawMode : "off";
  const adapter = String(env.MM_VIGIA_ADAPTER || "railway").trim().toLowerCase();
  return {
    mode,
    invalidMode: !!rawMode && !MODES.includes(rawMode),
    adapter,
    max: Math.floor(num(env.MM_VIGIA_MAX, 0, { min: 0, max: 100 })),
    upPct: num(env.MM_VIGIA_UP_PCT, 80, { min: 1, max: 100 }) / 100,
    downPct: num(env.MM_VIGIA_DOWN_PCT, 20, { min: 0, max: 99 }) / 100,
    lowMs: num(env.MM_VIGIA_LOW_MIN, 30, { min: 0 }) * 60 * 1000,
    emptyMs: num(env.MM_VIGIA_EMPTY_S, 60, { min: 0 }) * 1000,
    bootMs: num(env.MM_VIGIA_BOOT_S, 300, { min: 5 }) * 1000,
    stopMs: num(env.MM_VIGIA_STOP_S, 180, { min: 5 }) * 1000,
    cleanupMs: num(env.MM_VIGIA_CLEANUP_S, 120, { min: 30 }) * 1000,
    intervalMs: num(env.MM_VIGIA_INTERVAL_S, 30, { min: 1, max: 3600 }) * 1000,
    alertMs: num(env.MM_VIGIA_ALERT_MIN, 360, { min: 1 }) * 60 * 1000,
  };
}

function newMemory() {
  return {
    lowSince: new Map(), // id → desde quando está abaixo do piso
    emptySince: new Map(), // id (draining) → desde quando está vazio
    starting: new Map(), // id → quando mandamos ligar (até aparecer no ar)
    stopping: new Map(), // id → quando mandamos desligar (até sair do ar)
  };
}

const ratio = (s) => {
  const vaga = Number(s.vaga_publica) || 0;
  const n = Number(s.jogadores) || 0;
  if (vaga <= 0) return n > 0 ? Infinity : 1;
  return n / vaga;
};

/**
 * Decide o que fazer agora. `servers` = linhas de `mm_game_server` com `online`
 * (batimento recente e status <> off) e `age_ms` (idade do batimento). `controllable`
 * = ids que o adaptador sabe ligar/desligar. Muda `mem` (relógios) e devolve as ações:
 *   { type: "ligar" | "reativar" | "drenar" | "desligar" | "marcar_off" | "limpar", id, ... }
 *   { type: "teto", ligados, max } · { type: "sem_servidor" } · { type: "ligou" | "desligou", id }
 *   { type: "ligar_timeout" | "desligar_timeout", id }
 */
function decide({ servers, now, cfg, mem, controllable = null }) {
  const actions = [];
  const byId = new Map(servers.map((s) => [s.id, s]));
  const can = (id) => !controllable || controllable.has(id);

  // 1) O que mandamos ligar já apareceu no ar? (ou demorou demais)
  for (const [id, since] of mem.starting) {
    const s = byId.get(id);
    if (s && s.online) {
      mem.starting.delete(id);
      actions.push({ type: "ligou", id, ms: now - since });
    } else if (now - since > cfg.bootMs) {
      mem.starting.delete(id);
      actions.push({ type: "ligar_timeout", id });
    }
  }

  // 2) O que mandamos desligar já saiu do ar? Então fica `off` de vez no banco.
  for (const [id, since] of mem.stopping) {
    const s = byId.get(id);
    if (!s || !s.online) {
      mem.stopping.delete(id);
      if (s && s.status !== "off") actions.push({ type: "marcar_off", id });
      actions.push({ type: "desligou", id, ms: now - since });
    } else if (now - since > cfg.stopMs) {
      mem.stopping.delete(id);
      actions.push({ type: "desligar_timeout", id });
    }
  }

  const online = servers.filter((s) => s.online);
  const onS = online.filter((s) => s.status === "on");
  const drainingS = online.filter((s) => s.status === "draining" && !mem.stopping.has(s.id));

  // 3) Servidor que morreu sem avisar (batimento parado há muito) volta a `off` e solta
  //    os jogadores presos em `mm_player_server` (a S2 deixou isto para o vigia).
  for (const s of servers) {
    if (s.online || s.status === "off" || mem.starting.has(s.id) || mem.stopping.has(s.id)) continue;
    if (Number(s.age_ms) > cfg.cleanupMs) actions.push({ type: "limpar", id: s.id });
  }

  // 4) Desligar: `draining` vazio há `emptyMs`. Jogador dentro = nunca.
  for (const s of drainingS) {
    if (Number(s.jogadores) > 0) {
      mem.emptySince.delete(s.id);
      continue;
    }
    if (!mem.emptySince.has(s.id)) mem.emptySince.set(s.id, now);
    if (now - mem.emptySince.get(s.id) >= cfg.emptyMs && can(s.id)) {
      actions.push({ type: "desligar", id: s.id });
    }
  }
  for (const id of [...mem.emptySince.keys()]) {
    if (!drainingS.some((s) => s.id === id)) mem.emptySince.delete(id);
  }

  // 5) Ligar: todos os `on` acima do teto de ocupação (ou nenhum `on`).
  const crowded = onS.length === 0 || onS.every((s) => ratio(s) >= cfg.upPct);
  let growing = false;
  if (crowded && mem.starting.size === 0) {
    growing = true;
    const back = [...drainingS].sort((a, b) => Number(b.jogadores) - Number(a.jogadores) || a.id.localeCompare(b.id))[0];
    if (back) {
      mem.emptySince.delete(back.id);
      actions.push({ type: "reativar", id: back.id });
    } else {
      const ligados = online.length + mem.starting.size;
      if (ligados >= cfg.max) {
        actions.push({ type: "teto", ligados, max: cfg.max });
      } else {
        const next = servers
          .filter((s) => !s.online && can(s.id) && !mem.stopping.has(s.id))
          .sort((a, b) => a.id.localeCompare(b.id))[0];
        if (next) {
          mem.starting.set(next.id, now);
          actions.push({ type: "ligar", id: next.id });
        } else {
          actions.push({ type: "sem_servidor" });
        }
      }
    }
  } else if (crowded) {
    growing = true; // já tem um subindo: espera ele aparecer
  }

  // 6) Drenar: abaixo do piso por `lowMs`, nunca o último `on`, um por vez, e só se
  //    os que ficam não passariam do teto de ocupação (senão o vigia ligaria de novo).
  for (const s of onS) {
    if (ratio(s) < cfg.downPct) {
      if (!mem.lowSince.has(s.id)) mem.lowSince.set(s.id, now);
    } else {
      mem.lowSince.delete(s.id);
    }
  }
  for (const id of [...mem.lowSince.keys()]) {
    if (!onS.some((s) => s.id === id)) mem.lowSince.delete(id);
  }
  if (!growing && mem.starting.size === 0 && onS.length >= 2) {
    const cand = onS
      .filter((s) => mem.lowSince.has(s.id) && now - mem.lowSince.get(s.id) >= cfg.lowMs)
      .sort((a, b) => Number(a.jogadores) - Number(b.jogadores) || b.id.localeCompare(a.id))[0];
    if (cand) {
      const rest = onS.filter((s) => s.id !== cand.id);
      const players = onS.reduce((n, s) => n + (Number(s.jogadores) || 0), 0);
      const cap = rest.reduce((n, s) => n + (Number(s.vaga_publica) || 0), 0);
      if (cap > 0 && players / cap < cfg.upPct) {
        mem.lowSince.delete(cand.id);
        actions.push({ type: "drenar", id: cand.id, jogadores: Number(cand.jogadores) || 0 });
      }
    }
  }

  return actions;
}

// ── Banco ──────────────────────────────────────────────────────────────────

const SQL_READ = `
  SELECT s.id, s.nome, s.status, s.jogadores, s.vaga_publica, s.vaga_convite,
         (s.status <> 'off' AND s.heartbeat_at > now() - make_interval(secs => $1)) AS online,
         CASE WHEN s.heartbeat_at IS NULL THEN NULL
              ELSE (EXTRACT(EPOCH FROM (now() - s.heartbeat_at)) * 1000)::bigint END AS age_ms
    FROM public.mm_game_server s
   ORDER BY s.id`;

const SQL_DRAIN = `UPDATE public.mm_game_server SET status = 'draining' WHERE id = $1 AND status = 'on' RETURNING id`;
const SQL_REACTIVATE = `UPDATE public.mm_game_server SET status = 'on' WHERE id = $1 AND status = 'draining' RETURNING id`;
// Releitura antes de desligar: precisa estar `draining`, no ar, com 0 jogadores e
// ninguém em `mm_player_server`. Qualquer outra coisa = não desliga.
const SQL_EMPTY_CHECK = `
  SELECT s.status, s.jogadores,
         (s.heartbeat_at > now() - make_interval(secs => $2)) AS online,
         (SELECT count(*)::int FROM public.mm_player_server p WHERE p.server_id = s.id) AS presos
    FROM public.mm_game_server s WHERE s.id = $1`;
const SQL_OFF = `UPDATE public.mm_game_server SET status = 'off', jogadores = 0 WHERE id = $1 AND status <> 'off'`;
const SQL_OFF_STALE = `
  UPDATE public.mm_game_server SET status = 'off', jogadores = 0
   WHERE id = $1 AND status <> 'off' AND heartbeat_at < now() - make_interval(secs => $2)
   RETURNING id`;
const SQL_FREE_PLAYERS = `DELETE FROM public.mm_player_server WHERE server_id = $1`;

/** Um `draining` está mesmo vazio agora? (a última palavra antes de desligar) */
async function isReallyEmpty(pool, id, staleMs = STALE_MS) {
  const { rows } = await pool.query(SQL_EMPTY_CHECK, [id, staleMs / 1000]);
  const r = rows[0];
  return !!r && r.status === "draining" && r.online === true && Number(r.jogadores) === 0 && Number(r.presos) === 0;
}

/**
 * Cria o vigia. `adapter` = `{ name, controls(id), ligar(server), desligar(server) }`.
 * `notify(alert)` avisa o admin (sino), já limitado por `alertMs` aqui dentro.
 */
function createVigia({ pool, adapter, cfg, notify = null, logger = log, clock = () => Date.now(), staleMs = STALE_MS }) {
  const mem = newMemory();
  const lastAlert = new Map(); // motivo → quando avisou
  const dry = cfg.mode === "dry";

  function alert(kind, data) {
    const now = clock();
    const last = lastAlert.get(kind);
    if (last != null && now - last < cfg.alertMs) return false;
    lastAlert.set(kind, now);
    if (notify) {
      Promise.resolve()
        .then(() => notify({ kind, ...data }))
        .catch((err) => logger.warn("aviso_admin.falhou", { kind, message: err && err.message }));
    }
    return true;
  }

  async function tick() {
    const { rows } = await pool.query(SQL_READ, [staleMs / 1000]);
    const servers = rows.map((r) => ({ ...r, online: r.online === true, age_ms: r.age_ms == null ? Infinity : Number(r.age_ms) }));
    const controllable = new Set(servers.map((s) => s.id).filter((id) => adapter.controls(id)));
    const now = clock();
    const actions = decide({ servers, now, cfg, mem, controllable });
    const byId = new Map(servers.map((s) => [s.id, s]));
    const resumo = servers.filter((s) => s.online).map((s) => `${s.id}:${s.status}:${s.jogadores}/${s.vaga_publica}`);

    for (const a of actions) {
      const s = byId.get(a.id);
      try {
        switch (a.type) {
          case "ligar":
            logger.info("vigia.ligar", { id: a.id, adapter: adapter.name, dry, no_ar: resumo });
            if (dry) {
              mem.starting.delete(a.id);
              break;
            }
            await adapter.ligar(s);
            break;
          case "reativar":
            logger.info("vigia.reativar", { id: a.id, dry, no_ar: resumo });
            if (!dry) await pool.query(SQL_REACTIVATE, [a.id]);
            break;
          case "drenar":
            logger.info("vigia.drenar", { id: a.id, jogadores: a.jogadores, dry, no_ar: resumo });
            if (!dry) await pool.query(SQL_DRAIN, [a.id]);
            break;
          case "desligar":
            if (!(await isReallyEmpty(pool, a.id, staleMs))) {
              mem.emptySince.delete(a.id);
              logger.info("vigia.desligar_adiado", { id: a.id, motivo: "ainda tem gente" });
              break;
            }
            logger.info("vigia.desligar", { id: a.id, adapter: adapter.name, dry });
            if (dry) break;
            mem.stopping.set(a.id, now);
            mem.emptySince.delete(a.id);
            await adapter.desligar(s);
            break;
          case "marcar_off":
            if (!dry) {
              await pool.query(SQL_OFF, [a.id]);
              await pool.query(SQL_FREE_PLAYERS, [a.id]);
            }
            break;
          case "limpar": {
            if (dry) break;
            const r = await pool.query(SQL_OFF_STALE, [a.id, cfg.cleanupMs / 1000]);
            if (r.rows && r.rows.length) {
              await pool.query(SQL_FREE_PLAYERS, [a.id]);
              logger.warn("vigia.limpou", { id: a.id, motivo: "sem batimento", idade_s: Math.round(Number(s && s.age_ms) / 1000) });
            }
            break;
          }
          case "ligou":
            logger.info("vigia.ligou", { id: a.id, em_s: Math.round(a.ms / 1000) });
            break;
          case "desligou":
            logger.info("vigia.desligou", { id: a.id, em_s: Math.round(a.ms / 1000) });
            break;
          case "ligar_timeout":
            logger.warn("vigia.ligar_timeout", { id: a.id });
            alert(`ligar_timeout:${a.id}`, { motivo: "ligar_timeout", id: a.id });
            break;
          case "desligar_timeout":
            logger.warn("vigia.desligar_timeout", { id: a.id });
            alert(`desligar_timeout:${a.id}`, { motivo: "desligar_timeout", id: a.id });
            break;
          case "teto":
            // Repete a cada passo enquanto está lotado: log e aviso só a cada `alertMs`.
            if (alert("teto", { motivo: "teto", ligados: a.ligados, max: a.max })) {
              logger.warn("vigia.teto", { ligados: a.ligados, max: a.max, no_ar: resumo });
            }
            break;
          case "sem_servidor":
            if (alert("sem_servidor", { motivo: "sem_servidor" })) logger.warn("vigia.sem_servidor", { no_ar: resumo });
            break;
          default:
            break;
        }
      } catch (err) {
        // Falha ao ligar/desligar: esquece o relógio para tentar de novo no próximo passo.
        if (a.type === "ligar") mem.starting.delete(a.id);
        if (a.type === "desligar") mem.stopping.delete(a.id);
        logger.error("vigia.falhou", { acao: a.type, id: a.id, message: err && err.message });
        alert(`falha:${a.type}:${a.id}`, { motivo: "falha", acao: a.type, id: a.id, erro: String((err && err.message) || "").slice(0, 200) });
      }
    }
    return actions;
  }

  return { tick, mem, cfg };
}

/** Texto do aviso ao admin (sino). `key` para o front traduzir; `text` em pt como reserva. */
function alertPayload(a) {
  const vars = { id: a.id || null, ligados: a.ligados ?? null, max: a.max ?? null, acao: a.acao || null };
  switch (a.motivo) {
    case "teto":
      return { key: "mmVigiaAlertCap", motivo: a.motivo, vars,
        text: `Os servidores do jogo estão cheios e o teto de ${a.max} servidor(es) ligado(s) foi atingido. Aumente o teto (MM_VIGIA_MAX) para o vigia ligar mais.` };
    case "sem_servidor":
      return { key: "mmVigiaAlertNoServer", motivo: a.motivo, vars,
        text: "Os servidores do jogo estão cheios e não há servidor desligado configurado para o vigia ligar." };
    case "ligar_timeout":
      return { key: "mmVigiaAlertStartTimeout", motivo: a.motivo, vars,
        text: `O servidor do jogo ${a.id} foi ligado, mas não apareceu no ar a tempo.` };
    case "desligar_timeout":
      return { key: "mmVigiaAlertStopTimeout", motivo: a.motivo, vars,
        text: `O servidor do jogo ${a.id} foi desligado, mas continua no ar.` };
    default:
      return { key: "mmVigiaAlertFailure", motivo: a.motivo || "falha", vars, erro: a.erro || null,
        text: `O vigia não conseguiu ${a.acao || "agir"} o servidor do jogo ${a.id || ""}.`.trim() };
  }
}

module.exports = { MODES, alertPayload, readConfig, newMemory, decide, createVigia, isReallyEmpty, _ratio: ratio };
