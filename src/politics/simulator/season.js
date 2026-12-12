// src/politics/simulator/season.js
// O RELÓGIO da temporada — puro (o "agora" entra por argumento, relógio injetável).
//
// Temporada = mês do calendário civil em America/Sao_Paulo: id "AAAA-MM",
// começa no dia 1 à meia-noite local e termina na meia-noite local do dia 1
// do mês seguinte. Os instantes guardados são UTC.
//
// Corte à MEIA-NOITE local: o mês simulado só anda quando vira o dia. Depois
// de k meias-noites num mês de D dias, a temporada deve estar no mês
// floor(48·k/D) — acumulador racional (inteiros, sem ponto flutuante): cada
// dia soma 48/D, o resto passa para o dia seguinte, e a última meia-noite
// (k = D, virada do mês) fecha EXATAMENTE nos 48 meses. Nenhum dia se perde.
// Quem entra no meio da temporada tem os meses já passados jogados com o
// orçamento do retrato (ninguém volta no tempo para decidir o passado).

const TZ = "America/Sao_Paulo";
const DAY_MS = 86_400_000;

const fmt = new Intl.DateTimeFormat("en-US", {
  timeZone: TZ, year: "numeric", month: "numeric", day: "numeric",
  hour: "numeric", minute: "numeric", second: "numeric", hourCycle: "h23",
});

/** Data e hora civis em São Paulo de um instante. */
function localParts(date) {
  const p = {};
  for (const { type, value } of fmt.formatToParts(date)) p[type] = Number(value);
  return { y: p.year, m: p.month - 1, d: p.day, h: p.hour, min: p.minute, s: p.second };
}

/** Diferença (ms) entre o relógio de São Paulo e o UTC no instante dado. */
function offsetMs(date) {
  const p = localParts(date);
  const asUtc = Date.UTC(p.y, p.m, p.d, p.h, p.min, p.s);
  return asUtc - Math.floor(date.getTime() / 1000) * 1000;
}

/** Instante UTC da meia-noite local do dia civil (y, m 0-based, d). */
function localMidnight(y, m, d) {
  const guess = Date.UTC(y, m, d);
  let t = guess - offsetMs(new Date(guess));
  t = guess - offsetMs(new Date(t)); // 2ª passada: acerta se o fuso mudou no meio
  return new Date(t);
}

/** Índice do dia civil local (dias desde 1970-01-01 no calendário de SP). */
function localDayIndex(date) {
  const p = localParts(date);
  return Date.UTC(p.y, p.m, p.d) / DAY_MS;
}

function daysInMonth(y, m) {
  return new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
}

function seasonOf(now = new Date()) {
  const { y, m } = localParts(now);
  return {
    id: `${y}-${String(m + 1).padStart(2, "0")}`,
    startsAt: localMidnight(y, m, 1),
    endsAt: localMidnight(y, m + 1, 1),
    days: daysInMonth(y, m),
  };
}

/** Quantas meias-noites locais já passaram desde o início da temporada (0..D). */
function daysElapsed(season, now = new Date()) {
  const start = localDayIndex(new Date(season.startsAt));
  const end = localDayIndex(new Date(season.endsAt));
  if (now.getTime() <= new Date(season.startsAt).getTime()) return 0;
  if (now.getTime() >= new Date(season.endsAt).getTime()) return end - start;
  return localDayIndex(now) - start;
}

/** Mês simulado depois de k dias num mês de D dias: floor(months·k/D), inteiro. */
function monthAtDay(k, D, months = 48) {
  if (k <= 0) return 0;
  if (k >= D) return months;
  return Math.floor((months * k) / D);
}

/** Quantos meses a meia-noite do dia k soma (o passo do acumulador). */
function dayDelta(k, D, months = 48) {
  return monthAtDay(k, D, months) - monthAtDay(k - 1, D, months);
}

/** Quantos meses simulados a temporada já deveria ter jogado em `now`. */
function targetMonth(season, now = new Date(), months = 48) {
  const start = localDayIndex(new Date(season.startsAt));
  const D = localDayIndex(new Date(season.endsAt)) - start;
  return monthAtDay(daysElapsed(season, now), D, months);
}

module.exports = { TZ, seasonOf, targetMonth, daysElapsed, monthAtDay, dayDelta, localMidnight, localParts, localDayIndex };
