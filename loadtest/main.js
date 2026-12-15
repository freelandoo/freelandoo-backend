// Suíte de carga HTTP — ponto de entrada. NÃO EXECUTAR contra produção.
//
//   k6 run loadtest/main.js                                  (100 VUs, constante, localhost:3999)
//   k6 run -e LOADTEST_VUS=1000 -e LOADTEST_PERFIL=pico loadtest/main.js
//   k6 run -e LOADTEST_CENARIOS=feed,pesquisa loadtest/main.js
//
// Variáveis: ver loadtest/README.md.
import { MISTURA } from "./lib/cenarios.js";
import { opcoesBase } from "./lib/config.js";
import { prepararTokens, tokenDoVu } from "./lib/auth.js";

export const options = opcoesBase();

const filtro = (__ENV.LOADTEST_CENARIOS || "").split(",").map((s) => s.trim()).filter(Boolean);
const ATIVOS = MISTURA.filter(([nome]) => !filtro.length || filtro.includes(nome));
if (!ATIVOS.length) throw new Error(`LOADTEST_CENARIOS sem cenário válido: ${filtro.join(",")}`);
const TOTAL = ATIVOS.reduce((s, [, peso]) => s + peso, 0);

export function setup() {
  return prepararTokens();
}

export default function (data) {
  // 30 % dos VUs navegam deslogados (visitante), como no tráfego real
  const token = __VU % 10 < 3 ? null : tokenDoVu(data);
  let x = Math.random() * TOTAL;
  for (const [, peso, fn] of ATIVOS) {
    x -= peso;
    if (x <= 0) return fn(token);
  }
  return ATIVOS[0][2](token);
}
