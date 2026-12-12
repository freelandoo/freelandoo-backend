// src/utils/politicsCatalog.js
// O CATÁLOGO do observatório da plataforma Política (mig 475) — FONTE ÚNICA de
// três listas: as FONTES oficiais, as ÁREAS e os INDICADORES (com a regra de
// cor padrão de cada um). Módulo puro, sem I/O.
//
// Spec: docs/superpowers/specs/2026-11-30-politica-design.md §1–§3.
//
// ⚠️ A REGRA PADRÃO DAQUI É SÓ A VERSÃO 1. Quem manda em produção é
// `tb_pol_rule` (o boot copia a v1 para lá com ON CONFLICT DO NOTHING; o admin
// cria v2, v3… pela API e a anterior fica gravada). Mudar um número aqui NÃO
// muda produção — é de propósito: regra versionada não pode mudar por deploy
// silencioso.
//
// ⚠️ NADA AQUI É DADO. Indicador cuja fonte não tem integração aparece na tela
// como "indisponível" com o nome da fonte — nunca com número inventado.

/** status da integração: active = importando; needs_key = adaptador pronto,
 *  falta credencial; pending = sem API utilizável verificada. */
const SOURCES = Object.freeze({
  ibge_sidra: {
    name: "IBGE — SIDRA",
    url: "https://apisidra.ibge.gov.br",
    frequency: "anual (população, PIB, CEMPRE); decenal (Censo)",
    status: "active",
    note: "População (tab. 6579), PIB e valor adicionado (5938), alfabetização (9543), água/esgoto/lixo do Censo 2022 (6803/6805/6892), empresas e emprego (CEMPRE 9509).",
  },
  ibge_localidades: {
    name: "IBGE — Localidades",
    url: "https://servicodados.ibge.gov.br/api/docs/localidades",
    frequency: "quando há mudança territorial",
    status: "active",
    note: "Os 5.571 códigos de município já estão no banco (mig 336/337).",
  },
  siconfi: {
    name: "Tesouro Nacional — SICONFI (DCA e RGF)",
    url: "https://apidatalake.tesouro.gov.br/docs/siconfi/",
    frequency: "anual (DCA, até 30/04 do ano seguinte); quadrimestral/semestral (RGF)",
    status: "active",
    note: "Receitas (DCA Anexo I-C), despesas por natureza (I-D) e por função/subfunção (I-E), dívida e RCL (RGF Anexo 02). Município que não entregou fica sem dado.",
  },
  finbra: {
    name: "FINBRA",
    url: "https://www.tesourotransparente.gov.br",
    frequency: "anual",
    status: "active",
    note: "O FINBRA é a mesma DCA consolidada: lido pelo SICONFI.",
  },
  tesouro_nacional: {
    name: "Tesouro Nacional — Transferências constitucionais",
    url: "https://www.tesourotransparente.gov.br",
    frequency: "mensal",
    status: "active",
    note: "Transferências recebidas lidas pela receita declarada na DCA (contas 1.7.x e 2.4.x).",
  },
  portal_transparencia: {
    name: "CGU — Portal da Transparência",
    url: "https://api.portaldatransparencia.gov.br/swagger-ui/index.html",
    frequency: "mensal",
    status: "needs_key",
    note: "Emendas parlamentares (autor, função, empenhado/liquidado/pago) e Bolsa Família por município. Exige a chave gratuita `chave-api-dados` (cadastro por e-mail) em PORTAL_TRANSPARENCIA_API_KEY.",
  },
  transferegov: {
    name: "Transferegov",
    url: "https://www.gov.br/transferegov",
    frequency: "diária",
    status: "pending",
    note: "Convênios e transferências especiais detalhadas. Sem integração nesta etapa.",
  },
  inep_ideb: {
    name: "INEP — IDEB e Censo Escolar",
    url: "https://www.gov.br/inep/pt-br/areas-de-atuacao/pesquisas-estatisticas-e-indicadores/ideb",
    frequency: "bienal (IDEB); anual (Censo Escolar)",
    status: "active",
    note: "Planilhas oficiais (sem API), importadas por script: IDEB por município (rede pública) e Taxas de Rendimento Escolar (abandono).",
  },
  inep_censo: {
    name: "INEP — Censo Escolar (matrículas)",
    url: "https://www.gov.br/inep/pt-br/areas-de-atuacao/pesquisas-estatisticas-e-indicadores/censo-escolar",
    frequency: "anual",
    status: "active",
    note: "Microdados anuais por escola (sem API), importados por script: matrículas em creche (todas as redes) e da rede municipal, por município da escola.",
  },
  datasus: {
    name: "DATASUS — SIH/SUS (internações)",
    url: "https://datasus.saude.gov.br/transferencia-de-arquivos/",
    frequency: "mensal (importado por ano)",
    status: "active",
    note: "AIH reduzida (RD) dos 27 estados, por município de residência do paciente, importada por script. Atenção básica vem da API do Ministério (datasus_aps), mortalidade infantil e homicídios do SIM/SINASC (datasus_sim) e leitos do CNES (datasus_cnes).",
  },
  datasus_sim: {
    name: "DATASUS — SIM (óbitos) e SINASC (nascidos vivos)",
    url: "https://opendatasus.saude.gov.br",
    frequency: "anual (dado fechado sai cerca de 18 meses depois do ano)",
    status: "active",
    note: "Arquivos oficiais fechados por município de residência (ftp.datasus.gov.br, DOBR/DNBR). Ano preliminar fica de fora.",
  },
  datasus_cnes: {
    name: "DATASUS — CNES (leitos)",
    url: "https://cnes.datasus.gov.br",
    frequency: "mensal",
    status: "active",
    note: "Leitos de internação existentes (SUS e não SUS) por município do estabelecimento, última competência importada.",
  },
  datasus_aps: {
    name: "Ministério da Saúde — Cobertura da Atenção Primária (e-Gestor)",
    url: "https://relatorioaps.saude.gov.br/cobertura/aps",
    frequency: "mensal",
    status: "active",
    note: "Cobertura potencial da APS pelas equipes de Saúde da Família e de Atenção Primária cadastradas, sobre a população oficial. API pública, sem chave.",
  },
  mds: {
    name: "Ministério do Desenvolvimento Social",
    url: "https://aplicacoes.mds.gov.br/sagi/vis/data3/",
    frequency: "mensal",
    status: "pending",
    note: "CadÚnico e pobreza. O Bolsa Família por município vem do Portal da Transparência.",
  },
  caged: {
    name: "Novo CAGED",
    url: "https://pdet.mte.gov.br/novo-caged",
    frequency: "mensal (importado por ano fechado)",
    status: "active",
    note: "Admissões e desligamentos de empregos com carteira, por município do estabelecimento. Microdados do FTP do PDET (sem API nem tabela municipal), importados por script: no prazo + fora do prazo − excluídos, por competência.",
  },
  rais: {
    name: "RAIS",
    url: "https://pdet.mte.gov.br/rais",
    frequency: "anual",
    status: "pending",
    note: "Sem API. Emprego formal e salário vêm do CEMPRE (IBGE) enquanto isso.",
  },
  pncp: {
    name: "Portal Nacional de Contratações Públicas",
    url: "https://pncp.gov.br/app/contratos",
    frequency: "diária",
    status: "pending",
    note: "Contratos publicados pelas prefeituras. A busca por texto do portal (show, festa, reforma de prédio) não é aberta a consulta automática, e a API de consulta não filtra por texto nem por esfera: eventos e reformas ficam sem número até haver um caminho estável. Conferir à mão em pncp.gov.br/app/contratos (filtro Municipal + município).",
  },
  sinisa: {
    name: "SINISA (antigo SNIS)",
    url: "https://www.gov.br/cidades/pt-br/acesso-a-informacao/acoes-e-programas/saneamento/sinisa",
    frequency: "anual",
    status: "active",
    note: "Planilha anual (sem API), módulo Esgotamento Sanitário, base municipal. Cobertura de água/esgoto/lixo vem do Censo 2022.",
  },
  tce: {
    name: "Tribunais de Contas",
    url: "https://www.atricon.org.br",
    frequency: "variável por estado",
    status: "pending",
    note: "27 sistemas diferentes, sem padrão nacional.",
  },
  seguranca_estadual: {
    name: "Secretarias estaduais de Segurança Pública (SSP-SP, ISP-RJ, Sejusp-MG, SSP-BA)",
    url: "https://www.gov.br/mj/pt-br/assuntos/sua-seguranca/seguranca-publica/estatistica",
    frequency: "mensal (importado por ano)",
    status: "active",
    note: "Roubos registrados por município, onde o estado publica em formato aberto: SP (SSP, dados mensais), RJ (ISP, base municipal), MG (Sejusp, roubo consumado) e BA (SSP-BA, soma dos tipos publicados: ônibus, residência, transeunte, carga e veículo). Demais estados: sem fonte no estado. Cada estado conta de um jeito, então não entra na nota. Homicídios vêm do SIM (datasus_sim), igual para todo o país.",
  },
  seguranca_estadual_furtos: {
    name: "Secretarias estaduais de Segurança Pública (SSP-SP, ISP-RJ, Sejusp-MG)",
    url: "https://www.gov.br/mj/pt-br/assuntos/sua-seguranca/seguranca-publica/estatistica",
    frequency: "mensal (importado por ano)",
    status: "active",
    note: "Furtos registrados por município: SP, RJ e MG (furto consumado). A BA publica só furto de veículo, então fica sem fonte no estado, como os demais estados. Fora da nota.",
  },
  transparencia_municipal: {
    name: "Portais municipais de transparência",
    url: "",
    frequency: "variável",
    status: "pending",
    note: "Sem padrão nacional. Shows, gabinetes e incentivos detalhados dependem deles.",
  },
  querido_diario: {
    name: "Querido Diário (Open Knowledge Brasil)",
    url: "https://queridodiario.ok.org.br/api/docs",
    frequency: "diária",
    status: "pending",
    note: "Diários oficiais em texto: servirá de evidência documental, não de indicador.",
  },
  ibge_munic: {
    name: "IBGE — MUNIC (Perfil dos Municípios)",
    url: "https://www.ibge.gov.br/estatisticas/sociais/saude/10586-pesquisa-de-informacoes-basicas-municipais.html",
    frequency: "anual (temas variam por edição)",
    status: "active",
    note: "Planilha da edição (sem API), importada por script. Aba Recursos humanos: pessoal da administração direta por vínculo.",
  },
  ldo_municipal: {
    name: "LDO municipal (anexo de renúncia de receita)",
    url: "",
    frequency: "anual",
    // Sem base nacional: a LDO não vai ao SICONFI e a DCA I-C só traz receita
    // bruta e deduções (conferido em SP/2024). Não é "ainda não ligada".
    status: "no_national_source",
    note: "Renúncias e incentivos fiscais, e a margem da LDO. A LDO não é enviada ao Tesouro e não existe base nacional: só o documento de cada cidade.",
  },
});

