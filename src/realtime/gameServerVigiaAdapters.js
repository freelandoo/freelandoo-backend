/**
 * Como o vigia (S11) liga e desliga um servidor do jogo. Dois adaptadores com a
 * mesma cara: `{ name, controls(id), ligar(server), desligar(server) }`.
 *
 * `railway` — API GraphQL do Railway. Cada servidor do jogo é um SERVIÇO do Railway
 *   já criado (com `PROCESS_ROLE=game` e `GAME_SERVER_ID`); o vigia só liga e desliga.
 *     MM_VIGIA_RAILWAY_TOKEN       token (só por variável de ambiente; nunca em arquivo)
 *     MM_VIGIA_RAILWAY_TOKEN_KIND  `project` (padrão, header Project-Access-Token) | `account` (Bearer)
 *     MM_VIGIA_RAILWAY_ENV         id do ambiente (padrão: RAILWAY_ENVIRONMENT_ID, que o Railway injeta)
 *     MM_VIGIA_RAILWAY_SERVICES    JSON { "<GAME_SERVER_ID>": "<serviceId do Railway>", … }
 *   ligar    = `serviceInstanceRedeploy` (sobe de novo o último deploy do serviço)
 *   desligar = `deploymentStop` nos deploys ativos do serviço (SIGTERM → desligamento gracioso)
 *
 * `local` — para teste na máquina: sobe `node index.js` como `PROCESS_ROLE=game` na porta
 *   indicada e derruba o processo que ele mesmo subiu.
 *     MM_VIGIA_LOCAL_PORTS  JSON { "jogo-2": 4002, … }
 *   Recusa rodar com NODE_ENV=production.
 */
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");
const { createLogger } = require("../utils/logger");

const log = createLogger("mm_vigia");

const RAILWAY_URL = "https://backboard.railway.com/graphql/v2";
const ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;

function parseMap(raw, valueOk) {
  if (!raw || !String(raw).trim()) return new Map();
  let obj;
  try {
    obj = JSON.parse(String(raw));
  } catch {
    throw new Error("mapa inválido (JSON esperado)");
  }
  const out = new Map();
  for (const [k, v] of Object.entries(obj || {})) {
    const id = String(k).trim().toLowerCase();
    if (ID_RE.test(id) && valueOk(v)) out.set(id, v);
  }
  return out;
}

// ── Railway ────────────────────────────────────────────────────────────────

const ACTIVE = new Set(["SUCCESS", "DEPLOYING", "BUILDING", "INITIALIZING", "QUEUED", "WAITING", "SLEEPING"]);

function createRailwayAdapter({ env = process.env, fetchFn = globalThis.fetch, logger = log } = {}) {
  const token = String(env.MM_VIGIA_RAILWAY_TOKEN || "").trim();
  const kind = String(env.MM_VIGIA_RAILWAY_TOKEN_KIND || "project").trim().toLowerCase();
  const environmentId = String(env.MM_VIGIA_RAILWAY_ENV || env.RAILWAY_ENVIRONMENT_ID || "").trim();
  const services = parseMap(env.MM_VIGIA_RAILWAY_SERVICES, (v) => typeof v === "string" && /^[0-9a-f-]{36}$/i.test(v));
  const ready = !!token && !!environmentId && services.size > 0;
  if (!ready) {
    logger.warn("vigia.railway_incompleto", {
      token: !!token,
      ambiente: !!environmentId,
      servicos: services.size,
    });
  }

  async function gql(query, variables) {
    const headers = { "Content-Type": "application/json", "User-Agent": "freelandoo-vigia/1" };
    if (kind === "account") headers.Authorization = `Bearer ${token}`;
    else headers["Project-Access-Token"] = token;
    const res = await fetchFn(RAILWAY_URL, { method: "POST", headers, body: JSON.stringify({ query, variables }) });
    let j = null;
    try {
      j = await res.json();
    } catch {
      /* sem corpo */
    }
    if (!res.ok || !j || j.errors) {
      const msg = (j && j.errors && j.errors[0] && j.errors[0].message) || `HTTP ${res.status}`;
      throw new Error(`railway: ${msg}`);
    }
    return j.data;
  }

  function serviceOf(server) {
    const id = server && server.id;
    const serviceId = services.get(id);
    if (!ready || !serviceId) throw new Error(`railway: sem serviço configurado para ${id}`);
    return serviceId;
  }

  return {
    name: "railway",
    controls: (id) => ready && services.has(id),
    async ligar(server) {
      const serviceId = serviceOf(server);
      await gql(
        "mutation($s:String!,$e:String!){ serviceInstanceRedeploy(serviceId:$s, environmentId:$e) }",
        { s: serviceId, e: environmentId },
      );
    },
    async desligar(server) {
      const serviceId = serviceOf(server);
      const data = await gql(
        "query($s:String!,$e:String!){ deployments(first:10, input:{ serviceId:$s, environmentId:$e }){ edges{ node{ id status } } } }",
        { s: serviceId, e: environmentId },
      );
      const ids = ((data && data.deployments && data.deployments.edges) || [])
        .map((e) => e.node)
        .filter((n) => n && ACTIVE.has(n.status))
        .map((n) => n.id);
      for (const id of ids) {
        await gql("mutation($id:String!){ deploymentStop(id:$id) }", { id });
      }
      return { parados: ids.length };
    },
  };
}

