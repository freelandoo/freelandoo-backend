// src/utils/politicsResidence.js
// Regra PURA da troca de município de residência (mig 474).
//
// Mudar de cidade é legítimo; trocar de cidade para pegar um município "fácil"
// no ranking do simulador não é. A trava é um intervalo mínimo entre trocas —
// o primeiro cadastro é livre, e declarar a MESMA cidade não conta como troca.
// O simulador (futuro) ainda congela a cidade na inscrição da temporada; esta
// regra é a primeira camada, não a única.

const CHANGE_COOLDOWN_DAYS = 180;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * @param {{ current: { cod_municipio:number, changed_at:string|Date }|null, next:number, now?:Date }} a
 * @returns {{ ok:true, kind:"first"|"same"|"change" } | { ok:false, next_change_at:string }}
 */
function canChangeResidence({ current, next, now = new Date() }) {
  if (!current) return { ok: true, kind: "first" };
  if (Number(current.cod_municipio) === Number(next)) return { ok: true, kind: "same" };
  const last = new Date(current.changed_at).getTime();
  const nextAllowed = last + CHANGE_COOLDOWN_DAYS * DAY_MS;
  if (now.getTime() >= nextAllowed) return { ok: true, kind: "change" };
  return { ok: false, next_change_at: new Date(nextAllowed).toISOString() };
}

/** Código IBGE de município: 7 dígitos, UF válida no prefixo (11–53). */
function parseIbge(raw) {
  const s = String(raw ?? "").trim();
  if (!/^\d{7}$/.test(s)) return null;
  const uf = Number(s.slice(0, 2));
  if (uf < 11 || uf > 53) return null;
  return Number(s);
}

module.exports = { CHANGE_COOLDOWN_DAYS, canChangeResidence, parseIbge };
