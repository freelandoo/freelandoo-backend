/**
 * Lista de servidores do jogo (servidores do jogo, fatia S5) — `GET /meu-mundo/servers`.
 *
 * Parte comum a todos (cache de 3 s por processo): os servidores no ar (`status = 'on'`
 * e batimento nos últimos 20 s), com situação, `recomendado` e `novo`.
 * Parte de cada jogador (1 consulta, só quando há servidor no ar): amigos em cada
 * servidor (só a contagem) e o último servidor em que esteve.
 *
 * Regras (decididas no plano `MEU MUNDO 3D/planos/2026-12-15-servidores-do-jogo-PLANO.md` § S5):
 * - situação pela vaga PÚBLICA: < 50 % Tranquilo, < 85 % Movimentado, senão Lotado;
 * - `recomendado`: entre os que não estão lotados, o MAIS VAZIO que tenha ao menos 10 %
 *   (não manda ninguém para um servidor deserto); se todos estão abaixo de 10 %, o que
 *   tem MAIS gente (para juntar). Empate = menor id. Nenhum disponível = `null`;
 * - `novo`: no ar há menos de 30 min desde que o servidor foi criado, e só quando há
 *   mais de um na lista (o selo serve para mostrar "abriu outro");
 * - servidor em `draining` (desligando) não aparece: não aceita ninguém novo;
 * - amigo = seguimento MÚTUO (eu sigo um perfil pessoal da pessoa e ela segue um meu;
 *   clã e comunidade não contam). Só o número sai; quem são, nunca;
 * - `ultimo`: só se aquele servidor está no ar agora.
 *
 * Sem nenhum servidor registrado (produção de hoje, `PROCESS_ROLE=all`): `servers: []`,
 * `recomendado: null`, `ultimo: null` — o front entra direto, como hoje.
 */
const { STALE_MS } = require("../realtime/gameServerRegistry");

// O pool só é carregado quando a rota é usada de verdade (o teste passa um banco falso).
const defaultDb = () => require("../databases");

const CACHE_MS = 3000;
const NOVO_MS = 30 * 60 * 1000;
const FAIXA_TRANQUILO = 0.5;
const FAIXA_MOVIMENTADO = 0.85;
const MIN_FILL = 0.1;

/** Situação pela ocupação da vaga pública. */
function situacao(jogadores, vagaPublica) {
  const vaga = Number(vagaPublica) || 0;
  const n = Math.max(0, Number(jogadores) || 0);
  if (vaga <= 0) return "lotado";
  const pct = n / vaga;
  if (pct < FAIXA_TRANQUILO) return "tranquilo";
  if (pct < FAIXA_MOVIMENTADO) return "movimentado";
  return "lotado";
}

function ocupacao(s) {
  const vaga = Number(s.vaga_publica) || 0;
  return vaga > 0 ? Math.max(0, Number(s.jogadores) || 0) / vaga : Infinity;
}