/** A ordem do pedido (§8). `inOverall: false` = mostrado, mas fora da nota geral. */
const AREAS = Object.freeze([
  { key: "educacao", label: "Educação", inOverall: true },
  { key: "saude", label: "Saúde", inOverall: true },
  { key: "seguranca", label: "Segurança", inOverall: true },
  { key: "saneamento", label: "Saneamento básico", inOverall: true },
  { key: "economia", label: "Economia e produtividade", inOverall: true },
  { key: "assistencia", label: "Assistência social", inOverall: true },
  { key: "fiscal", label: "Situação fiscal", inOverall: true },
  // Dependência NÃO é qualidade de gestão (pedido §9): cidade com PIB alto
  // pode depender de transferência pela estrutura tributária do país.
  { key: "dependencia", label: "Dependência financeira", inOverall: false },
]);

// Unidades: brl (R$), brl_pc (R$ por habitante), pct (%), people, count, index.
// direction: higher = maior é melhor; lower = menor é melhor; none = descritivo.
// rule: { green, yellow } — para `higher`, verde se v >= green, amarelo se
// v >= yellow; para `lower`, verde se v <= green, amarelo se v <= yellow.
const I = (key, area, label, unit, source, opts = {}) =>
  Object.freeze({
    key,
    area,
    label,
    unit,
    source,
    direction: opts.direction || "none",
    rule: opts.rule || null,
    method: opts.method || "",
    derived: !!opts.derived,
  });

