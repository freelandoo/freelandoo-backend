// src/politics/simulator/season.js
// O RELÓGIO da temporada — puro (o "agora" entra por argumento).
//
// Temporada = mês do calendário no horário de Brasília (UTC−3 fixo, sem
// horário de verão desde 2019): id "AAAA-MM", começa no dia 1 às 00:00 BRT e
// termina no dia 1 do mês seguinte. Os 48 meses simulados se espalham pela
// duração real dela; o mês-alvo é a fração do tempo que já passou.
// Quem entra no meio da temporada tem os meses já passados jogados com o
// orçamento do retrato (ninguém volta no tempo para decidir o passado).

const BRT_OFFSET_H = 3;

function seasonOf(now = new Date()) {
  const brt = new Date(now.getTime() - BRT_OFFSET_H * 3600 * 1000);
  const y = brt.getUTCFullYear();
  const m = brt.getUTCMonth();
  const startsAt = new Date(Date.UTC(y, m, 1, BRT_OFFSET_H));
  const endsAt = new Date(Date.UTC(y, m + 1, 1, BRT_OFFSET_H));
  return { id: `${y}-${String(m + 1).padStart(2, "0")}`, startsAt, endsAt };
}

/** Quantos meses simulados a temporada já deveria ter jogado em `now`. */
function targetMonth(season, now = new Date(), months = 48) {
  const total = season.endsAt.getTime() - season.startsAt.getTime();
  const done = now.getTime() - season.startsAt.getTime();
  if (done <= 0) return 0;
  if (done >= total) return months;
  return Math.floor((months * done) / total);
}

module.exports = { seasonOf, targetMonth };
