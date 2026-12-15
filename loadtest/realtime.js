// Carga do tempo real (socket.io em /realtime) — conexões longas, sem lib extra:
// fala o protocolo Engine.IO v4 / Socket.IO v5 direto sobre o WebSocket do k6.
//   "0{...}"  open (servidor)      → responder "40{"token":"…"}" (CONNECT com auth)
//   "2"       ping (servidor)      → responder "3"
//   "40{…}"   connect ok · "44{…}" connect_error · "42[…]" evento
// O front conecta só por `websocket` (lib/realtime.ts), igual a este script.
// Colyseus (/mm-ws/, Meu Mundo) fica FORA: 1 réplica por desenho (autoscaling.md § 3).
//
//   k6 run -e LOADTEST_VUS=1000 loadtest/realtime.js
import ws from "k6/ws";
import { check } from "k6";
import { Counter, Trend, Rate } from "k6/metrics";
import { BASE } from "./lib/http.js";
import { wsUrl, perfil, isLocal, DEFAULT_TARGET } from "./lib/config.js";
import { prepararTokens, tokenDoVu } from "./lib/auth.js";

const conectado = new Rate("rt_conectado");
const tempoConexao = new Trend("rt_tempo_conexao", true);
const eventos = new Counter("rt_eventos");
const recusas = new Counter("rt_recusas");

const p = perfil();
const tetoGb = Number(__ENV.LOADTEST_TETO_GB || (isLocal(__ENV.LOADTEST_TARGET || DEFAULT_TARGET) ? 500 : 20));

export const options = {
  scenarios: {
    sockets: { executor: "ramping-vus", startVUs: 0, stages: p.stages, gracefulRampDown: "30s" },
  },
  thresholds: {
    rt_conectado: [{ threshold: "rate>0.95", abortOnFail: true, delayAbortEval: "1m" }],
    rt_tempo_conexao: ["p(95)<1500"],
    data_received: [{ threshold: `count<${Math.floor(tetoGb * 1024 ** 3)}`, abortOnFail: true }],
  },
  tags: { perfil: p.nome, vus: String(p.vus) },
};

export function setup() {
  return prepararTokens();
}

export default function (data) {
  const token = tokenDoVu(data);
  if (!token) {
    recusas.add(1);
    return;
  }
  const url = `${wsUrl(BASE)}/realtime/?EIO=4&transport=websocket`;
  const inicio = Date.now();
  const segurar = Number(__ENV.LOADTEST_WS_SEGUNDOS || 120) * 1000;
  let ok = false;

  const r = ws.connect(url, { tags: { name: "/realtime" } }, (socket) => {
    socket.on("message", (msg) => {
      if (msg[0] === "0") {
        socket.send(`40${JSON.stringify({ token })}`);
      } else if (msg === "2") {
        socket.send("3");
      } else if (msg.startsWith("40")) {
        ok = true;
        tempoConexao.add(Date.now() - inicio);
      } else if (msg.startsWith("44")) {
        recusas.add(1);
        socket.close();
      } else if (msg.startsWith("42")) {
        eventos.add(1);
      }
    });
    socket.setTimeout(() => socket.close(), segurar);
  });

  conectado.add(ok);
  check(r, { "upgrade 101": (x) => x && x.status === 101 });
}
