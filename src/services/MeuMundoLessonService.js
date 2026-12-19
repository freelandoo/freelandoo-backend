// src/services/MeuMundoLessonService.js — MEU MUNDO 3D, G2 (18/12/2026): progresso das LIÇÕES do guia.
//
// A Lição travada (front, ui/guide/trail) ensina cada coisa uma vez: card → andar no caminho da seta →
// tocar no holofote → fazer (o servidor confere a ação em si, na rota dela) → "agora você sabe".
// Aqui só se guarda onde cada conta está (tb_mm_lesson, mig 785) para a lição não voltar em outro
// aparelho, e as famílias de drop que a conta já recebeu (tb_mm_loot_family) para o front saber qual
// lição de item ainda falta. 'done' nunca volta para 'seen'.

const pool = require("../databases");

const LESSON_ID = /^[a-z0-9][a-z0-9_:.-]{0,47}$/;
const STATES = Object.freeze(["seen", "done"]);
/** Teto de linhas por conta (as lições são dezenas; o teto só impede encher a tabela). */
const MAX_LESSONS = 200;

const ERRORS = {
  lesson: ["Lição inválida", 400],
  state: ["Estado inválido", 400],
  full: ["Lições demais", 409],
};
const fail = (code) => {
  const [error, statusCode] = ERRORS[code];
  return { error, statusCode, code };
};

async function view(db, idUser) {
  const [l, f] = await Promise.all([
    db.query(`SELECT lesson_id, state, done_at FROM tb_mm_lesson WHERE id_user = $1 ORDER BY created_at`, [idUser]),
    db.query(`SELECT family FROM tb_mm_loot_family WHERE id_user = $1 ORDER BY created_at`, [idUser]),
  ]);
  return {
    lessons: Object.fromEntries(l.rows.map((r) => [r.lesson_id, r.state])),
    families: f.rows.map((r) => r.family),
  };
}

class MeuMundoLessonService {
  /** GET /lessons — { lessons: { id: "seen"|"done" }, families: [família já recebida] }. */
  static async state(idUser, db = pool) {
    return view(db, idUser);
  }

  /** POST /lessons { lesson, state } — marca a lição (idempotente; 'done' fica 'done'). */
  static async mark(idUser, body = {}, db = pool) {
    const lesson = String(body.lesson || "");
    const state = String(body.state || "done");
    if (!LESSON_ID.test(lesson)) return fail("lesson");
    if (!STATES.includes(state)) return fail("state");
    const n = await db.query(
      `SELECT COUNT(*)::int AS n, BOOL_OR(lesson_id = $2) AS has FROM tb_mm_lesson WHERE id_user = $1`,
      [idUser, lesson],
    );
    if (!n.rows[0].has && n.rows[0].n >= MAX_LESSONS) return fail("full");
    await db.query(
      `INSERT INTO tb_mm_lesson (id_user, lesson_id, state, done_at)
       VALUES ($1, $2, $3, CASE WHEN $3 = 'done' THEN NOW() ELSE NULL END)
       ON CONFLICT (id_user, lesson_id) DO UPDATE
         SET state = CASE WHEN tb_mm_lesson.state = 'done' THEN 'done' ELSE EXCLUDED.state END,
             done_at = COALESCE(tb_mm_lesson.done_at, EXCLUDED.done_at)`,
      [idUser, lesson, state],
    );
    return view(db, idUser);
  }
}

module.exports = MeuMundoLessonService;
module.exports.LESSON_ID = LESSON_ID;
module.exports.MAX_LESSONS = MAX_LESSONS;
