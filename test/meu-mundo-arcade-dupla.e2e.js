// test/meu-mundo-arcade-dupla.e2e.js — MEU MUNDO 3D: ARCADE em dupla (mig 786)
//
// Roda: TEST_DATABASE_URL=postgres://...localhost.../mm node test/meu-mundo-arcade-dupla.e2e.js
// ⚠️ Só banco LOCAL e descartável (apaga e recria as tabelas).
//
// Prova, pelas rotas HTTP de verdade: o convidado SEM CONTA entra com o código, vê a partida
// que o anfitrião abriu, cai na MESMA sala, e a vitória dele não fica guardada; com cadastro
// fica; quem manda é o anfitrião; um convidado por vez; sem código não se entra em nada.

const url = process.env.TEST_DATABASE_URL;
if (!url || !/@(localhost|127\.0\.0\.1)[:/]/.test(url)) {
  console.error("TEST_DATABASE_URL precisa apontar para um Postgres LOCAL e descartável.");
  process.exit(2);
}
process.env.DATABASE_URL = url;
process.env.DATABASE_SSL = "false";
process.env.JWT_SECRET = process.env.JWT_SECRET || "segredo-do-teste-local";

const fs = require("fs");
const path = require("path");
const http = require("http");
const crypto = require("crypto");

