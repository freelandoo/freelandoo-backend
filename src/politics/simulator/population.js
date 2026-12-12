// src/politics/simulator/population.js
// POPULAÇÃO E CONFIANÇA (fatia A8). Puro e determinístico.
//
// A população é AGREGADA (sem pessoa real, sem dado pessoal): seis atributos
// do governo, separados do estado da cidade e derivados dele.
//   popularidade imediata  — serviços (qualidade média dos 10 setores),
//                            alertas abertos, pressão de imposto; responde
//                            DEVAGAR (média móvel: `alphaPop` por mês);
//   confiança              — médio prazo (`alphaTrust`): compromissos
//                            cumpridos × quebrados e responsabilidade fiscal;
//   governabilidade        — confiança + taxa de aprovação na Câmara;
//   credibilidade empresarial — projetos de empresa ganhos;
//   eficiência             — qualidade da administração (prefeitura);
//   reputação histórica    — memória longa da popularidade.
// Eventos (reclamação, crise, elogio, oportunidade) mexem só na MEMÓRIA CURTA
// (`mem`), que cai pela metade a cada mês; cada evento tem teto e o dia tem
// teto. O mesmo evento nunca entra duas vezes: quem chama só aplica os
// eventos que acabou de inserir (chave única no banco).
// Nada aqui depende de login: ficar fora sem problema não pune ninguém
// (os números só andam com o estado da cidade).

const Sectors = require("./sectors");

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const round = (v, d = 1) => (v == null || !Number.isFinite(v) ? null : Math.round(v * 10 ** d) / 10 ** d);
const num = (v) => (v == null || !Number.isFinite(Number(v)) ? null : Number(v));

const EMPTY_RECORD = Object.freeze({ approved: 0, rejected: 0, kept: 0, won: 0 });

/** Qualidade média dos setores de gestão (0–1) e quantos tinham dado. */
function servicesQuality(snapshot, state, model) {
  const qs = Sectors.MANAGED.map((s) => Sectors.sectorQuality(s, snapshot, state, model)).filter((q) => q != null);
  return { q: qs.length ? qs.reduce((a, b) => a + b, 0) / qs.length : null, n: qs.length };
}

/** Alvos do mês (para onde os números caminham) e as parcelas, para o painel. */
function targets(snapshot, state, decisions, model, pop) {
  const P = model.POPULATION;
  const sv = servicesQuality(snapshot, state, model);
  const alerts = Object.keys(state.alertSince || {}).length;
  const alertsPen = Math.min(P.alertCap, alerts * P.perAlert);
  const tax = Number(decisions?.taxDelta) || 0;
  const taxPen = tax > 0 ? Math.min(P.taxCap, tax * P.taxUpPerPt) : tax * P.taxDownPerPt; // corte de imposto ajuda pouco
  const popularity = sv.q == null ? null : clamp(P.popBase + P.popPerQuality * sv.q - alertsPen - taxPen, P.min, P.max);
  const rec = { ...EMPTY_RECORD, ...(pop?.record || {}) };
  const commit = (rec.kept + 0.5 * rec.approved - rec.rejected) / (rec.kept + rec.approved + rec.rejected + P.commitPrior);
  const penal12 = (pop?.penalHist || []).reduce((a, b) => a + b, 0);
  const popRef = popularity ?? pop?.base?.popularity ?? 50;
  const trust = clamp(P.wTrustPop * popRef + (1 - P.wTrustPop) * (50 + P.trustPerCommit * commit) - P.trustPerPenalty * penal12, P.min, P.max);
  return {
    popularity, trust,
    parts: { services: sv.q, services_n: sv.n, alerts, alerts_pen: alertsPen, tax_delta: tax, tax_pen: round(taxPen, 2),
      commitment: round(commit, 3), penalties_12m: penal12 },
  };
}

/** Atributos derivados (o que a API mostra), a partir da base + memória. */
function derive(pop, snapshot, state, model) {
  const P = model.POPULATION;
  const rec = { ...EMPTY_RECORD, ...(pop.record || {}) };
  const popularity = pop.base.popularity == null ? null : clamp(pop.base.popularity + pop.mem.popularity, 0, 100);
  const trust = clamp(pop.base.trust + pop.mem.trust, 0, 100);
  const approval = (rec.approved + 1) / (rec.approved + rec.rejected + 2);
  const governability = clamp(P.wGovTrust * trust + (1 - P.wGovTrust) * 100 * approval, 0, 100);
  const business = clamp(50 + P.businessPerWin * rec.won + P.businessPerTrust * (trust - 50), 0, 100);
  const adm = Sectors.sectorQuality("administracao", snapshot, state, model);
  return {
    popularity: round(popularity), trust: round(trust), governability: round(governability),
    business_credibility: round(business), efficiency: adm == null ? null : round(adm * 100),
    reputation: round(pop.reputation),
  };
}