const INDICATORS = Object.freeze([
  // ─── Educação ──────────────────────────────────────────────────────────────
  I("edu.ideb_ai", "educacao", "IDEB — anos iniciais", "index", "inep_ideb", {
    direction: "higher", rule: { green: 6, yellow: 5 },
    method: "IDEB observado da rede pública (municipal + estadual + federal) da cidade. Meta nacional do PNE para os anos iniciais = 6,0.",
  }),
  I("edu.ideb_af", "educacao", "IDEB — anos finais", "index", "inep_ideb", {
    direction: "higher", rule: { green: 5.5, yellow: 4.5 },
    method: "IDEB observado da rede pública (municipal + estadual + federal) da cidade. Meta nacional do PNE para os anos finais = 5,5.",
  }),
  I("edu.alfabetizacao", "educacao", "Taxa de alfabetização (15 anos ou mais)", "pct", "ibge_sidra", {
    direction: "higher", rule: { green: 95, yellow: 90 },
    method: "Censo 2022, SIDRA tabela 9543, variável 2513.",
  }),
  I("edu.evasao", "educacao", "Evasão escolar", "pct", "inep_ideb", {
    direction: "lower", rule: { green: 2, yellow: 5 },
    method: "Taxa de abandono do ensino fundamental, rede pública, zona urbana e rural (INEP, Taxas de Rendimento Escolar).",
  }),
  I("edu.creches", "educacao", "Cobertura de creches (0–3 anos)", "pct", "inep_censo", {
    direction: "higher", rule: { green: 50, yellow: 35 },
    derived: true,
    method: "Matrículas em creche de todas as redes (Censo Escolar, município da escola) ÷ crianças de 0 a 3 anos do Censo 2022 × 100. Meta 1 do PNE: 50%. Pode passar de 100% em cidade que recebe crianças das vizinhas.",
  }),
  I("edu.creche_matriculas", "educacao", "Matrículas em creche", "count", "inep_censo", {
    method: "Censo Escolar, QT_MAT_INF_CRE somado por município da escola, redes pública e privada.",
  }),
  I("edu.pop_0a3", "educacao", "Crianças de 0 a 3 anos", "people", "ibge_sidra", {
    method: "Censo 2022, SIDRA tabela 9514 (menos de 1 ano, 1, 2 e 3 anos).",
  }),
  I("edu.matriculas_municipais", "educacao", "Matrículas pagas pela prefeitura", "count", "inep_censo", {
    method: "Censo Escolar, QT_MAT_BAS das escolas municipais e das privadas em parceria com a prefeitura (creches conveniadas), todas as etapas da educação básica.",
  }),
  I("edu.gasto", "educacao", "Gasto total em educação", "brl", "siconfi", {
    method: "DCA Anexo I-E, função 12, despesas liquidadas (exceto intraorçamentárias).",
  }),
  I("edu.gasto_aluno", "educacao", "Investimento por aluno", "brl", "inep_censo", {
    derived: true,
    method: "Gasto em educação (SICONFI, função 12) ÷ matrículas da rede municipal e das conveniadas com a prefeitura (Censo Escolar do mesmo ano ou do anterior mais próximo).",
  }),

  // ─── Saúde ────────────────────────────────────────────────────────────────
  I("sau.mortalidade_infantil", "saude", "Mortalidade infantil (por mil nascidos vivos)", "index", "datasus_sim", {
    direction: "lower", rule: { green: 12, yellow: 20 }, derived: true,
    method: "Óbitos de menores de 1 ano (SIM) ÷ nascidos vivos (SINASC) × 1.000, por município de residência. Cidade com menos de 100 mil habitantes usa a soma dos 3 últimos anos. Referência: ODS 3.2 nacional (≤ 12).",
  }),
  I("sau.obitos_infantis", "saude", "Óbitos de menores de 1 ano", "people", "datasus_sim", {
    method: "SIM, idade menor que 1 ano, por município de residência.",
  }),
  I("sau.nascidos_vivos", "saude", "Nascidos vivos", "people", "datasus_sim", {
    method: "SINASC, por município de residência da mãe.",
  }),
  I("sau.atencao_basica", "saude", "Cobertura da atenção básica", "pct", "datasus_aps", {
    direction: "higher", rule: { green: 80, yellow: 60 },
    method: "Cobertura potencial da Atenção Primária (relatório oficial do Ministério da Saúde): capacidade das equipes cadastradas ÷ população. Última competência mensal publicada.",
  }),
  I("sau.disponibilidade", "saude", "Disponibilidade de atendimento (leitos por mil hab.)", "index", "datasus_cnes", {
    direction: "higher", rule: { green: 2.5, yellow: 1.5 }, derived: true,
    method: "Leitos de internação existentes no CNES (cirúrgicos, clínicos, obstétricos, pediátricos e outras especialidades; sem UTI e hospital-dia), SUS e não SUS, ÷ população × 1.000. Conta onde o hospital está: cidade sem hospital tem 0 e usa o da cidade vizinha.",
  }),
  I("sau.leitos_n", "saude", "Leitos de internação", "count", "datasus_cnes", {
    method: "CNES, leitos existentes por município do estabelecimento.",
  }),
  I("sau.internacoes_evitaveis", "saude", "Internações evitáveis (ICSAP)", "pct", "datasus", {
    direction: "lower", rule: { green: 20, yellow: 30 },
    method: "Internações SUS por condições sensíveis à atenção primária (lista brasileira, Portaria SAS/MS 221/2008) ÷ todas as internações SUS sem os partos, por município de residência, ano de processamento.",
  }),
  I("sau.internacoes_sus_n", "saude", "Internações SUS (sem partos)", "count", "datasus", {
    method: "SIH/SUS, AIH normal, por município de residência.",
  }),
  I("sau.icsap_n", "saude", "Internações evitáveis (ICSAP)", "count", "datasus", {
    method: "SIH/SUS, diagnóstico principal na lista da Portaria SAS/MS 221/2008.",
  }),
  I("sau.gasto", "saude", "Gasto total em saúde", "brl", "siconfi", {
    method: "DCA Anexo I-E, função 10, despesas liquidadas.",
  }),
  I("sau.gasto_pc", "saude", "Gasto em saúde por habitante", "brl_pc", "siconfi", {
    derived: true, method: "Função 10 liquidada ÷ população estimada do mesmo ano.",
  }),

  // ─── Segurança ────────────────────────────────────────────────────────────
  I("seg.homicidios", "seguranca", "Homicídios por 100 mil hab.", "index", "datasus_sim", {
    direction: "lower", rule: { green: 10, yellow: 30 }, derived: true,
    method: "Óbitos por agressão (CID-10 X85–Y09) e por intervenção legal (Y35–Y36) no SIM, por município de residência, ÷ população × 100 mil — a definição do Atlas da Violência. Cidade com menos de 100 mil habitantes usa a soma dos 3 últimos anos. Referência OMS: acima de 10 = nível epidêmico.",
  }),
  I("seg.homicidios_n", "seguranca", "Homicídios no ano", "people", "datasus_sim", {
    method: "SIM, mesma definição da taxa, por município de residência da vítima.",
  }),
  I("seg.roubos", "seguranca", "Roubos por 100 mil hab.", "index", "seguranca_estadual", {
    direction: "lower", derived: true,
    method: "Roubos registrados pela polícia (todos os tipos) no ano ÷ população × 100.000. Fonte estadual: compare só com cidades do mesmo estado. Fora da nota.",
  }),
  I("seg.furtos", "seguranca", "Furtos por 100 mil hab.", "index", "seguranca_estadual_furtos", {
    direction: "lower", derived: true,
    method: "Furtos registrados pela polícia (todos os tipos) no ano ÷ população × 100.000. Fonte estadual: compare só com cidades do mesmo estado. Fora da nota.",
  }),
  I("seg.roubos_n", "seguranca", "Roubos registrados", "count", "seguranca_estadual", {
    method: "SP: total de roubos (outros, carga, veículo, banco) da SSP; RJ: total_roubos do ISP; MG: roubo consumado da Sejusp; BA: soma dos tipos que a SSP-BA publica (ônibus, residência, transeunte, carga, veículo), sem os demais. Ano com os 12 meses publicados.",
  }),
  I("seg.furtos_n", "seguranca", "Furtos registrados", "count", "seguranca_estadual_furtos", {
    method: "SP: furtos (outros e de veículo) da SSP; RJ: total_furtos do ISP; MG: furto consumado da Sejusp. Ano com os 12 meses publicados.",
  }),
  I("seg.gasto", "seguranca", "Gasto municipal em segurança", "brl", "siconfi", {
    method: "DCA Anexo I-E, função 06 (guarda municipal, defesa civil), liquidado.",
  }),

  // ─── Saneamento ───────────────────────────────────────────────────────────
  I("san.agua", "saneamento", "Domicílios ligados à rede de água", "pct", "ibge_sidra", {
    direction: "higher", rule: { green: 99, yellow: 90 },
    method: "Censo 2022, SIDRA 6803 (usa a rede como forma principal). Meta do Marco Legal: 99% até 2033.",
  }),
  I("san.esgoto", "saneamento", "Domicílios com coleta de esgoto", "pct", "ibge_sidra", {
    direction: "higher", rule: { green: 90, yellow: 60 },
    method: "Censo 2022, SIDRA 6805 (rede geral, pluvial ou fossa ligada à rede). Meta do Marco Legal: 90% até 2033.",
  }),
  I("san.tratamento", "saneamento", "Esgoto tratado", "pct", "sinisa", {
    direction: "higher", rule: { green: 90, yellow: 60 },
    method: "SINISA IES2003: esgoto tratado ÷ água consumida (o antigo índice de esgoto tratado do SNIS). Cidade cujo prestador não respondeu fica sem dado. Meta do Marco Legal: 90% até 2033.",
  }),
  I("san.lixo", "saneamento", "Domicílios com coleta de lixo", "pct", "ibge_sidra", {
    direction: "higher", rule: { green: 98, yellow: 90 },
    method: "Censo 2022, SIDRA 6892 (coletado).",
  }),
  I("san.internacoes", "saneamento", "Internações por doenças ligadas ao saneamento (por 100 mil hab.)", "index", "datasus", {
    direction: "lower", derived: true,
    method: "Internações SUS por doenças relacionadas ao saneamento ambiental inadequado (DRSAI: diarreias, dengue, leptospirose, esquistossomose, verminoses…; classificação da Funasa usada pelo IBGE) ÷ população × 100.000, por município de residência. Sem meta oficial: aparece sem cor.",
  }),
  I("san.drsai_n", "saneamento", "Internações por doenças ligadas ao saneamento", "count", "datasus", {
    method: "SIH/SUS, diagnóstico principal na lista DRSAI.",
  }),
  I("san.gasto", "saneamento", "Gasto em saneamento", "brl", "siconfi", {
    method: "DCA Anexo I-E, função 17, liquidado.",
  }),

  // ─── Economia ─────────────────────────────────────────────────────────────
  I("pop", "economia", "População estimada", "people", "ibge_sidra", { method: "SIDRA 6579, variável 9324." }),
  I("eco.pessoal_ocupado", "economia", "Pessoal ocupado total", "people", "ibge_sidra", { method: "CEMPRE, SIDRA 9509 v707." }),
  I("eco.pib", "economia", "PIB municipal", "brl", "ibge_sidra", { method: "SIDRA 5938, variável 37 (mil reais × 1.000)." }),
  I("eco.pib_pc", "economia", "PIB per capita", "brl_pc", "ibge_sidra", {
    derived: true, method: "PIB ÷ população estimada do mesmo ano.",
  }),
  I("eco.pib_trabalhador", "economia", "PIB por pessoa ocupada (produtividade estimada)", "brl", "ibge_sidra", {
    derived: true,
    method: "PIB ÷ pessoal ocupado total do CEMPRE. Estimativa: o CEMPRE não cobre informais.",
  }),
  I("eco.emprego_formal", "economia", "Emprego formal por habitante", "pct", "ibge_sidra", {
    direction: "higher", rule: { green: 30, yellow: 15 }, derived: true,
    method: "Pessoal assalariado (CEMPRE, SIDRA 9509 v708) ÷ população.",
  }),
  I("eco.empregos", "economia", "Empregos formais (assalariados)", "people", "ibge_sidra", { method: "CEMPRE, SIDRA 9509 v708." }),
  I("eco.salario_medio", "economia", "Salário médio mensal", "brl", "ibge_sidra", { method: "CEMPRE, SIDRA 9509 v10143." }),
  I("eco.empresas", "economia", "Empresas e organizações ativas", "count", "ibge_sidra", { method: "CEMPRE, SIDRA 9509 v367." }),
  I("eco.admissoes", "economia", "Admissões no ano", "count", "caged", {
    method: "Novo CAGED, movimentações com saldo +1 no ano de competência (declaradas no prazo, fora do prazo, menos as excluídas), por município do estabelecimento.",
  }),
  I("eco.demissoes", "economia", "Demissões no ano", "count", "caged", {
    method: "Novo CAGED, desligamentos (saldo −1) no ano de competência, mesma conta das admissões.",
  }),
  I("eco.vab_agro", "economia", "Agropecuária no valor adicionado", "pct", "ibge_sidra", { derived: true, method: "SIDRA 5938 v513 ÷ v498." }),
  I("eco.vab_industria", "economia", "Indústria no valor adicionado", "pct", "ibge_sidra", { derived: true, method: "SIDRA 5938 v517 ÷ v498." }),
  I("eco.vab_servicos", "economia", "Comércio e serviços no valor adicionado", "pct", "ibge_sidra", { derived: true, method: "SIDRA 5938 v6575 ÷ v498." }),
  I("eco.vab_publico", "economia", "Administração pública no valor adicionado", "pct", "ibge_sidra", { derived: true, method: "SIDRA 5938 v525 ÷ v498." }),

  // ─── Assistência social ───────────────────────────────────────────────────
  I("ass.bf_familias", "assistencia", "Famílias no Bolsa Família (último mês publicado)", "count", "portal_transparencia", {
    method: "Portal da Transparência, Novo Bolsa Família por município: beneficiados no mês.",
  }),
  I("ass.bf_valor", "assistencia", "Valor pago pelo Bolsa Família no mês (último publicado)", "brl", "portal_transparencia", {
    method: "Portal da Transparência, Novo Bolsa Família por município: valor pago no mês. É um mês, não o ano.",
  }),
  I("ass.pobreza", "assistencia", "Pessoas em pobreza (CadÚnico)", "pct", "mds", { direction: "lower", rule: { green: 10, yellow: 25 } }),
  I("ass.gasto", "assistencia", "Gasto em assistência social", "brl", "siconfi", { method: "DCA Anexo I-E, função 08, liquidado." }),

  // ─── Fiscal ───────────────────────────────────────────────────────────────
  I("fis.receita_total", "fiscal", "Receita total", "brl", "siconfi", {
    method: "DCA I-C, receitas brutas realizadas exceto intraorçamentárias (conta I). Intra fica fora: é dinheiro da prefeitura passando por ela mesma.",
  }),
  I("fis.receita_propria", "fiscal", "Receita própria", "brl", "siconfi", {
    derived: true, method: "Receita total − transferências correntes (1.7) − transferências de capital (2.4).",
  }),
  I("fis.arrecadacao", "fiscal", "Arrecadação tributária própria", "brl", "siconfi", {
    method: "DCA I-C, conta 1.1 (impostos, taxas e contribuição de melhoria).",
  }),
  I("fis.transf_uniao", "fiscal", "Transferências federais", "brl", "siconfi", { method: "Contas 1.7.1 + 2.4.1." }),
  I("fis.transf_estado", "fiscal", "Transferências estaduais", "brl", "siconfi", { method: "Contas 1.7.2 + 2.4.2." }),
  I("fis.transf_fundeb", "fiscal", "FUNDEB e outras instituições públicas", "brl", "siconfi", {
    method: "Contas 1.7.5 + 2.4.5. O FUNDEB é fundo estadual-municipal: separado de União e Estado.",
  }),
  I("fis.transf_total", "fiscal", "Total de transferências recebidas", "brl", "siconfi", { method: "Contas 1.7 + 2.4." }),
  I("fis.emendas_especiais", "fiscal", "Emendas individuais \"Pix\" (transferência especial)", "brl", "siconfi", {
    method: "Conta 2.4.1.9.51 (EC 105/2019). JÁ ESTÁ DENTRO das transferências federais — mostrada como \"das quais\", nunca somada de novo.",
  }),
  I("fis.despesa_total", "fiscal", "Despesa total (liquidada)", "brl", "siconfi", {
    method: "DCA I-E, despesas exceto intraorçamentárias, liquidadas.",
  }),
  I("fis.resultado", "fiscal", "Resultado orçamentário", "pct", "siconfi", {
    direction: "higher", rule: { green: 0, yellow: -3 }, derived: true,
    method: "(Receita total − despesa liquidada) ÷ receita total.",
  }),
  I("fis.pessoal_rcl", "fiscal", "Despesa com pessoal ÷ RCL", "pct", "siconfi", {
    direction: "lower", rule: { green: 54, yellow: 60 }, derived: true,
    method: "Grupo 3.1 liquidado (DCA I-D, consolidado Executivo + Legislativo) ÷ RCL do RGF. Limite LRF do município = 60% (alerta 54%). Aproximação: a LRF exclui alguns itens.",
  }),
  I("fis.investimento_pct", "fiscal", "Capacidade de investimento", "pct", "siconfi", {
    direction: "higher", rule: { green: 10, yellow: 5 }, derived: true,
    method: "Investimentos liquidados (grupo 4.4) ÷ receita total.",
  }),
  I("fis.obrigatorias_pct", "fiscal", "Despesas obrigatórias (pessoal + dívida) ÷ receita", "pct", "siconfi", {
    derived: true, method: "Grupos 3.1 + 3.2 + 4.6 liquidados ÷ receita total.",
  }),
  I("fis.dcl_rcl", "fiscal", "Endividamento (DCL ÷ RCL)", "pct", "siconfi", {
    direction: "lower", rule: { green: 60, yellow: 108 },
    method: "RGF Anexo 02, último período do ano. Limite do Senado para município = 120% (alerta 108%).",
  }),
  I("fis.margem", "fiscal", "Margem orçamentária disponível", "brl", "ldo_municipal"),

  // ─── Dependência (fora da nota geral) ─────────────────────────────────────
  I("dep.total", "dependencia", "Dependência total de transferências", "pct", "siconfi", {
    direction: "lower", rule: { green: 25, yellow: 50 }, derived: true,
    method: "Transferências (1.7 + 2.4) ÷ receita total. Limites do pedido: até 25% verde, até 50% amarelo.",
  }),
  I("dep.uniao", "dependencia", "Dependência da União", "pct", "siconfi", { derived: true, method: "(1.7.1 + 2.4.1) ÷ receita total." }),
  I("dep.estado", "dependencia", "Dependência do Estado", "pct", "siconfi", { derived: true, method: "(1.7.2 + 2.4.2) ÷ receita total." }),
  I("dep.emendas", "dependencia", "Dependência de emendas (transferência especial)", "pct", "siconfi", {
    derived: true, method: "Conta 2.4.1.9.51 ÷ receita total. Emendas com finalidade definida chegam como convênio e não são separáveis pela DCA.",
  }),
]);