let PASS = 0;
let FAIL = 0;
function check(label, cond, extra = "") {
  if (cond) PASS++;
  else FAIL++;
  console.log(`${cond ? "✓" : "✗"} ${label}${!cond && extra ? " — " + extra : ""}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 4000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (await fn()) return true;
    await sleep(25);
  }
  return false;
}

(async () => {
  const pool = require("../src/databases");
  await pool.query(`DROP TABLE IF EXISTS tb_mm_arcade_party, tb_mm_arcade_score, tb_user_role, tb_role, tb_user CASCADE`);
  await pool.query(`CREATE TABLE tb_user (id_user UUID PRIMARY KEY, username TEXT, email TEXT)`);
  await pool.query(`CREATE TABLE tb_role (id_role SERIAL PRIMARY KEY, desc_role TEXT, is_active BOOLEAN DEFAULT TRUE)`);
  await pool.query(`CREATE TABLE tb_user_role (id_user UUID, id_role INT, is_active BOOLEAN DEFAULT TRUE)`);
  await pool.query(`INSERT INTO tb_role (desc_role) VALUES ('Administrator')`);
  const mig = fs.readFileSync(path.join(__dirname, "../src/databases/migrations/786_meu_mundo_arcade_dupla.sql"), "utf8");
  await pool.query(mig);
  await pool.query(mig); // idempotente
  const mk = async (tag, admin) => {
    const id = crypto.randomUUID();
    await pool.query(`INSERT INTO tb_user VALUES ($1, $2, $3)`, [id, tag, `${id}@mm.test`]);
    if (admin) await pool.query(`INSERT INTO tb_user_role (id_user, id_role) VALUES ($1, 1)`, [id]);
    return { id, token: require("../src/utils/sessionToken").signSession({ id_user: id, email: "x@mm.test" }) };
  };
  const host = await mk("anfitriao", true);
  const amigo = await mk("amigo", false);

  const express = require("express");
  const jet = require("../src/realtime/meuMundoJetpack");
  const salas = {
    jetpack: jet._jetpackRooms,
    paint: require("../src/realtime/meuMundoPaint")._paintRooms,
    noturno: require("../src/realtime/meuMundoNoturno")._noturnoRooms,
    corrida: require("../src/realtime/meuMundoCorrida")._corridaRooms,
    gincana: require("../src/realtime/meuMundoGincana")._gincanaRooms,
  };
  const app = express();
  app.use(express.json());
  app.use("/meu-mundo/admin", require("../src/routes/meuMundoAdmin.routes"));
  app.use("/meu-mundo/arcade", require("../src/routes/meuMundoArcade.routes"));
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  await require("../src/realtime/meuMundo").init(server);
  const port = server.address().port;
  const { Client } = await import("@colyseus/sdk");
  const ws = new Client(`ws://127.0.0.1:${port}/mm-ws`);
  async function api(method, p, body, token) {
    const r = await fetch(`http://127.0.0.1:${port}/meu-mundo${p}`, {
      method,
      headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: method === "GET" ? undefined : JSON.stringify(body || {}),
    });
    return { status: r.status, ...(await r.json().catch(() => ({}))) };
  }
  const H = (m, p, b) => api(m, `/admin/arcade${p}`, b, host.token);
  const G = (p, b, token) => api("POST", `/arcade${p}`, b, token);
  async function sit(out) {
    const box = { room: null, start: null };
    box.room = await ws.consumeSeatReservation(out.multiplayer.reservation);
    box.room.onMessage("start", (m) => (box.start = m));
    box.room.onMessage("welcome", (m) => (box.left = m.left));
    box.room.onMessage("*", () => {});
    return box;
  }

  // ── portas ──
  check("matchmaker do Colyseus não é público", (await api("POST", "/../matchmake/joinOrCreate/jetpack", { centerRoomId: "arcade:ABCDEF", arcadeGuest: true })).status === 404);
  check("não admin não abre dupla", (await api("POST", "/admin/arcade/party", { body: "raposa" }, amigo.token)).status === 403);
  check("código que não existe = 404", (await G("/entrar", { code: "ZZZZZZ", body: "raposa" })).status === 404);
  const P = await H("POST", "/party", { body: "vampiro" });
  const code = P.party && P.party.code;
  check("anfitrião abre a dupla com código", /^[A-Z2-9]{6}$/.test(code || ""), JSON.stringify(P));
  check("abrir de novo mantém o código", (await H("POST", "/party", { body: "vampiro" })).party.code === code);
  check("o anfitrião não entra como convidado dele mesmo", (await G("/entrar", { code, body: "raposa" }, host.token)).code === "arcade_self");
  check("corpo fora da lista é recusado", (await G("/entrar", { code, body: "sergio" })).status === 400);

  // ── convidado sem conta ──
  const e = await G("/entrar", { code: code.toLowerCase(), body: "raposa" });
  check("convidado entra SEM CONTA", e.status === 200 && !!e.pass, JSON.stringify(e));
  const pass = e.pass;
  check("sem cadastro: sem placar", e.party.guest.registered === false && e.party.guest.wins === null);
  check("outra pessoa não toma o lugar", (await G("/entrar", { code, body: "raposa" })).code === "arcade_full");
  check("passe errado não lê a dupla", (await G("/estado", { code, pass: "x" })).code === "arcade_lost");
  check("sem partida aberta não entra em sala", (await G("/jogar", { code, pass, seq: 0 })).code === "arcade_late");
  const hs = await H("GET", "/party");
  check("o anfitrião vê o convidado conectado", hs.party.guest && hs.party.guest.online && hs.party.guest.body === "raposa");

  // ── os 5 minijogos: o convidado cai na sala do anfitrião ──
  const extras = { jetpack: { phase: "canion" }, paint: { mode: "2v2", map: "cidade" }, noturno: { ride: "bike", phase: "canion" }, corrida: {}, gincana: { phase: "floresta" } };
  for (const [game, extra] of Object.entries(extras)) {
    const hj = await H("POST", "/join", { game, code, body: "vampiro", ...extra });
    const A = await sit(hj);
    const st = await G("/estado", { code, pass });
    check(`${game}: o convidado vê a partida do anfitrião`, st.party.launch && st.party.launch.game === game && st.party.launch.seq === hj.launch, JSON.stringify(st));
    const gj = await G("/jogar", { code, pass, seq: hj.launch, game: "outro" });
    const B = gj.multiplayer ? await sit(gj).catch((err) => ({ err })) : {};
    check(`${game}: mesma sala`, B.room && B.room.roomId === A.room.roomId, JSON.stringify(gj).slice(0, 200) + (B.err ? B.err.message : ""));
    const room = salas[game]().find((r) => r.roomId === A.room.roomId);
    const gente = () => [...room.seats.values()].filter((s) => s.userId).length;
    check(`${game}: as duas pessoas na sala, sem prêmio do RPG`, (await until(() => gente() === 2)) && !room.meter, `${gente()} pessoas`);
    check(`${game}: o relógio do anfitrião acompanha a largada`, await until(() => A.left > 0 && A.left <= 6000), String(A.left));
    if (game === "jetpack") {
      check("larga com os dois", await until(() => A.start && B.start, 9000));
      const other = await G("/jogar", { code, pass, seq: hj.launch });
      check("partida em andamento: não entra de novo", other.code === "arcade_late", JSON.stringify(other));
      // o convidado (slot 1) foi mais longe
      for (const s of room.seats.values()) s.run.z = s.userId === host.id ? 100 : 500;
      for (const b of room.bots) b.run.z = 900;
      room.finish();
      await until(async () => (await G("/estado", { code, pass })).party.rounds === 1);
      const after = await H("GET", "/party");
      check("convidado venceu: partida conta, vitória dele não", after.party.rounds === 1 && after.party.host.wins === 0 && after.party.guest.wins === null && !after.party.launch);
      check("nada gravado para quem não tem conta", (await pool.query(`SELECT * FROM tb_mm_arcade_score`)).rows.length === 1);
    } else {
      const c = await H("POST", "/party/cancel", { seq: hj.launch });
      check(`${game}: anfitrião cancela e o convidado volta a esperar`, c.ok && (await G("/estado", { code, pass })).party.launch === null);
    }
    await Promise.race([Promise.all([A.room.leave(), B.room && B.room.leave()].filter(Boolean)), sleep(400)]);
  }

  // ── com cadastro conta ──
  const r = await G("/entrar", { code, body: "vampiro", pass }, amigo.token);
  check("mesmo convidado, agora com conta", r.status === 200 && r.party.guest.registered && r.party.guest.name === "amigo" && r.party.guest.wins === 0, JSON.stringify(r));
  check("o passe antigo parou de valer", (await G("/estado", { code, pass })).code === "arcade_lost");
  const Party = require("../src/services/MeuMundoArcadePartyService");
  const play = async (winner) => {
    const seq = await Party.launch(host.id, { code, game: "corrida", body: "vampiro", extra: {}, roomId: `sala-${winner}` });
    const s = { code, roomId: `sala-${winner}`, game: "corrida", players: [host.id, amigo.id], winners: [winner === "h" ? host.id : amigo.id] };
    await Party.settle(s);
    return { seq, again: await Party.settle(s) };
  };
  const g1 = await play("g");
  check("a mesma sala não conta duas vezes", g1.again.counted === false);
  await play("h");
  const fim = (await G("/estado", { code, pass: r.pass })).party;
  check("com cadastro a vitória conta (1 a 1)", fim.host.wins === 1 && fim.guest.wins === 1 && fim.host.total === 1 && fim.guest.total === 1, JSON.stringify(fim));
  await G("/sair", { code, pass: r.pass });
  check("o convidado saiu: lugar livre", (await H("GET", "/party")).party.guest === null);
  const novo = await H("POST", "/party", { body: "vampiro", fresh: true });
  check("sala nova: outro código, placar zerado, total guardado", novo.party.code !== code && novo.party.host.wins === 0 && novo.party.host.total === 1);
  check("o código velho morreu", (await G("/entrar", { code, body: "raposa" })).status === 404);

  console.log(`\n${PASS} ok, ${FAIL} falha(s)`);
  process.exit(FAIL ? 1 : 0);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
