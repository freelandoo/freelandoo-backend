// Contas de carga. As contas vêm de loadtest/data/usuarios.json, gerado por
// `node loadtest/seed/preparar-usuarios.js` (só contra banco LOCAL; põe uma
// senha de teste nos usuários sintéticos @f5.sintetico da F5).
// O login de verdade acontece no setup() (uma vez por conta, em ritmo baixo):
// o limitador `auth` do back é 5/min por IP em produção, então logar em cada
// VU contra um ambiente com NODE_ENV=production só mediria o 429.
import { SharedArray } from "k6/data";
import http from "k6/http";
import { sleep } from "k6";
import { BASE } from "./http.js";

export const USUARIOS = new SharedArray("usuarios", () => {
  try {
    return JSON.parse(open("../data/usuarios.json"));
  } catch (_) {
    return []; // sem arquivo: cenários logados ficam de fora (ver README)
  }
});

export const SENHA = __ENV.LOADTEST_SENHA || "carga-local-123";

export function login(email, tags = { tipo: "login", name: "/auth/signin" }) {
  return http.post(
    `${BASE}/auth/signin`,
    JSON.stringify({ email, senha: SENHA }),
    { headers: { "Content-Type": "application/json" }, tags, timeout: "30s" },
  );
}

// setup(): loga até LOADTEST_CONTAS contas (padrão 200) e devolve os tokens.
// Os VUs reaproveitam os tokens em rodízio (VU n usa token n % total).
export function prepararTokens() {
  const max = Math.min(USUARIOS.length, Number(__ENV.LOADTEST_CONTAS || 200));
  const tokens = [];
  let esperas = 0;
  for (let i = 0; i < max; i++) {
    const r = login(USUARIOS[i].email, { tipo: "setup", name: "/auth/signin (setup)" });
    if (r.status === 200) {
      try {
        const t = r.json("token") || r.json("data.token");
        if (t) tokens.push(t);
      } catch (_) { /* ignora */ }
    } else if (r.status === 429 && esperas < 30) {
      esperas++;
      sleep(12); // limitador de login: espera a janela andar (máx. 6 min no total)
      i--;
      continue;
    }
  }
  if (!tokens.length) console.warn("Nenhum token: cenários logados vão só medir rotas públicas.");
  return { tokens };
}

export function tokenDoVu(data) {
  const ts = (data && data.tokens) || [];
  return ts.length ? ts[(__VU - 1) % ts.length] : null;
}
