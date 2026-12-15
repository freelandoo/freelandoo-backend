// Smoke: 1 VU por 10 s contra o back LOCAL. Único teste que pode rodar a
// qualquer momento (não é carga). Confirma que a suíte enxerga o alvo.
//   k6 run loadtest/smoke.js
import { sleep } from "k6";
import { get } from "./lib/http.js";

export const options = {
  vus: 1,
  duration: "10s",
  thresholds: { http_req_failed: ["rate<0.01"], checks: ["rate>0.99"] },
};

export default function () {
  get("/health", { nome: "/health" });
  get("/ready", { nome: "/ready" });
  get("/feature-flags", { nome: "/feature-flags" });
  get("/countries", { nome: "/countries" });
  sleep(1);
}
