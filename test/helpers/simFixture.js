// Cidade sintética do Simulador de Governo (testes unitários e e2e).

const ind = (key, value, color, direction, green, yellow, unit = "pct") => ({
  key, value, color, direction, unit, rule: green == null ? null : { green, yellow, version: 1 },
});
const none = (key, value, unit = "brl") => ({ key, value, color: null, direction: "none", unit, rule: null });

/** Hospital opcional (fatia A3): leitos/mil, ICSAP e as contagens do CNES/SIH.
 * Fora da cidade padrão para não mexer no selo dos testes do 2027.1. */
function hospital(h) {
  if (!h) return [];
  const o = { dispo: 2, icsap: 25, leitos: 200, internacoes: 6000, ...(h === true ? {} : h) };
  const y = (x) => ({ ...x, year: 2024, source: { key: "datasus_cnes", name: "DATASUS — CNES" } });
  return [
    y(ind("sau.disponibilidade", o.dispo, o.dispo >= 2.5 ? "green" : o.dispo >= 1.5 ? "yellow" : "red", "higher", 2.5, 1.5, "index")),
    y(ind("sau.internacoes_evitaveis", o.icsap, "yellow", "lower", 20, 30)),
    y(none("sau.leitos_n", o.leitos, "count")),
    y(none("sau.internacoes_sus_n", o.internacoes, "count")),
  ];
}

/** Cidade sintética de 100 mil habitantes, R$ 500 mi de receita. */
function fakeStatus(over = {}) {
  return {
    municipio: { cod_municipio: 9999999, nome: "Cidade Teste", uf: "SP" },
    areas: [
      { key: "educacao", indicators: [
        ind("edu.ideb_ai", 5.5, "yellow", "higher", 6, 5, "index"),
        ind("edu.ideb_af", over.ideb_af ?? 4.6, "yellow", "higher", 5.5, 4.5, "index"),
        ind("edu.evasao", 3, "yellow", "lower", 2, 5),
        ind("edu.creches", 30, "red", "higher", 50, 35),
        none("edu.gasto", 120e6),
      ] },
      { key: "saude", indicators: [
        ind("sau.mortalidade_infantil", 14, "yellow", "lower", 12, 20, "index"),
        ind("sau.atencao_basica", 70, "yellow", "higher", 80, 60),
        none("sau.gasto", 110e6),
        ...hospital(over.hospital),
      ] },
      { key: "seguranca", indicators: [ind("seg.homicidios", 25, "yellow", "lower", 10, 30, "index"), none("seg.gasto", 5e6)] },
      { key: "saneamento", indicators: [
        ind("san.esgoto", over.esgoto === undefined ? 70 : over.esgoto, over.esgoto === null ? "gray" : "yellow", "higher", 90, 60),
        ind("san.tratamento", 50, "red", "higher", 90, 60),
        ...(over.agua != null ? [ind("san.agua", over.agua, "yellow", "higher", 95, 80)] : []),
        none("san.gasto", 10e6),
      ] },
      { key: "economia", indicators: [none("pop", 100000, "people"), ind("eco.emprego_formal", 25, "yellow", "higher", 30, 15)] },
      { key: "assistencia", indicators: [ind("ass.pobreza", null, "gray", "lower", 10, 25), none("ass.gasto", 15e6)] },
      { key: "fiscal", indicators: [
        none("fis.receita_total", 500e6), none("fis.arrecadacao", 150e6), none("fis.transf_total", 330e6),
        none("fis.despesa_total", 480e6),
        ind("fis.resultado", 4, "green", "higher", 0, -3),
        ind("fis.pessoal_rcl", 50, "green", "lower", 54, 60),
        ind("fis.investimento_pct", 6, "yellow", "higher", 10, 5),
        ind("fis.dcl_rcl", 20, "green", "lower", 60, 108),
      ] },
      { key: "dependencia", indicators: [ind("dep.total", 66, "red", "lower", 25, 50)] },
    ],
    spending: { items: [
      { key: "spend.educacao", value: 120e6, unit: "brl" },
      { key: "spend.saude", value: 110e6, unit: "brl" },
      { key: "spend.saneamento", value: 10e6, unit: "brl" },
      { key: "spend.transporte", value: 12e6, unit: "brl" },
      { key: "spend.investimentos", value: 30e6, unit: "brl" },
      { key: "spend.gabinetes", value: 300, unit: "people" },
    ] },
  };
}

module.exports = { fakeStatus };