// ── Local (teste) ──────────────────────────────────────────────────────────

const OWN_VARS = /^(PORT|PROCESS_ROLE|GAME_SERVER_ID|GAME_SERVER_NAME|GAME_SERVER_PUBLIC_URL|MM_VIGIA.*)$/;

function createLocalAdapter({ env = process.env, logger = log, entry = path.resolve(__dirname, "../../index.js") } = {}) {
  const ports = parseMap(env.MM_VIGIA_LOCAL_PORTS, (v) => Number.isInteger(Number(v)) && Number(v) > 0 && Number(v) < 65536);
  const blocked = String(env.NODE_ENV || "").toLowerCase() === "production";
  if (blocked) logger.warn("vigia.local_bloqueado", { motivo: "NODE_ENV=production" });
  const children = new Map(); // id → ChildProcess
  const logDir = String(env.MM_VIGIA_LOCAL_LOG_DIR || os.tmpdir());

  return {
    name: "local",
    controls: (id) => !blocked && ports.has(id),
    async ligar(server) {
      const id = server.id;
      if (blocked || !ports.has(id)) throw new Error(`local: sem porta para ${id}`);
      const old = children.get(id);
      if (old && old.exitCode == null && !old.killed) return { pid: old.pid, ja: true };
      const port = Number(ports.get(id));
      const childEnv = {};
      for (const [k, v] of Object.entries(env)) if (!OWN_VARS.test(k)) childEnv[k] = v;
      Object.assign(childEnv, {
        PORT: String(port),
        PROCESS_ROLE: "game",
        GAME_SERVER_ID: id,
        GAME_SERVER_NAME: server.nome || id,
        GAME_SERVER_PUBLIC_URL: `http://127.0.0.1:${port}`,
      });
      const file = path.join(logDir, `mm-vigia-${id}.log`);
      const out = fs.openSync(file, "a");
      const child = spawn(process.execPath, [entry], { cwd: path.dirname(entry), env: childEnv, stdio: ["ignore", out, out] });
      fs.closeSync(out);
      children.set(id, child);
      child.on("exit", (code, signal) => {
        logger.info("vigia.local_saiu", { id, pid: child.pid, code, signal });
        if (children.get(id) === child) children.delete(id);
      });
      logger.info("vigia.local_subiu", { id, port, pid: child.pid, log: file });
      return { pid: child.pid };
    },
    async desligar(server) {
      const child = children.get(server.id);
      if (!child) throw new Error(`local: ${server.id} não foi ligado por este vigia`);
      child.kill("SIGTERM"); // no Windows vira término direto; o vigia marca `off` depois
      return { pid: child.pid };
    },
    _children: children,
  };
}

function createAdapter(cfg, env = process.env) {
  if (cfg.adapter === "local") return createLocalAdapter({ env });
  if (cfg.adapter === "railway") return createRailwayAdapter({ env });
  throw new Error(`adaptador desconhecido: ${cfg.adapter}`);
}

// Um adaptador só por processo (S12): o vigia e o painel admin usam o MESMO, para o
// `local` saber desligar o que o outro ligou. Adaptador desconhecido = `null`.
let shared = null;
let sharedKey = null;
function sharedAdapter(cfg, env = process.env) {
  if (shared && sharedKey === cfg.adapter) return shared;
  try {
    shared = createAdapter(cfg, env);
  } catch {
    shared = null;
  }
  sharedKey = cfg.adapter;
  return shared;
}

module.exports = { createAdapter, sharedAdapter, createRailwayAdapter, createLocalAdapter, parseMap };