/** Estado inicial (mês 0): popularidade no alvo, confiança neutra (sem histórico). */
function init(snapshot, state, decisions, model) {
  const t = targets(snapshot, state, decisions, model, null);
  const pop = {
    base: { popularity: t.popularity == null ? null : round(t.popularity, 4), trust: 50 },
    mem: { popularity: 0, trust: 0 },
    reputation: t.popularity,
    record: { ...EMPTY_RECORD },
    penalHist: [],
    targets: { popularity: round(t.popularity, 2), trust: round(t.trust, 2) },
  };
  pop.now = derive(pop, snapshot, state, model);
  return pop;
}

/**
 * Um mês: base caminha `alpha` do caminho até o alvo (suavização), memória
 * curta cai pela metade, reputação é a média longa. `penaltiesThisMonth` =
 * penalidades fiscais novas do mês (pesam na confiança por 12 meses).
 */
function stepMonth(snapshot, state, decisions, model, penaltiesThisMonth = 0) {
  const P = model.POPULATION;
  const prev = state.pop || init(snapshot, state, decisions, model);
  const pop = JSON.parse(JSON.stringify(prev));
  pop.penalHist = [...(pop.penalHist || []), Math.max(0, penaltiesThisMonth)].slice(-12);
  const t = targets(snapshot, state, decisions, model, pop);
  if (t.popularity != null) {
    pop.base.popularity = pop.base.popularity == null ? t.popularity : pop.base.popularity + P.alphaPop * (t.popularity - pop.base.popularity);
    pop.base.popularity = round(pop.base.popularity, 4);
  }
  pop.base.trust = round(pop.base.trust + P.alphaTrust * (t.trust - pop.base.trust), 4);
  pop.mem = { popularity: round(pop.mem.popularity * P.memDecay, 4), trust: round(pop.mem.trust * P.memDecay, 4) };
  const shown = pop.base.popularity == null ? null : clamp(pop.base.popularity + pop.mem.popularity, 0, 100);
  if (shown != null) pop.reputation = round(pop.reputation == null ? shown : pop.reputation + P.alphaReputation * (shown - pop.reputation), 4);
  pop.targets = { popularity: round(t.popularity, 2), trust: round(t.trust, 2) };
  pop.parts = t.parts;
  pop.now = derive(pop, snapshot, state, model);
  return pop;
}

/**
 * Aplica os efeitos de eventos NOVOS (cada um uma vez só: quem chama passa só
 * os que acabou de inserir). Teto por evento e por dia. Devolve o novo `pop`
 * e o efeito de fato aplicado em cada evento (vai para o registro do evento).
 */
function applyEvents(pop0, events, snapshot, state, model) {
  const P = model.POPULATION;
  const pop = JSON.parse(JSON.stringify(pop0));
  let dayPop = 0;
  let dayTrust = 0;
  const applied = [];
  for (const e of events) {
    const want = e.impulse || {};
    const ip = clamp(Number(want.popularity) || 0, -P.impulseCap, P.impulseCap);
    const it = clamp(Number(want.trust) || 0, -P.impulseCap, P.impulseCap);
    const gp = clamp(dayPop + ip, -P.dayCap, P.dayCap) - dayPop;
    const gt = clamp(dayTrust + it, -P.dayCap, P.dayCap) - dayTrust;
    dayPop += gp;
    dayTrust += gt;
    pop.mem.popularity = round(pop.mem.popularity + gp, 4);
    pop.mem.trust = round(pop.mem.trust + gt, 4);
    for (const [k, v] of Object.entries(e.record || {})) pop.record[k] = (pop.record[k] || 0) + v;
    applied.push({ dedup_key: e.dedup_key, popularity: round(gp, 2), trust: round(gt, 2), record: e.record || null });
  }
  pop.now = derive(pop, snapshot, state, model);
  return { pop, applied };
}

const BUILDING_SECTOR = Object.fromEntries(Sectors.BUILDINGS.map((b) => [b.id, b.sector]));

/**
 * Eventos estruturados de um passo (puro). `alerts` = alertas abertos agora
 * (prédio, id, gravidade, título, causa, since_month); `openComplaints` =
 * reclamações/crises abertas no banco (`dedup_key`, `facts.alert`).
 * Chave de deduplicação = um episódio de alerta (prédio:id:desde) gera UMA
 * reclamação; quando o alerta some, ela é resolvida e vira UM elogio.
 */
