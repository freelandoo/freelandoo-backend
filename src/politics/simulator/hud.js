// src/politics/simulator/hud.js
// Campos do HUD da interface RPG (Contrato RPG v1, fatia A1). Puro: recebe o
// que o serviço já leu (nível da carreira, posição no ranking, jogador, cargo)
// e devolve só ACRÉSCIMOS ao `hud` de GET /me/city. Nada aqui muda regra de
// jogo, nota, XP ou ledger: é leitura para a barra de cima.

const { ROLES: ROLE_LABELS } = require("./career");

/** Barra 0–1 de um valor 0–100; null (sem dado = cinza) continua null. */
const bar = (v) => (v == null || !Number.isFinite(Number(v)) ? null : Math.round(Math.min(100, Math.max(0, Number(v))) * 10) / 1000);

/**
 * @param {object} p
 * @param {object} p.car     Career.levelOf(...) — {level, xp, level_start_xp, next_level_xp, progress}
 * @param {object|null} p.pos SimStorage.positions(...) ou null
 * @param {object|null} p.user {username, display_name, avatar_url} (avatar já filtrado)
 * @param {string} p.role    cargo da sessão
 * @param {object} p.office  officeView(officeOf(s))
 * @param {object} p.municipio {nome, uf}
 * @param {number|null} p.popularity 0–100
 * @param {number|null} p.trust 0–100
 */
function rpgHud({ car, pos, user, role, office, municipio, popularity, trust }) {
  const r = role || "prefeito";
  const ente = r !== "prefeito" && office && office.ente ? office.ente : null;
  return {
    role_label: ROLE_LABELS[r] || ROLE_LABELS.prefeito,
    place: ente
      ? { kind: ente.esfera || "estadual", nome: ente.nome || null, uf: ente.uf || null, label: ente.label || ente.nome || null }
      : { kind: "municipal", nome: municipio?.nome || null, uf: municipio?.uf || null, label: municipio?.nome ? `${municipio.nome}${municipio.uf ? ` – ${municipio.uf}` : ""}` : null },
    player: user
      ? { username: user.username || null, display_name: user.display_name || user.username || null, avatar_url: user.avatar_url || null }
      : null,
    xp_level_start: car.level_start_xp,
    xp_next_level: car.next_level_xp, // null no nível máximo
    xp_progress: car.progress, // 0–1 dentro do nível (1 no máximo)
    popularity_bar: bar(popularity),
    trust_bar: bar(trust),
    ranking: pos
      ? {
          scope: "nacional", position: pos.nacional, total: pos.total_nacional,
          uf: { position: pos.uf, total: pos.total_uf }, cidade: { position: pos.cidade, total: pos.total_cidade },
        }
      : null,
  };
}

module.exports = { rpgHud, bar, ROLE_LABELS };
