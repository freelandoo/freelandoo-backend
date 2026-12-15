/**
 * Desligamento gracioso.
 *
 * Sem isto, cada deploy/restart do Railway matava o processo no meio: upload
 * cortado, job parado entre dois UPDATEs, conexão do banco largada. No SIGTERM:
 *   1. `/ready` passa a responder 503 (quem olha prontidão para de mandar tráfego);
 *   2. o servidor HTTP para de aceitar conexões novas e termina as em curso;
 *   3. os jobs agendados param e os em curso terminam;
 *   4. sockets fecham, o pool do banco fecha, exit 0.
 * Passou de `SHUTDOWN_GRACE_MS` (padrão 20 s), sai à força com exit 1.
 *
 * Só funciona se o SIGTERM chegar ao Node: por isso o start é
 * `node scripts/start.js` (sem npm nem sh no meio, que engoliam o sinal).
 */
const { createLogger } = require("./logger");

const log = createLogger("shutdown");

let draining = false;

function isDraining() {
  return draining;
}

async function runSteps(list) {
  for (const step of list) {
    try {
      await step.run();
      log.info("shutdown.step_ok", { step: step.name });
    } catch (err) {
      log.warn("shutdown.step_error", { step: step.name, message: err && err.message });
    }
  }
}

/**
 * `steps` rodam enquanto o servidor termina as requisições em curso;
 * `afterClose` só depois da última resposta (ex.: fechar o pool do banco).
 */
function install({ server, steps = [], afterClose = [], graceMs, exit = (code) => process.exit(code), signals = true }) {
  const grace = graceMs || Number(process.env.SHUTDOWN_GRACE_MS) || 20_000;
  let started = false;

  async function shutdown(signal) {
    if (started) return;
    started = true;
    draining = true;
    log.info("shutdown.start", { signal, graceMs: grace });

    const force = setTimeout(() => {
      log.error("shutdown.forced", { graceMs: grace });
      exit(1);
    }, grace);
    if (force.unref) force.unref();

    const closed = new Promise((resolve) => server.close(() => resolve()));
    // Conexões keep-alive ociosas seguram o close; as ativas terminam a resposta.
    if (typeof server.closeIdleConnections === "function") server.closeIdleConnections();

    await runSteps(steps);
    await closed;
    await runSteps(afterClose);
    clearTimeout(force);
    log.info("shutdown.done", {});
    exit(0);
  }

  if (signals) {
    process.once("SIGTERM", () => shutdown("SIGTERM"));
    process.once("SIGINT", () => shutdown("SIGINT"));
  }
  return shutdown;
}

module.exports = { install, isDraining };