/** Id do servidor recomendado (ver regra no topo) ou `null`. */
function recomendado(servers) {
  const livres = servers.filter((s) => situacao(s.jogadores, s.vaga_publica) !== "lotado");
  if (!livres.length) return null;
  const byId = (a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const cheios = livres.filter((s) => ocupacao(s) >= MIN_FILL);
  if (cheios.length) {
    cheios.sort((a, b) => ocupacao(a) - ocupacao(b) || byId(a, b));
    return cheios[0].id;
  }
  livres.sort((a, b) => ocupacao(b) - ocupacao(a) || byId(a, b));
  return livres[0].id;
}

/**
 * Linhas de `mm_game_server` no ar → parte comum da resposta (sem dados de jogador).
 * `now` em ms (relógio do banco, para `novo` não depender do relógio do processo).
 */
function montarLista(rows, now) {
  const servers = rows.filter((r) => r.status === "on");
  const rec = recomendado(servers);
  const varios = servers.length > 1;
  return servers.map((s) => {
    const criado = new Date(s.criado_em).getTime();
    return {
      id: s.id,
      nome: s.nome,
      url: s.url_publica || null,
      situacao: situacao(s.jogadores, s.vaga_publica),
      recomendado: s.id === rec,
      novo: varios && Number.isFinite(criado) && now - criado < NOVO_MS,
    };
  });
}

/** Junta a parte do jogador (amigos por servidor, último servidor). Projeção pública. */
function projetar(lista, { amigos = {}, ultimo = null } = {}) {
  const ids = new Set(lista.map((s) => s.id));
  const ult = ultimo && ids.has(ultimo) ? ultimo : null;
  const rec = lista.find((s) => s.recomendado);
  return {
    servers: lista.map((s) => ({
      id: s.id,
      nome: s.nome,
      url: s.url,
      situacao: s.situacao,
      recomendado: s.recomendado,
      novo: s.novo,
      ultimo: s.id === ult,
      amigos: Math.max(0, Number(amigos[s.id]) || 0),
    })),
    recomendado: rec ? rec.id : null,
    ultimo: ult,
  };
}

const SQL_ONLINE = `
  SELECT id, nome, url_publica, status, jogadores, vaga_publica, criado_em,
         (extract(epoch FROM now()) * 1000)::float8 AS agora
    FROM public.mm_game_server
   WHERE status = 'on' AND heartbeat_at > now() - make_interval(secs => $1)
   ORDER BY id`;

// Amigos (seguimento mútuo entre perfis pessoais) que estão em cada servidor no ar,
// mais o último servidor do jogador. Uma ida ao banco.
const SQL_JOGADOR = `
  SELECT 'ultimo' AS k, ls.server_id, 0 AS n
    FROM public.mm_player_last_server ls
   WHERE ls.id_user = $1
  UNION ALL
  SELECT 'amigos' AS k, ps.server_id, count(*)::int AS n
    FROM (
      SELECT DISTINCT p.id_user
        FROM public.tb_user_follow f
        JOIN public.tb_profile p ON p.id_profile = f.target_profile_id
       WHERE f.follower_user_id = $1 AND f.deleted_at IS NULL AND p.deleted_at IS NULL
         AND p.id_user <> $1 AND COALESCE(p.is_clan, false) = false AND COALESCE(p.is_community, false) = false
    ) eu
    JOIN public.mm_player_server ps ON ps.id_user = eu.id_user AND ps.server_id = ANY($2::varchar[])
   WHERE EXISTS (
     SELECT 1 FROM public.tb_user_follow f2
       JOIN public.tb_profile p2 ON p2.id_profile = f2.target_profile_id
      WHERE f2.follower_user_id = eu.id_user AND f2.deleted_at IS NULL AND p2.deleted_at IS NULL
        AND p2.id_user = $1 AND COALESCE(p2.is_clan, false) = false AND COALESCE(p2.is_community, false) = false
   )
   GROUP BY ps.server_id`;

let cache = { at: 0, value: null, loading: null };

async function carregarComum(db) {
  const { rows } = await db.query(SQL_ONLINE, [STALE_MS / 1000]);
  const now = rows.length ? Number(rows[0].agora) : Date.now();
  return montarLista(rows, now);
}

/** Parte comum, com cache de 3 s (pedidos simultâneos dividem a mesma consulta). */
function listaComum({ db = defaultDb(), clock = Date.now } = {}) {
  const t = clock();
  if (cache.value && t - cache.at < CACHE_MS) return Promise.resolve(cache.value);
  if (cache.loading) return cache.loading;
  cache.loading = carregarComum(db)
    .then((value) => {
      cache = { at: clock(), value, loading: null };
      return value;
    })
    .catch((err) => {
      cache.loading = null;
      throw err;
    });
  return cache.loading;
}

/** Resposta inteira de `GET /meu-mundo/servers` para o jogador `userId`. */
async function listar(userId, { db = defaultDb(), clock = Date.now } = {}) {
  const lista = await listaComum({ db, clock });
  if (!lista.length) return projetar(lista);
  const { rows } = await db.query(SQL_JOGADOR, [userId, lista.map((s) => s.id)]);
  const amigos = {};
  let ultimo = null;
  for (const r of rows) {
    if (r.k === "ultimo") ultimo = r.server_id;
    else amigos[r.server_id] = Number(r.n) || 0;
  }
  return projetar(lista, { amigos, ultimo });
}

/** Só para teste. */
function _resetCache() {
  cache = { at: 0, value: null, loading: null };
}

module.exports = {
  CACHE_MS,
  NOVO_MS,
  MIN_FILL,
  situacao,
  recomendado,
  montarLista,
  projetar,
  listaComum,
  listar,
  _resetCache,
};
