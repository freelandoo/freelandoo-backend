/**
 * Jobs agendados que rodam em UMA instância só.
 *
 * Os jobs do `index.js` (liberar saldo, expirar reserva, comprar etiqueta,
 * conciliar pagamento, avisos…) eram `setInterval` soltos: com duas réplicas
 * do backend cada um rodaria duas vezes — etiqueta comprada em dobro, aviso em
 * dobro, conciliação concorrente. Aqui a instância que segura um advisory lock
 * de sessão no Postgres é a "líder" e só ela executa; as outras tentam pegar o
 * lock de tempos em tempos. Se a líder cai, a conexão fecha, o Postgres solta o
 * lock e outra assume na tentativa seguinte. Com uma réplica só (hoje), ela vira
 * líder no boot e nada muda.
 *
 * `SCHEDULER_LEADER=off` desliga a eleição (toda instância roda tudo, como era).
 */
const { createLogger } = require("./logger");

const log = createLogger("scheduler");

// Chave de dois inteiros: espaço separado do lock de migrations (chave única).
const LOCK_NS = 919;
const LOCK_KEY = 1;
const RETRY_MS = 30_000;

// `lockKey`: uma chave por papel do processo (S1 dos servidores do jogo) — ver utils/processRole.js.
function createScheduler({
  pool,
  enabled = process.env.SCHEDULER_LEADER !== "off",
  retryMs = RETRY_MS,
  lockKey = LOCK_KEY,
} = {}) {
  let leader = !enabled;
  let client = null;
  let stopping = false;
  let retryTimer = null;
  const timers = new Set();
  const running = new Set();

  async function tryAcquire() {
    if (stopping || leader) return leader;
    let c;
    try {
      c = await pool.connect();
      const r = await c.query("SELECT pg_try_advisory_lock($1, $2) AS ok", [LOCK_NS, lockKey]);
      if (r.rows[0] && r.rows[0].ok) {
        client = c;
        leader = true;
        // Conexão caiu → perdeu o lock junto; volta a disputar.
        c.on("error", (err) => {
          log.warn("leader.connection_lost", { message: err && err.message });
          leader = false;
          if (client === c) client = null;
          try { c.release(err); } catch { /* já liberado */ }
        });
        log.info("leader.acquired", { lock_key: lockKey });
        return true;
      }
      c.release();
    } catch (err) {
      if (c) {
        try { c.release(err); } catch { /* já liberado */ }
      }
      log.warn("leader.acquire_error", { message: err && err.message });
    }
    return false;
  }

  function startElection() {
    if (!enabled) {
      log.info("leader.disabled", {});
      return;
    }
    tryAcquire();
    retryTimer = setInterval(() => { if (!leader) tryAcquire(); }, retryMs);
    if (retryTimer.unref) retryTimer.unref();
  }

  async function runOnce(name, fn) {
    if (stopping || !leader || running.has(name)) return false;
    running.add(name);
    try {
      await fn();
    } catch (err) {
      log.error("job.error", { job: name, message: err && err.message });
    } finally {
      running.delete(name);
    }
    return true;
  }

  /**
   * Agenda `fn` para rodar `firstMs` depois do boot e a cada `everyMs`, só na
   * líder, sem sobrepor duas execuções do mesmo job.
   */
  function every(name, fn, { firstMs, everyMs }) {
    const tick = () => runOnce(name, fn);
    const t1 = setTimeout(tick, firstMs);
    const t2 = setInterval(tick, everyMs);
    timers.add(t1);
    timers.add(t2);
  }

  /**
   * setTimeout gerenciado (para jobs que se reagendam sozinhos). `then` roda
   * depois, líder ou não, para a corrente de reagendamento não morrer numa
   * instância que só vira líder mais tarde.
   */
  function later(name, fn, ms, then) {
    const t = setTimeout(async () => {
      timers.delete(t);
      await runOnce(name, fn);
      if (then && !stopping) then();
    }, ms);
    timers.add(t);
    return t;
  }

  /** Para de agendar, espera os jobs em curso (até `waitMs`) e solta o lock. */
  async function stop({ waitMs = 15_000 } = {}) {
    stopping = true;
    for (const t of timers) { clearTimeout(t); clearInterval(t); }
    timers.clear();
    if (retryTimer) clearInterval(retryTimer);
    const deadline = Date.now() + waitMs;
    while (running.size && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 100));
    }
    if (running.size) log.warn("stop.jobs_still_running", { jobs: [...running] });
    if (client) {
      try {
        await client.query("SELECT pg_advisory_unlock($1, $2)", [LOCK_NS, lockKey]);
      } catch { /* conexão já caiu: o lock caiu junto */ }
      try { client.release(); } catch { /* já liberado */ }
      client = null;
    }
    leader = false;
  }

  return {
    startElection,
    every,
    later,
    runOnce,
    stop,
    isLeader: () => leader,
    isStopping: () => stopping,
    _tryAcquire: tryAcquire,
  };
}

// Agendador do processo (o index.js registra o dele). Os sweepers dos serviços
// perguntam `leaderOnly()` no começo de cada passada. Sem agendador registrado
// (scripts, testes, ferramentas) a resposta é "sim": nada muda fora do servidor.
let processScheduler = null;

function setProcessScheduler(s) {
  processScheduler = s;
}

function leaderOnly() {
  if (!processScheduler) return true;
  return processScheduler.isLeader() && !processScheduler.isStopping();
}

module.exports = { createScheduler, setProcessScheduler, leaderOnly, LOCK_NS, LOCK_KEY };