function deriveEvents({ alerts = [], openComplaints = [], voted = [], completed = [], won = [], month }) {
  const P_ALERT = { critico: { kind: "crise", priority: 1, impulse: { popularity: -4, trust: -1 } },
    aviso: { kind: "reclamacao", priority: 2, impulse: { popularity: -2, trust: 0 } } };
  const add = [];
  const resolve = [];
  const openKeys = new Set();
  for (const a of alerts) {
    if (a.severity !== "critico" && a.severity !== "aviso") continue;
    const ep = `${a.building}:${a.id}:${a.since_month ?? 0}`;
    openKeys.add(ep);
    const cfg = P_ALERT[a.severity];
    add.push({
      dedup_key: `alerta:${ep}`, kind: cfg.kind, priority: cfg.priority, building: a.building, sector: BUILDING_SECTOR[a.building] || null,
      title: a.title, cause: a.cause || a.title, status: "aberto",
      facts: { alert: { building: a.building, id: a.id, severity: a.severity, since_month: a.since_month ?? 0, cause: a.cause || null }, month },
      resolve_when: { alert_closed: { building: a.building, id: a.id } },
      impulse: cfg.impulse, source: { kind: "alerta", ref: `${a.building}:${a.id}`, href: `/politics/simulator/me/sector/${BUILDING_SECTOR[a.building]}` },
    });
  }
  for (const c of openComplaints) {
    const al = c.facts?.alert;
    if (!al) continue;
    const ep = `${al.building}:${al.id}:${al.since_month ?? 0}`;
    if (openKeys.has(ep)) continue;
    resolve.push(c.dedup_key);
    add.push({
      dedup_key: `resolvido:${ep}`, kind: "elogio", priority: c.kind === "crise" ? 1 : 2, building: al.building, sector: c.sector,
      title: `${c.title}: resolvido`, cause: `O alerta "${c.title}" fechou: a condição melhorou.`, status: "informativo",
      facts: { alert: al, resolved_month: month, opened_month: al.since_month ?? 0, month },
      resolve_when: null, impulse: { popularity: c.kind === "crise" ? 3 : 2, trust: 1 },
      source: { kind: "alerta", ref: `${al.building}:${al.id}`, href: `/politics/simulator/me/sector/${c.sector}` },
    });
  }
  for (const v of voted) {
    const ok = v.result === "approved";
    add.push({
      dedup_key: `votacao:${v.id}:${v.result}`, kind: ok ? "oportunidade" : "reclamacao",
      priority: ok ? 2 : 3, building: "legislativo", sector: "legislativo", status: "informativo",
      title: ok ? `Câmara aprova ${v.code}` : v.result === "amended" ? `Câmara pede emenda em ${v.code}` : `Câmara rejeita ${v.code}`,
      cause: ok ? "Aprovada na votação da meia-noite." : v.result === "amended" ? "A Câmara devolveu com emenda." : "Rejeitada na votação da meia-noite.",
      facts: { proposal: { id: String(v.id), code: v.code, result: v.result, ...(v.reason !== undefined ? { reason: v.reason } : {}) }, month }, resolve_when: null,
      impulse: ok ? { popularity: 0.5, trust: 0.5 } : v.result === "amended" ? { popularity: 0, trust: 0 } : { popularity: -0.5, trust: -1 },
      record: ok ? { approved: 1 } : v.result === "rejected" ? { rejected: 1 } : null,
      source: { kind: "proposta", ref: String(v.id), href: "/politics/simulator/me/proposals" },
    });
  }
  for (const c of completed) {
    add.push({
      dedup_key: `entrega:${c.id}`, kind: "elogio", priority: 2, building: "prefeitura", sector: "administracao", status: "informativo",
      title: `Prefeitura conclui ${c.code}`, cause: "A implantação aprovada chegou ao fim do prazo.",
      facts: { proposal: { id: String(c.id), code: c.code }, month }, resolve_when: null,
      impulse: { popularity: 1.5, trust: 1.5 }, record: { kept: 1 },
      source: { kind: "proposta", ref: String(c.id), href: "/politics/simulator/me/proposals" },
    });
  }
  for (const w of won) {
    add.push({
      dedup_key: `mercado:${w.id}`, kind: "oportunidade", priority: 1, building: w.building, sector: BUILDING_SECTOR[w.building] || null,
      status: "informativo", title: `${w.company} escolhe a cidade para ${w.label}`,
      cause: "Projeto de empresa fictícia ganho no mercado; a implantação começa no mês seguinte.",
      facts: { project: { id: String(w.id), key: w.key, label: w.label, company: w.company }, month }, resolve_when: null,
      impulse: { popularity: 2, trust: 0.5 }, record: { won: 1 },
      source: { kind: "mercado", ref: String(w.id), href: "/politics/simulator/me/market" },
    });
  }
  return { add, resolve };
}

module.exports = { init, stepMonth, targets, derive, applyEvents, deriveEvents, servicesQuality, EMPTY_RECORD };
