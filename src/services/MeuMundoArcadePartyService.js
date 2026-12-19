// src/services/MeuMundoArcadePartyService.js — MEU MUNDO 3D: ARCADE em dupla (mig 786).
//
// O anfitrião (conta com acesso ao jogo) abre a dupla e recebe um código. O convidado
// entra com o código SEM CONTA, escolhe só Vampiro ou Raposa e espera: quando o anfitrião
// abre uma partida (`launch`), o convidado cai na mesma sala. Quem comanda é o anfitrião:
// minijogo, fase, modo e veículo saem do `launch` gravado aqui, nunca do aparelho do convidado.
//
// Vitórias: a SALA diz quem venceu (`settle`). Contam para quem tem cadastro; o convidado
// sem conta joga igual, mas não guarda vitória nenhuma.

const crypto = require("crypto");
const pool = require("../databases");
const MeuMundoStorage = require("../storages/MeuMundoStorage");
const gameServerRegistry = require("../realtime/gameServerRegistry");
const { ARCADE_BODIES, newCode, normalizeCode } = require("../utils/meuMundoArcade");
const { createLogger } = require("../utils/logger");

const log = createLogger("mm.arcade.party");

/** Sem sinal por mais que isto = aparece desconectado. */
const ONLINE_S = 15;
/** Convidado sumido por mais que isto perde o lugar se outra pessoa usar o código. */
const GUEST_HOLD_S = 45;
/** Dupla velha: abrir o Arcade de novo depois disto gera outro código. */
const PARTY_TTL_H = 12;
const GUEST_NAME = "Convidado";

const sha = (s) => crypto.createHash("sha256").update(String(s)).digest("hex");
const fail = (error, statusCode, code) => ({ error, statusCode, ...(code ? { code } : {}) });
const GONE = () => fail("Código não encontrado. Confira com quem convidou você.", 404, "arcade_code");
const LOST = () => fail("Você saiu desta dupla. Entre de novo com o código.", 409, "arcade_lost");

const SELECT = `
  SELECT p.*, h.username AS host_name, g.username AS guest_name,
         p.host_seen > now() - make_interval(secs => ${ONLINE_S}) AS host_online,
         p.guest_seen > now() - make_interval(secs => ${ONLINE_S}) AS guest_online,
         p.guest_seen > now() - make_interval(secs => ${GUEST_HOLD_S}) AS guest_held,
         p.created_at > now() - make_interval(hours => ${PARTY_TTL_H}) AS fresh,
         (SELECT COALESCE(SUM(s.wins), 0)::int FROM public.tb_mm_arcade_score s WHERE s.id_user = p.id_host) AS host_total,
         (SELECT COALESCE(SUM(s.wins), 0)::int FROM public.tb_mm_arcade_score s WHERE s.id_user = p.guest_user) AS guest_total
    FROM public.tb_mm_arcade_party p
    JOIN public.tb_user h ON h.id_user = p.id_host
    LEFT JOIN public.tb_user g ON g.id_user = p.guest_user`;

const one = async (where, args) => (await pool.query(`${SELECT} WHERE ${where}`, args)).rows[0] || null;

/** O que os dois aparelhos veem (sem id de ninguém). */
function view(p) {
  return {
    code: p.code,
    rounds: p.rounds,
    host: { name: String(p.host_name || "morador").slice(0, 24), body: p.host_body, online: !!p.host_online, wins: p.host_wins, total: p.host_total },
    guest: p.guest_key
      ? {
          name: p.guest_user ? String(p.guest_name || "morador").slice(0, 24) : GUEST_NAME,
          body: p.guest_body,
          online: !!p.guest_online,
          registered: !!p.guest_user,
          // sem cadastro não contabiliza
          wins: p.guest_user ? p.guest_wins : null,
          total: p.guest_user ? p.guest_total : null,
        }
      : null,
    launch: p.launch_open && p.launch ? { seq: p.launch_seq, game: p.launch.game, extra: p.launch.extra || {} } : null,
    server: p.server_id && p.server_url ? { id: p.server_id, url: p.server_url } : null,
  };
}

const guestOk = (p, pass) => !!(p && p.guest_secret && typeof pass === "string" && pass && sha(pass) === p.guest_secret);

class MeuMundoArcadePartyService {
  // ── anfitrião ───────────────────────────────────────────────────────────────

