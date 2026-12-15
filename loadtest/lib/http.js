// Helpers HTTP da suíte: tags por tipo (leitura/escrita/login), checagem e token.
import http from "k6/http";
import { check } from "k6";
import { resolveTarget } from "./config.js";

export const BASE = resolveTarget();

function params(token, tipo, nome, extra = {}) {
  const headers = Object.assign({ Accept: "application/json" }, extra.headers || {});
  if (token) headers.Authorization = `Bearer ${token}`;
  // `name` agrupa URLs com id variável numa linha só do relatório
  return { headers, tags: { tipo, name: nome }, timeout: extra.timeout || "30s" };
}

export function get(path, { token, nome, tipo = "leitura", aceitar = [200] } = {}) {
  const r = http.get(`${BASE}${path}`, params(token, tipo, nome || path));
  check(r, { [`${nome || path} → ${aceitar.join("/")}`]: (x) => aceitar.includes(x.status) });
  return r;
}

export function postJson(path, body, { token, nome, tipo = "escrita", aceitar = [200, 201] } = {}) {
  const p = params(token, tipo, nome || path, { headers: { "Content-Type": "application/json" } });
  const r = http.post(`${BASE}${path}`, JSON.stringify(body), p);
  check(r, { [`${nome || path} → ${aceitar.join("/")}`]: (x) => aceitar.includes(x.status) });
  return r;
}

export function json(r) {
  try {
    return r.json();
  } catch (_) {
    return null;
  }
}
