// src/services/MeuMundoResetService.js
//
// 09/12 (Alex: "botão de zerar o progresso nas contas dos admins"): o admin apaga o PRÓPRIO progresso
// do Meu Mundo para testar o jogo do zero. Só a conta do token, numa transação só.
//
// O que zera: toda linha das tabelas `tb_mm_*` que tem `id_user` = a conta (personagens e tudo que
// pendura neles em cascata, mochila, missões, nível do treinador, néctar, Arquivo, Domínios, classe,
// residência, recibos, placares, correio, convocações/gacha...) e as visitas como anfitrião ou
// convidado. A lista é lida do banco na hora, então tabela nova do jogo entra sozinha.
// A casa em que morava volta ao nível 1 e sem pintura antes de ficar livre.
//
// O que fica: Esmeralda e Pólens (carteiras da plataforma, fora do jogo, com livro-caixa), convites
// trocados com outras pessoas (tb_mm_invite: a outra ponta é de outra conta) e as configurações de
// admin (eventos, estátua, vídeos, bairros, lotes, casas).

const pool = require("../databases");
const MeuMundoStorage = require("../storages/MeuMundoStorage");

const CONFIRM = "ZERAR";
const SAFE = /^tb_mm_[a-z0-9_]+$/;
// Tabelas com id_user que NÃO são progresso da conta. Runas v2 F8: a config central de design guarda
// em id_user QUEM mudou cada versão (auditoria do admin), não progresso — zerar não apaga o histórico.
const KEEP = new Set(["tb_mm_design_config"]);

function fail(error, code, statusCode = 400) {
  return { error, code, statusCode };
}

async function resetMine(idUser, body = {}) {
  if (String(body.confirm || "") !== CONFIRM) return fail("Confirmação ausente", "confirm");
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    if (!(await MeuMundoStorage.isAdmin(c, idUser))) {
      await c.query("ROLLBACK");
      return fail("Só administradores", "admin", 403);
    }
    // a mesma trava da alocação de casas (S13: a da pessoa): ela não muda de casa no meio do zerar;
    // a casa só fica livre para os outros quando a residência apagada aqui for gravada
    await MeuMundoStorage.lockUser(c, idUser);

    // casa em que mora: volta ao nível inicial e sem pintura (fica livre quando a residência sai)
    const houses = await c.query(
      `UPDATE tb_mm_house h
          SET level = DEFAULT, car_paint = NULL, level_rev = h.level_rev + 1
         FROM tb_mm_residence r
        WHERE r.id_house = h.id_house AND r.id_user = $1 AND r.status = 'active'
        RETURNING h.id_house`,
      [idUser]
    );

    const t = await c.query(
      `SELECT c.table_name
         FROM information_schema.columns c
         JOIN information_schema.tables t ON t.table_schema = c.table_schema AND t.table_name = c.table_name
        WHERE c.table_schema = 'public' AND c.column_name = 'id_user'
          AND c.table_name LIKE 'tb\\_mm\\_%' AND t.table_type = 'BASE TABLE'
        ORDER BY c.table_name`
    );
    let tables = t.rows.map((r) => r.table_name).filter((n) => SAFE.test(n) && !KEEP.has(n));
    const deleted = {};

    const visits = await c.query(`DELETE FROM tb_mm_visit WHERE id_host = $1 OR id_guest = $1`, [idUser]);
    if (visits.rowCount) deleted.tb_mm_visit = visits.rowCount;

    // várias passadas: se uma chave estrangeira sem cascata segurar uma tabela, ela tenta de novo
    // depois que as outras saíram. Cada DELETE num SAVEPOINT para o erro não derrubar a transação.
    for (let pass = 0; pass < 4 && tables.length; pass++) {
      const left = [];
      for (const name of tables) {
        await c.query("SAVEPOINT mm_reset");
        try {
          const r = await c.query(`DELETE FROM "${name}" WHERE id_user = $1`, [idUser]);
          await c.query("RELEASE SAVEPOINT mm_reset");
          if (r.rowCount) deleted[name] = (deleted[name] || 0) + r.rowCount;
        } catch (err) {
          await c.query("ROLLBACK TO SAVEPOINT mm_reset");
          if (err.code !== "23503") throw err; // só chave estrangeira volta para a fila
          left.push(name);
        }
      }
      tables = left;
    }
    if (tables.length) throw new Error(`mm reset: tabelas presas por chave estrangeira: ${tables.join(", ")}`);

    await c.query("COMMIT");
    const rows = Object.values(deleted).reduce((a, b) => a + b, 0);
    return { ok: true, rows, tables: deleted, housesFreed: houses.rowCount };
  } catch (err) {
    await c.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    c.release();
  }
}

module.exports = { resetMine, CONFIRM };
