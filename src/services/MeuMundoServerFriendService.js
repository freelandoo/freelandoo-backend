/**
 * "Ir para o servidor do amigo" e casa em outro servidor (servidores do jogo, fatia S8).
 *
 * `GET /meu-mundo/servers/amigo/:id` diz em que servidor do jogo um AMIGO está agora
 * (amigo = seguimento mútuo entre perfis pessoais, a regra da S5/S7). Para quem não é
 * amigo a resposta é a mesma de "não existe" (404): nada sai sobre onde a pessoa está.
 * `:id` aceita o id do usuário ou o id de um perfil pessoal dele (perfil e lista de amigos).
 *
 * O que o front precisa para trocar: id, nome, endereço (`url` e `endpoint` wss), situação,
 * se é o mesmo servidor em que eu já estou e se precisa de convite (lotado).
 *
 * `serverOf(db, idUser)` = servidor NO AR em que a pessoa está (ou `null`): usado pelas
 * visitas para indicar a troca quando anfitrião e convidado estão em servidores diferentes.
 *
 * Sem servidor registrado (produção de hoje) ninguém está em servidor nenhum: o amigo
 * aparece como `online: false` e as visitas não mudam.
 */
const { STALE_MS, toWsEndpoint } = require("../realtime/gameServerRegistry");
const { situacao } = require("./MeuMundoServerListService");

const defaultDb = () => require("../databases");

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const NOT_FOUND = { statusCode: 404, code: "friend_not_found", key: "mmFriendNotFound", error: "Amigo não encontrado." };

const PESSOAL = `COALESCE(p.is_clan, false) = false AND COALESCE(p.is_community, false) = false`;

// $1 = eu, $2 = id do usuário ou de um perfil pessoal dele. Uma consulta: quem é,
// se somos amigos (mútuo), onde ele está e onde eu estou.
const SQL_FRIEND = `
  WITH alvo AS (
    SELECT COALESCE(
      (SELECT p.id_user FROM public.tb_profile p
        WHERE p.id_profile = $2::uuid AND p.deleted_at IS NULL AND ${PESSOAL}),
      (SELECT u.id_user FROM public.tb_user u WHERE u.id_user = $2::uuid)
    ) AS id
  )
  SELECT a.id::text AS id_user,
         (EXISTS (SELECT 1 FROM public.tb_user_follow f
                    JOIN public.tb_profile p ON p.id_profile = f.target_profile_id
                   WHERE f.follower_user_id = $1 AND f.deleted_at IS NULL AND p.deleted_at IS NULL
                     AND p.id_user = a.id AND ${PESSOAL})
          AND EXISTS (SELECT 1 FROM public.tb_user_follow f
                    JOIN public.tb_profile p ON p.id_profile = f.target_profile_id
                   WHERE f.follower_user_id = a.id AND f.deleted_at IS NULL AND p.deleted_at IS NULL
                     AND p.id_user = $1 AND ${PESSOAL})) AS amigos,
         g.id AS server_id, g.nome, g.url_publica, g.status, g.jogadores, g.vaga_publica,
         (g.id IS NOT NULL AND g.status <> 'off' AND g.heartbeat_at > now() - make_interval(secs => $3)) AS no_ar,
         (SELECT m.server_id FROM public.mm_player_server m
            JOIN public.mm_game_server mg ON mg.id = m.server_id
           WHERE m.id_user = $1 AND mg.status <> 'off'
             AND mg.heartbeat_at > now() - make_interval(secs => $3)) AS meu_server
    FROM alvo a
    LEFT JOIN public.mm_player_server ps ON ps.id_user = a.id
    LEFT JOIN public.mm_game_server g ON g.id = ps.server_id
   WHERE a.id IS NOT NULL`;

const SQL_SERVER_OF = `
  SELECT g.id, g.nome, g.url_publica, g.status, g.jogadores, g.vaga_publica
    FROM public.mm_player_server ps
    JOIN public.mm_game_server g ON g.id = ps.server_id
   WHERE ps.id_user = $1 AND g.status <> 'off'
     AND g.heartbeat_at > now() - make_interval(secs => $2)`;

/** Linha de `mm_game_server` → o que o front precisa para trocar de servidor. */
function serverView(row) {
  const draining = row.status === "draining";
  const sit = draining ? "desligando" : situacao(row.jogadores, row.vaga_publica);
  return {
    id: row.id || row.server_id,
    nome: row.nome,
    url: row.url_publica || null,
    endpoint: toWsEndpoint(row.url_publica, "/mm-ws"),
    situacao: sit,
    // Lotado na vaga pública: só entra com convite do amigo (S7). Desligando: não entra.
    precisa_convite: sit === "lotado",
    pode_entrar: !draining,
  };
}

/** `GET /meu-mundo/servers/amigo/:id`. */
async function ondeEsta(idUser, idParam, db = defaultDb()) {
  const id = String(idParam || "").trim();
  if (!UUID_RE.test(id)) return { ...NOT_FOUND };
  const { rows } = await db.query(SQL_FRIEND, [idUser, id, STALE_MS / 1000]);
  const r = rows[0];
  if (!r || !r.amigos || r.id_user === String(idUser)) return { ...NOT_FOUND };
  if (!r.no_ar) return { amigo: { id_user: r.id_user }, online: false, server: null, mesmo_servidor: false };
  return {
    amigo: { id_user: r.id_user },
    online: true,
    server: serverView(r),
    mesmo_servidor: !!r.meu_server && r.meu_server === r.server_id,
  };
}

/** Servidor no ar em que `idUser` está agora (visão para o front) ou `null`. */
async function serverOf(idUser, db = defaultDb()) {
  if (!UUID_RE.test(String(idUser || ""))) return null;
  const { rows } = await db.query(SQL_SERVER_OF, [idUser, STALE_MS / 1000]);
  return rows[0] ? serverView(rows[0]) : null;
}

module.exports = { ondeEsta, serverOf, serverView, NOT_FOUND, SQL_FRIEND, SQL_SERVER_OF };
