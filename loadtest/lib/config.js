// Configuração comum da suíte de carga (k6). Auditoria global F7, 2026-12-15.
//
// Destino: LOCAL por padrão (http://127.0.0.1:3999). Qualquer outro host só com
// LOADTEST_ALLOW_REMOTE=sim + LOADTEST_TARGET, e o teste imprime um aviso.
// Nada aqui foi executado contra servidor online.

export const DEFAULT_TARGET = "http://127.0.0.1:3999";

const LOCAL_HOSTS = ["127.0.0.1", "localhost", "[::1]", "::1"];

function hostOf(url) {
  const m = /^https?:\/\/(\[[^\]]+\]|[^/:]+)/i.exec(url || "");
  return m ? m[1].toLowerCase() : "";
}

export function isLocal(url) {
  const h = hostOf(url);
  return LOCAL_HOSTS.includes(h) || h.endsWith(".localhost") || h.endsWith(".test");
}

// Lido na carga do script (fase init): erro aqui aborta o k6 antes de qualquer VU.
export function resolveTarget() {
  const target = (__ENV.LOADTEST_TARGET || DEFAULT_TARGET).replace(/\/+$/, "");
  if (!/^https?:\/\//i.test(target)) {
    throw new Error(`LOADTEST_TARGET inválido: ${target}`);
  }
  if (!isLocal(target)) {
    if (__ENV.LOADTEST_ALLOW_REMOTE !== "sim") {
      throw new Error(
        `Destino NÃO local (${hostOf(target)}). Recusado. ` +
          "Para teste online (só com autorização escrita do Alex): " +
          "LOADTEST_ALLOW_REMOTE=sim LOADTEST_TARGET=<url>. Ver loadtest/README.md § Teto financeiro.",
      );
    }
    console.warn(
      "\n⚠️  ATENÇÃO: TESTE CONTRA DESTINO ONLINE: " + target +
        "\n⚠️  Gera custo real (CPU/RAM/egress no Railway, funções na Vercel se passar por ela)." +
        "\n⚠️  Confirme: autorização do Alex, teto de gasto do Railway ajustado, teto LOADTEST_TETO_GB definido." +
        "\n⚠️  Para parar: Ctrl+C (o k6 encerra os VUs) — e conferir o painel do Railway.\n",
    );
  }
  return target;
}

export function wsUrl(httpTarget) {
  return httpTarget.replace(/^http/i, "ws");
}

// ---------------------------------------------------------------------------
// Estágios de VUs pedidos no prompt master §20.
export const ESTAGIOS = [100, 500, 1000, 5000, 10000, 25000, 50000];

function vusAlvo() {
  const n = Number(__ENV.LOADTEST_VUS || 100);
  if (!ESTAGIOS.includes(n)) {
    throw new Error(`LOADTEST_VUS=${n} fora dos estágios ${ESTAGIOS.join("/")}`);
  }
  // Teto local: uma máquina comum não gera nem recebe mais que isso com
  // honestidade (o gargalo vira o gerador, não o alvo). Acima: vários
  // geradores (ver README § Distribuído) e LOADTEST_ALLOW_BIG=sim.
  if (n > 5000 && __ENV.LOADTEST_ALLOW_BIG !== "sim") {
    throw new Error(
      `LOADTEST_VUS=${n} exige LOADTEST_ALLOW_BIG=sim (gerador distribuído; ver README).`,
    );
  }
  return n;
}