/**
 * "PARA ONDE VAI O DINHEIRO?" (pedido §10). Cada categoria diz de onde sai o
 * número na contabilidade oficial — ou que NÃO há fonte. `match` é lido por
 * integrations/politics/siconfi.js:
 *   fn:<FF>          → função inteira (DCA I-E)
 *   sub:<FF.SSS>     → uma subfunção
 *   anysub:<SSS>     → a subfunção em QUALQUER função
 *   el:<EE>          → elemento de despesa em qualquer grupo/modalidade (DCA I-D)
 *   group:<C.G>      → grupo de natureza (DCA I-D)
 */
const SPENDING = Object.freeze([
  { key: "spend.shows", label: "Shows, festas e difusão cultural", match: ["sub:13.392"],
    note: "A contabilidade pública não separa show de outros eventos culturais: o número é a subfunção Difusão Cultural inteira." },
  { key: "spend.publicidade", label: "Publicidade institucional", match: ["anysub:131"],
    note: "Subfunção Comunicação Social (131) em todas as funções. Prefeitura que lança publicidade em outra subfunção aparece com valor menor que o real." },
  { key: "spend.gabinetes", label: "Gabinetes e assessorias", match: null, source: "ibge_munic", unit: "people",
    note: "A DCA não separa o gasto com cargos em comissão. O número é a quantidade de servidores SOMENTE comissionados (livre nomeação, sem vínculo efetivo) da administração direta, declarada pela prefeitura à MUNIC do IBGE. Não é valor em R$." },
  { key: "spend.consultorias", label: "Consultorias", match: ["el:35"], note: "Elemento 35 (Serviços de Consultoria), custeio e investimento." },
  { key: "spend.viagens", label: "Viagens e diárias", match: ["el:14", "el:33"], note: "Elementos 14 (Diárias) e 33 (Passagens e locomoção)." },
  { key: "spend.eventos", label: "Eventos públicos e privados financiados", match: null, source: "pncp",
    note: "Sem classificação contábil própria: só aparece nos contratos publicados no PNCP (ex.: 'Espetáculo musical / show'). Não é gasto liquidado." },
  { key: "spend.turismo", label: "Turismo", match: ["sub:23.695"] },
  { key: "spend.lazer", label: "Lazer", match: ["sub:27.813"] },
  { key: "spend.reformas_adm", label: "Reformas administrativas", match: null, source: "pncp",
    note: "Obras em prédios da administração não são separadas na DCA: só aparecem nos contratos publicados no PNCP. Não é gasto liquidado." },
  { key: "spend.subsidios_empresas", label: "Subsídios a empresas (subvenções econômicas)", match: ["el:45"] },
  { key: "spend.incentivos_fiscais", label: "Incentivos fiscais (receita renunciada)", match: null, source: "ldo_municipal",
    note: "Renúncia não é despesa: fica no anexo da LDO, sem base nacional." },
  { key: "spend.subsidios_cultura", label: "Subvenções sociais (inclui cultura)", match: ["el:43"],
    note: "Elemento 43: repasse a entidades sem fins lucrativos — a DCA não separa as culturais." },
  { key: "spend.transporte", label: "Transporte (inclui subsídio à tarifa)", match: ["fn:26"] },
  { key: "spend.infraestrutura", label: "Infraestrutura urbana", match: ["sub:15.451"] },
  { key: "spend.investimentos", label: "Investimentos (obras e equipamentos)", match: ["group:4.4"] },
  { key: "spend.saude", label: "Saúde", match: ["fn:10"] },
  { key: "spend.educacao", label: "Educação", match: ["fn:12"] },
  { key: "spend.saneamento", label: "Saneamento", match: ["fn:17"] },
]);

const INDICATOR_BY_KEY = Object.freeze(Object.fromEntries(INDICATORS.map((i) => [i.key, i])));

/** Chave conhecida? (observação/regra com chave fora do catálogo é recusada.) */
function isKnownKey(key) {
  if (/^amend\.area\.[a-z_]{2,32}$/.test(String(key))) return true;
  return Object.prototype.hasOwnProperty.call(INDICATOR_BY_KEY, key) || SPENDING.some((s) => s.key === key);
}

module.exports = { SOURCES, AREAS, INDICATORS, INDICATOR_BY_KEY, SPENDING, isKnownKey };