  /** Abre a dupla do anfitrião (ou devolve a que já está aberta; `fresh` = código novo). */
  static async open(idUser, { body, fresh = false } = {}) {
    if (!ARCADE_BODIES.includes(body)) return fail("Personagem inválido", 400);
    const srv = gameServerRegistry.publicRef();
    const cur = await one("p.id_host = $1", [idUser]);
    if (cur && cur.fresh && !fresh) {
      await pool.query(
        `UPDATE public.tb_mm_arcade_party SET host_body = $2, host_seen = now(), server_id = $3, server_url = $4, launch_open = FALSE WHERE id_host = $1`,
        [idUser, body, srv ? srv.id : null, srv ? srv.url : null]
      );
      return { party: view(await one("p.id_host = $1", [idUser])) };
    }
    for (let i = 0; i < 5; i++) {
      const r = await pool.query(
        `
         INSERT INTO public.tb_mm_arcade_party (code, id_host, host_body, server_id, server_url) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (id_host) DO UPDATE SET code = EXCLUDED.code, host_body = EXCLUDED.host_body, host_seen = now(), host_wins = 0,
           server_id = EXCLUDED.server_id, server_url = EXCLUDED.server_url, guest_key = NULL, guest_secret = NULL, guest_user = NULL,
           guest_body = NULL, guest_seen = NULL, guest_wins = 0, rounds = 0, launch_open = FALSE, launch_room = NULL, launch = NULL, created_at = now()
         RETURNING code`,
        [newCode(), idUser, body, srv ? srv.id : null, srv ? srv.url : null]
      ).catch((err) => {
        if (err.code === "23505") return null; // código repetido: sorteia outro
        throw err;
      });
      if (r) return { party: view(await one("p.id_host = $1", [idUser])) };
    }
    return fail("A sala do Arcade não abriu agora.", 503);
  }

  /** Estado para o anfitrião (também é o sinal de que ele está aqui). */
  static async hostState(idUser) {
    await pool.query(
      `UPDATE public.tb_mm_arcade_party SET host_seen = now() WHERE id_host = $1 AND host_seen < now() - interval '3 seconds'`,
      [idUser]
    );
    const p = await one("p.id_host = $1", [idUser]);
    return p ? { party: view(p) } : GONE();
  }

  /** O anfitrião abriu uma partida: o convidado entra na mesma sala. Devolve o número dela (ou null). */
  static async launch(idUser, { code, game, body, extra, roomId }) {
    // a sala é deste processo: o convidado vem para cá, mesmo que a dupla tenha sido aberta em outro
    const srv = gameServerRegistry.publicRef();
    const r = await pool.query(
      `UPDATE public.tb_mm_arcade_party SET launch_seq = launch_seq + 1, launch_open = TRUE, launch_room = $3, launch = $4, host_body = $5, host_seen = now(),
              server_id = $6, server_url = $7
        WHERE id_host = $1 AND code = $2 RETURNING launch_seq`,
      [idUser, code, roomId, JSON.stringify({ game, extra }), body, srv ? srv.id : null, srv ? srv.url : null]
    );
    return r.rows[0] ? r.rows[0].launch_seq : null;
  }

  /** O anfitrião saiu da espera: o convidado volta a aguardar. */
  static async cancel(idUser, { seq } = {}) {
    const r = await pool.query(`UPDATE public.tb_mm_arcade_party SET launch_open = FALSE WHERE id_host = $1 AND launch_seq = $2`, [idUser, Number(seq) || 0]);
    return { ok: r.rowCount > 0 };
  }

  // ── convidado ───────────────────────────────────────────────────────────────

