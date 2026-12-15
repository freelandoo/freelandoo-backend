/**
 * Troca de servidor do jogo (servidores do jogo, fatia S8).
 *
 * A troca = sair da sala aqui → reserva no outro servidor → entrar lá. O servidor é um
 * canal: personagem, casa, inventário, vida e energia já moram no banco. O que só a
 * sala guarda na memória (lugar para "voltar onde parou", veículo em uso) vai ao banco
 * em `POST /meu-mundo/servers/sair` ANTES da resposta; só então o front pede a entrada
 * no outro servidor (`/convite/aceitar`, se veio de convite, e a porta de sempre).
 *
 * Num processo sem `GAME_SERVER_ID` (produção de hoje) responde 409 `no_game_server`:
 * não há para onde trocar e nada muda.
 */
const admission = require("../realtime/meuMundoAdmission");

const defaultDb = () => require("../databases");

const NO_SERVER = { statusCode: 409, code: "no_game_server", key: "mmNoGameServer", error: "Este servidor não troca de servidor." };
const IN_MINIGAME = {
  statusCode: 409,
  code: "switch_in_minigame",
  key: "mmSwitchInMinigame",
  error: "Termine o minijogo antes de trocar de servidor.",
};

const SQL_DROP_PLAYER = `DELETE FROM public.mm_player_server WHERE id_user = $1 AND server_id = $2`;

/** `POST /meu-mundo/servers/sair` → `{ ok, server_id, saiu, cena }`. */
async function sair(idUser, db = defaultDb(), realtime = require("../realtime/meuMundo")) {
  if (!admission.enabled()) return { ...NO_SERVER };
  const st = admission.status();
  const r = await realtime.leaveForSwitch(idUser);
  if (r && r.error === "in_minigame") return { ...IN_MINIGAME };
  // Sai da lista deste servidor já (o batimento faria em até 5 s): o "onde está o amigo"
  // não aponta para cá enquanto ele entra no outro.
  try {
    await db.query(SQL_DROP_PLAYER, [idUser, st.server_id]);
  } catch {
    /* o batimento corrige */
  }
  return { ok: true, server_id: st.server_id, saiu: !!(r && r.left), cena: (r && r.scene) || null };
}

module.exports = { sair, NO_SERVER, IN_MINIGAME, SQL_DROP_PLAYER };
