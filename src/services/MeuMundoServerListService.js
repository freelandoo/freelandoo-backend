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
 * - `ultimo`: só se aquele servidor está no ar agora;
 * - `fora` (modal da tela de título): os servidores registrados que NÃO estão no ar
 *   (desligados, sem batimento ou desligando), para a lista mostrar apagados;
 * - `historico`: até 30 servidores por onde o jogador já passou (migration 783), o mais
 *   recente primeiro, com `no_ar` e o nome quando o servidor ainda está registrado.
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
const HIST_MAX = 30;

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
function noAr(r) {
  return r.status === "on" && r.no_ar !== false;
}

function montarLista(rows, now) {
  const servers = rows.filter(noAr);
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

/** Linhas registradas que não estão no ar → `fora` (`draining` = desligando; o resto = `off`). */
function montarFora(rows) {
  return rows
    .filter((r) => !noAr(r))
    .map((r) => ({ id: r.id, nome: r.nome, status: r.status === "draining" ? "draining" : "off" }));
}

function iso(v) {
  const t = new Date(v).getTime();
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

/** Junta a parte do jogador (amigos por servidor, último servidor, histórico). Projeção pública. */
function projetar(lista, { amigos = {}, ultimo = null, fora = [], historico = [] } = {}) {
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
    fora: fora.map((f) => ({ id: f.id, nome: f.nome, status: f.status })),
    historico: historico
      .slice()
      .sort((a, b) => (new Date(b.em).getTime() || 0) - (new Date(a.em).getTime() || 0))
      .slice(0, HIST_MAX)
      .map((h) => {
      const conhecido = lista.find((s) => s.id === h.server_id) || fora.find((f) => f.id === h.server_id);
      return {
        id: h.server_id,
        nome: conhecido ? conhecido.nome : null,
        ultimo_em: iso(h.em),
        no_ar: ids.has(h.server_id),
      };
    }),
  };
}

// Todos os registrados; `no_ar` = ligado e com batimento recente (os outros vão para `fora`).
const SQL_SERVIDORES = `
  SELECT id, nome, url_publica, status, jogadores, vaga_publica, criado_em,
         (status = 'on' AND heartbeat_at IS NOT NULL AND heartbeat_at > now() - make_interval(secs => $1)) AS no_ar,
         (extract(epoch FROM now()) * 1000)::float8 AS agora
    FROM public.mm_game_server
   ORDER BY id`;

// Amigos (seguimento mútuo entre perfis pessoais) que estão em cada servidor no ar,
// mais o último servidor do jogador e o histórico. Uma ida ao banco.
const SQL_JOGADOR = `
  SELECT 'ultimo' AS k, ls.server_id, 0 AS n, NULL::timestamptz AS em
    FROM public.mm_player_last_server ls
   WHERE ls.id_user = $1
  UNION ALL
  SELECT 'hist' AS k, h.server_id, 0 AS n, h.ultimo_em AS em
    FROM (
      SELECT server_id, ultimo_em FROM public.mm_player_server_history
       WHERE id_user = $1 ORDER BY ultimo_em DESC, server_id LIMIT ${HIST_MAX}
    ) h
  UNION ALL
  SELECT 'amigos' AS k, ps.server_id, count(*)::int AS n, NULL::timestamptz AS em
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
  const { rows } = await db.query(SQL_SERVIDORES, [STALE_MS / 1000]);
  const now = rows.length ? Number(rows[0].agora) : Date.now();
  return { lista: montarLista(rows, now), fora: montarFora(rows) };
}

/** Parte comum (`{ lista, fora }`), com cache de 3 s (pedidos simultâneos dividem a mesma consulta). */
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
  const { lista, fora } = await listaComum({ db, clock });
  // O histórico existe mesmo sem servidor no ar (servidor apagado/desligado): sempre 1 consulta.
  const { rows } = await db.query(SQL_JOGADOR, [userId, lista.map((s) => s.id)]);
  const amigos = {};
  const historico = [];
  let ultimo = null;
  for (const r of rows) {
    if (r.k === "ultimo") ultimo = r.server_id;
    else if (r.k === "hist") historico.push({ server_id: r.server_id, em: r.em });
    else amigos[r.server_id] = Number(r.n) || 0;
  }
  return projetar(lista, { amigos, ultimo, fora, historico });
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
  montarFora,
  projetar,
  listaComum,
  listar,
  _resetCache,
};
