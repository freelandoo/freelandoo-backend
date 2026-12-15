// Cenários HTTP. Cada função é UMA visita típica (várias requisições + pausas).
// Caminhos conferidos em src/routes/index.js (sem prefixo /api: o front reescreve
// /api/* → Railway). /events existe no origin/main (frente Eventos E1–E10).
import http from "k6/http";
import { check, sleep, group } from "k6";
import { get, json } from "./http.js";
import { USUARIOS, login } from "./auth.js";
import { pensar } from "./config.js";

const TERMOS = ["design", "fotografia", "aula", "bolo", "personal", "musica", "pintura", "video"];
const termo = () => TERMOS[Math.floor(Math.random() * TERMOS.length)];

// Carga de toda página do site (provedores globais do front: F3).
function provedoresGlobais() {
  get("/feature-flags", { nome: "/feature-flags" });
  get("/site-texts", { nome: "/site-texts", aceitar: [200, 404] });
}

// 1. Login — ritmo REAL de login (poucos por usuário). Com NODE_ENV=production
// o limitador `auth` (5/min por IP) devolve 429 a partir da 6ª tentativa do
// mesmo IP: isso é esperado e NÃO conta como falha (o gerador é um IP só).
export function cenarioLogin() {
  group("login", () => {
    if (!USUARIOS.length) return;
    const u = USUARIOS[Math.floor(Math.random() * USUARIOS.length)];
    const r = login(u.email);
    check(r, { "login 200 ou 429 do limitador": (x) => x.status === 200 || x.status === 429 });
  });
  sleep(pensar(5, 15));
}

// 2. Navegação/feed (visitante e logado).
export function cenarioFeed(token) {
  group("feed", () => {
    provedoresGlobais();
    get("/feed/portfolio?limit=20", { token, nome: "/feed/portfolio" });
    sleep(pensar(2, 6));
    get("/feed/portfolio?limit=20&offset=20", { token, nome: "/feed/portfolio (pág. 2)" });
    get("/countries", { nome: "/countries" });
    get("/categories", { nome: "/categories", aceitar: [200, 404] });
    if (token) {
      get("/me/nav-counts", { token, nome: "/me/nav-counts" });
      get("/users/me/features", { token, nome: "/users/me/features", aceitar: [200, 404] });
    }
  });
  sleep(pensar());
}

// 3. Comunidades.
export function cenarioComunidades(token) {
  group("comunidades", () => {
    provedoresGlobais();
    const r = get("/communities?limit=20", { token, nome: "/communities" });
    const lista = json(r);
    const itens = (lista && (lista.items || lista.data || lista.communities)) || (Array.isArray(lista) ? lista : []);
    if (itens.length) {
      const c = itens[Math.floor(Math.random() * itens.length)];
      const id = c.id_profile || c.id || c.id_community;
      if (id) get(`/communities/${id}`, { token, nome: "/communities/:id", aceitar: [200, 403, 404] });
    }
  });
  sleep(pensar());
}

// 4. Eventos / cinema.
export function cenarioEventos(token) {
  group("eventos", () => {
    provedoresGlobais();
    get("/events?limit=20", { token, nome: "/events", aceitar: [200, 404] });
    get("/events/categories", { nome: "/events/categories", aceitar: [200, 404] });
    get("/events/active-cities", { nome: "/events/active-cities", aceitar: [200, 404] });
    sleep(pensar(1, 3));
    get("/events/cinema", { token, nome: "/events/cinema", aceitar: [200, 404] });
  });
  sleep(pensar());
}

// 5. Pesquisa.
export function cenarioPesquisa(token) {
  group("pesquisa", () => {
    get(`/search?q=${termo()}&limit=20`, { token, nome: "/search" });
    sleep(pensar(1, 2));
    get(`/search/products?q=${termo()}`, { token, nome: "/search/products" });
  });
  sleep(pensar());
}

// 6. Notificações e conversas (lado HTTP do tempo real; o socket é o realtime.js).
export function cenarioNotificacoes(token) {
  if (!token) return cenarioFeed(null);
  group("notificacoes", () => {
    get("/me/notifications?limit=20", { token, nome: "/me/notifications" });
    get("/me/nav-counts", { token, nome: "/me/nav-counts" });
    get("/conversations", { token, nome: "/conversations", aceitar: [200, 404] });
  });
  sleep(pensar(3, 8));
}

// 7. Upload MOCKADO: nunca toca o R2 real. Manda o corpo para o mock local
// (loadtest/mocks/externos.js, porta 4010) — mede o gerador + rede, e serve de
// molde para quando o back for apontado para o mock (R2_ENDPOINT=http://127.0.0.1:4010).
const MOCK = (__ENV.LOADTEST_MOCK_URL || "http://127.0.0.1:4010").replace(/\/+$/, "");
const CORPO = "x".repeat(Number(__ENV.LOADTEST_UPLOAD_KB || 256) * 1024);
export function cenarioUploadMock() {
  group("upload-mock", () => {
    const r = http.put(`${MOCK}/r2/loadtest/${__VU}-${__ITER}.bin`, CORPO, {
      headers: { "Content-Type": "application/octet-stream" },
      tags: { tipo: "escrita", name: "upload (mock R2)" },
    });
    check(r, { "upload mock 200": (x) => x.status === 200 });
  });
  sleep(pensar(5, 15));
}

// 8. Serviços externos MOCKADOS (Mercado Pago, Resend, Melhor Envio): mede o mock
// com a latência simulada — útil para calibrar timeouts e circuit breaker.
export function cenarioExternosMock() {
  group("externos-mock", () => {
    const alvos = ["/mercadopago/v1/payments", "/resend/emails", "/melhorenvio/api/v2/me/shipment/calculate"];
    const p = alvos[Math.floor(Math.random() * alvos.length)];
    const r = http.post(`${MOCK}${p}`, JSON.stringify({ loadtest: true }), {
      headers: { "Content-Type": "application/json" },
      tags: { tipo: "escrita", name: `mock ${p.split("/")[1]}` },
    });
    check(r, { "externo mock 2xx": (x) => x.status >= 200 && x.status < 300 });
  });
  sleep(pensar(5, 15));
}

// Mistura padrão (pesos ≈ tráfego esperado). LOADTEST_CENARIOS=feed,pesquisa restringe.
export const MISTURA = [
  ["feed", 35, cenarioFeed],
  ["comunidades", 12, cenarioComunidades],
  ["eventos", 12, cenarioEventos],
  ["pesquisa", 15, cenarioPesquisa],
  ["notificacoes", 18, cenarioNotificacoes],
  ["login", 3, cenarioLogin],
  ["upload", 3, cenarioUploadMock],
  ["externos", 2, cenarioExternosMock],
];