// Perfis (prompt master §20): constante, pico, resistência, recuperação.
// `dur` escala com LOADTEST_ESCALA_TEMPO (padrão 1) para ensaios curtos.
export function perfil() {
  const nome = __ENV.LOADTEST_PERFIL || "constante";
  const vus = vusAlvo();
  const k = Number(__ENV.LOADTEST_ESCALA_TEMPO || 1);
  const t = (min) => `${Math.max(1, Math.round(min * 60 * k))}s`;
  const rampa = Math.max(1, Math.ceil(vus / 1000)); // 1 min por mil VUs na subida

  switch (nome) {
    case "constante":
      // sobe, segura 10 min, desce
      return { nome, vus, stages: [
        { duration: t(rampa), target: vus },
        { duration: t(10), target: vus },
        { duration: t(1), target: 0 },
      ] };
    case "pico":
      // base de 10 %, salto para 100 % em 30 s, segura 3 min, volta à base
      return { nome, vus, stages: [
        { duration: t(2), target: Math.ceil(vus * 0.1) },
        { duration: t(0.5), target: vus },
        { duration: t(3), target: vus },
        { duration: t(0.5), target: Math.ceil(vus * 0.1) },
        { duration: t(2), target: Math.ceil(vus * 0.1) },
        { duration: t(0.5), target: 0 },
      ] };
    case "resistencia":
      // 60 % da carga por 2 h: vazamento de memória, pool, timers, crescimento de log
      return { nome, vus, stages: [
        { duration: t(rampa), target: Math.ceil(vus * 0.6) },
        { duration: t(120), target: Math.ceil(vus * 0.6) },
        { duration: t(2), target: 0 },
      ] };
    case "recuperacao":
      // sobrecarga de 150 % e queda brusca para 20 %: mede quanto tempo o
      // alvo leva para voltar ao p95 normal (olhar o gráfico pós-queda)
      return { nome, vus, stages: [
        { duration: t(rampa), target: Math.ceil(vus * 0.5) },
        { duration: t(1), target: Math.ceil(vus * 1.5) },
        { duration: t(3), target: Math.ceil(vus * 1.5) },
        { duration: t(0.25), target: Math.ceil(vus * 0.2) },
        { duration: t(10), target: Math.ceil(vus * 0.2) },
        { duration: t(0.5), target: 0 },
      ] };
    default:
      throw new Error(`LOADTEST_PERFIL desconhecido: ${nome} (constante|pico|resistencia|recuperacao)`);
  }
}

// ---------------------------------------------------------------------------
// Thresholds = critérios de aprovação E de parada (abortOnFail).
// Teto financeiro: bytes trafegados (egress do Railway é cobrado por GB).
export function thresholds(extra = {}) {
  const tetoGb = Number(__ENV.LOADTEST_TETO_GB || (isLocal(__ENV.LOADTEST_TARGET || DEFAULT_TARGET) ? 500 : 20));
  const tetoBytes = Math.floor(tetoGb * 1024 * 1024 * 1024);
  return Object.assign(
    {
      // aprovação (não abortam: queremos ver a curva inteira)
      "http_req_duration{tipo:leitura}": ["p(95)<800", "p(99)<2000"],
      "http_req_duration{tipo:escrita}": ["p(95)<1500"],
      "http_req_duration{tipo:login}": ["p(95)<1500"],
      checks: ["rate>0.98"],
      // parada: erro sustentado ou teto de bytes estourado
      http_req_failed: [{ threshold: "rate<0.05", abortOnFail: true, delayAbortEval: "1m" }],
      data_received: [{ threshold: `count<${tetoBytes}`, abortOnFail: true }],
      data_sent: [{ threshold: `count<${Math.floor(tetoBytes / 4)}`, abortOnFail: true }],
    },
    extra,
  );
}

// Acrescenta o critério de PARADA por latência ao de aprovação da leitura.
export function limparThresholds(t) {
  const out = Object.assign({}, t);
  // parada por latência: p95 de leitura > 5 s por 2 min = alvo saturado
  out["http_req_duration{tipo:leitura}"] = [
    ...(out["http_req_duration{tipo:leitura}"] || []),
    { threshold: "p(95)<5000", abortOnFail: true, delayAbortEval: "2m" },
  ];
  return out;
}

export function opcoesBase(extraThresholds) {
  const p = perfil();
  return {
    scenarios: {
      principal: { executor: "ramping-vus", startVUs: 0, stages: p.stages, gracefulRampDown: "30s" },
    },
    thresholds: limparThresholds(thresholds(extraThresholds)),
    discardResponseBodies: false,
    // não seguir para fora do alvo por redirecionamento
    maxRedirects: 2,
    userAgent: "freelandoo-loadtest/1.0 (k6; auditoria-global)",
    tags: { perfil: p.nome, vus: String(p.vus) },
    summaryTrendStats: ["avg", "med", "p(90)", "p(95)", "p(99)", "max"],
  };
}

// Pausa de "pessoa real" entre ações (segundos).
export function pensar(min = 1, max = 4) {
  return min + Math.random() * (max - min);
}