  /**
   * Entra na dupla pelo código (ou troca de personagem, com o `pass` de antes).
   * `idUser` = conta de quem está logado (vitórias contam) ou null.
   */
  static async enter({ code: raw, body, pass } = {}, idUser = null) {
    const code = normalizeCode(raw);
    if (!code) return GONE();
    if (!ARCADE_BODIES.includes(body)) return fail("Personagem inválido", 400);
    const p = await one("p.code = $1", [code]);
    if (!p || !p.fresh) return GONE();
    if (idUser && idUser === p.id_host) return fail("Este código é o seu. Mande para quem você quer chamar.", 409, "arcade_self");
    // conta apagada com o token ainda válido: entra como convidado
    const user = idUser && (await pool.query(`SELECT 1 FROM public.tb_user WHERE id_user = $1`, [idUser])).rowCount ? idUser : null;
    const mine = guestOk(p, pass) || (user && p.guest_user === user);
    const token = crypto.randomBytes(24).toString("hex");
    const r = await pool.query(
      `UPDATE public.tb_mm_arcade_party SET
         guest_key = CASE WHEN $6 THEN guest_key ELSE $2::uuid END,
         guest_wins = CASE WHEN $6 AND guest_user IS NOT DISTINCT FROM $4::uuid THEN guest_wins ELSE 0 END,
         guest_secret = $3, guest_user = $4::uuid, guest_body = $5, guest_seen = now()
       WHERE code = $1 AND (($6 AND guest_secret = $7) OR (NOT $6 AND (guest_key IS NULL OR guest_seen < now() - make_interval(secs => ${GUEST_HOLD_S}))))`,
      [code, crypto.randomUUID(), sha(token), user, body, !!mine, p.guest_secret]
    );
    if (!r.rowCount) return fail("Já tem alguém jogando com este código.", 409, "arcade_full");
    log.info("party.enter", { registered: !!user, back: !!mine });
    return { pass: token, party: view(await one("p.code = $1", [code])) };
  }

  /** A linha da dupla, se o passe do convidado ainda vale. */
  static async guestRow({ code: raw, pass } = {}) {
    const code = normalizeCode(raw);
    const p = code ? await one("p.code = $1", [code]) : null;
    return p && guestOk(p, pass) ? p : null;
  }

  static async guestState(input) {
    const p = await MeuMundoArcadePartyService.guestRow(input);
    if (!p) return LOST();
    await pool.query(
      `UPDATE public.tb_mm_arcade_party SET guest_seen = now() WHERE code = $1 AND guest_secret = $2 AND guest_seen < now() - interval '3 seconds'`,
      [p.code, p.guest_secret]
    );
    return { party: view({ ...p, guest_online: true }) };
  }

  static async leave(input) {
    const p = await MeuMundoArcadePartyService.guestRow(input);
    if (p)
      await pool.query(
        `UPDATE public.tb_mm_arcade_party SET guest_key = NULL, guest_secret = NULL, guest_user = NULL, guest_body = NULL, guest_seen = NULL, guest_wins = 0
          WHERE code = $1 AND guest_secret = $2`,
        [p.code, p.guest_secret]
      );
    return { ok: true };
  }

  /** Quem é o convidado para a sala: a conta, ou o id sorteado da dupla. */
  static async seatIdentity(p) {
    return p.guest_user
      ? { userId: p.guest_user, name: await MeuMundoStorage.getPublicName(pool, p.guest_user) }
      : { userId: p.guest_key, name: GUEST_NAME };
  }

  // ── fim de partida (chamado pela sala) ──────────────────────────────────────

  /** `players` = quem largou, `winners` = quem venceu (ids da sala). Uma vez por sala. */
  static async settle({ code, roomId, game, players, winners }) {
    const c = await pool.connect();
    try {
      await c.query("BEGIN");
      const r = await c.query(
        `UPDATE public.tb_mm_arcade_party SET launch_open = FALSE, launch_room = NULL, rounds = rounds + 1,
           host_wins = host_wins + (CASE WHEN id_host = ANY($3::uuid[]) THEN 1 ELSE 0 END),
           guest_wins = guest_wins + (CASE WHEN guest_user = ANY($3::uuid[]) THEN 1 ELSE 0 END)
         WHERE code = $1 AND launch_room = $2`,
        [code, roomId, winners]
      );
      if (r.rowCount)
        // só quem tem cadastro (o id do convidado sem conta não existe em tb_user)
        await c.query(
          `INSERT INTO public.tb_mm_arcade_score (id_user, game, plays, wins)
           SELECT u.id_user, $2, 1, (CASE WHEN u.id_user = ANY($3::uuid[]) THEN 1 ELSE 0 END) FROM public.tb_user u WHERE u.id_user = ANY($1::uuid[])
           ON CONFLICT (id_user, game) DO UPDATE SET plays = tb_mm_arcade_score.plays + 1, wins = tb_mm_arcade_score.wins + EXCLUDED.wins, updated_at = now()`,
          [players, game, winners]
        );
      await c.query("COMMIT");
      return { counted: r.rowCount > 0 };
    } catch (err) {
      await c.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      c.release();
    }
  }
}

module.exports = MeuMundoArcadePartyService;
