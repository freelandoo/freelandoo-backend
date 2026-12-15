/**
 * Convite para o servidor do jogo (servidores do jogo, fatia S7).
 *
 * Emitir: quem está DENTRO deste servidor convida um amigo (seguimento mútuo entre
 * perfis pessoais, a mesma regra da lista de servidores da S5). O token vale 10 min,
 * só para aquele amigo e só para este servidor.
 *
 * Aceitar: o amigo apresenta o token a este servidor, que reserva a vaga por 60 s
 * (cabe até `vaga_publica + vaga_convite`). Depois ele entra pela porta de sempre
 * (`/meu-mundo/admin/neighborhood` ou `/session`) dentro desse prazo.
 */
const admission = require("../realtime/meuMundoAdmission");

const defaultDb = () => require("../databases");

const SQL_FRIENDS = `
  SELECT EXISTS (
    SELECT 1 FROM public.tb_user_follow f
      JOIN public.tb_profile p ON p.id_profile = f.target_profile_id
     WHERE f.follower_user_id = $1 AND f.deleted_at IS NULL AND p.deleted_at IS NULL AND p.id_user = $2
       AND COALESCE(p.is_clan, false) = false AND COALESCE(p.is_community, false) = false
  ) AND EXISTS (
    SELECT 1 FROM public.tb_user_follow f
      JOIN public.tb_profile p ON p.id_profile = f.target_profile_id
     WHERE f.follower_user_id = $2 AND f.deleted_at IS NULL AND p.deleted_at IS NULL AND p.id_user = $1
       AND COALESCE(p.is_clan, false) = false AND COALESCE(p.is_community, false) = false
  ) AS amigos`;

const NO_SERVER = { statusCode: 409, code: "no_game_server", key: "mmNoGameServer", error: "Este servidor não recebe convites." };

async function areFriends(db, a, b) {
  const { rows } = await db.query(SQL_FRIENDS, [a, b]);
  return !!(rows[0] && rows[0].amigos);
}

/** `POST /meu-mundo/servers/convite` `{ to }` → `{ token, server_id, expira_em }`. */
async function emitir(idUser, body = {}, db = defaultDb()) {
  if (!admission.enabled()) return { ...NO_SERVER };
  const to = String((body && body.to) || "").trim();
  if (!admission.isUuid(to) || to === String(idUser)) {
    return { statusCode: 400, code: "invite_bad_target", key: "mmInviteBadTarget", error: "Escolha um amigo para convidar." };
  }
  if (!admission.insideSet().has(String(idUser))) {
    return { statusCode: 409, code: "invite_not_inside", key: "mmInviteNotInside", error: "Entre no servidor para convidar um amigo." };
  }
  if (!(await areFriends(db, idUser, to))) {
    return { statusCode: 403, code: "invite_not_friend", key: "mmInviteNotFriend", error: "Só dá para convidar amigos (vocês se seguem)." };
  }
  const st = admission.status();
  const { token, expira_em } = admission.issueInvite({ serverId: st.server_id, from: idUser, to });
  return { token, server_id: st.server_id, expira_em };
}

/** `POST /meu-mundo/servers/convite/aceitar` `{ token }` → `{ ok, server_id, reservada_ate }`. */
async function aceitar(idUser, body = {}) {
  return admission.acceptInvite(idUser, body && body.token);
}

module.exports = { emitir, aceitar, areFriends, SQL_FRIENDS };
