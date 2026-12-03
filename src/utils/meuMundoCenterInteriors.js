// src/utils/meuMundoCenterInteriors.js
//
// MEU MUNDO 3D — o CENTRO POR DENTRO (mm3d-37). As plantas dos prédios do
// centro, na mesma régua das casas e do hospital (meuMundoInteriorKit.js): a
// planta descreve cômodos, aberturas, móveis e NPCs; o montador tira paredes,
// janelas, colisores, assentos, pontos de uso e limites. O cliente desenha
// com interior.ts e anda com interior-motion (sem sala multiplayer: o que
// vale moeda ou atributo é decidido pela vida, no servidor).
//
// Coordenadas: x lateral, z para os fundos a partir da porta (z = 0). Móvel:
// [tipo, x, z, giro°, extras]; frente local = −Z; 0 = virado para a porta,
// 180 = para os fundos, −90 = para +x, 90 = para −x. Extras: `use` (o que se
// faz ali), `npc` (assento ocupado por um NPC), medidas (w/d/h).
//
// Medidas por dentro = a do modelo por fora menos as paredes (0,4 m de cada
// lado, 0,6 m no fundo), como o hospital.

const { buildInterior } = require("./meuMundoInteriorKit");

const R = (id, name, mat, x0, z0, x1, z1, extra = {}) => ({ id, name, mat, x0, z0, x1, z1, ...extra });
const D = (x, z, w = 1.1) => ({ x, z, w });

/** Mesa de dois com uma cadeira de cada lado (em x). */
function cafeTable(x, z) {
  return [
    ["table2", x, z, 0],
    ["chair", x - 0.68, z, -90],
    ["chair", x + 0.68, z, 90],
  ];
}

/**
 * Fileira de estudo: mesa comprida (table6) com três cadeiras viradas para
 * os fundos (+z), a mesa à frente delas. `chairZ` = a linha das cadeiras.
 */
function studyRow(x, chairZ, use = "study", npc = null) {
  const out = [["table6", x, chairZ + 0.74, 0]];
  for (const dx of [-0.6, 0, 0.6]) out.push(["chair", x + dx, chairZ, 180, npc && dx === 0 ? npc : { use }]);
  return out;
}

/**
 * 22/11: figurante SENTADO (o assento é dele, ninguém mais senta): `npc` = papel, `npcBody` =
 * corpo do NPC (front `npc-bodies.ts`; o servidor só repassa para desenhar).
 */
const extra = (role, body) => ({ npc: role, npcBody: body });

/** Mesa de leitura com três cadeiras de cada lado (biblioteca). */
function readingTable(x, z, npc = null) {
  const out = [["table6", x, z, 0]];
  for (const dx of [-0.6, 0, 0.6]) {
    out.push(["chair", x + dx, z + 0.74, 0, npc && dx === 0.6 ? npc : { use: "study" }]);
    out.push(["chair", x + dx, z - 0.74, 180, { use: "study" }]);
  }
  return out;
}

/** Carteira de escola: mesinha e a cadeira atrás, virada para o quadro (+z). */
function schoolDesk(x, chairZ, npc = null) {
  return [
    ["desk", x, chairZ + 0.6, 180],
    ["chair", x, chairZ, 180, npc || { use: "study" }],
  ];
}

// ═══ BANCO DE SANGUE (13 × 12) — o prédio `pizzaria` (VS5, 2026-11-15) ═══════════
// Pedido do Alex: pizzaria vira Banco de Sangue (Vampiro). O forno saiu: no fundo, as
// geladeiras de bolsas; o balcão de pedido continua (cardápio de sangue em MENUS).
function pizzaria() {
  const HW = 6.1;
  const BACK = 11.4;
  const SPLIT = 7.8;
  return {
    level: 0,
    version: "centro-pizzaria-v2",
    name: "Banco de Sangue",
    theme: "pizzaria",
    door: D(0, 0, 1.6),
    floors: [
      {
        rooms: [R("salao", "Salão", "wood", -HW, 0, HW, SPLIT), R("cozinha", "Câmara fria", "tile", -HW, SPLIT, HW, BACK)],
        open: [["salao", "cozinha"]],
        furniture: [
          // Balcão de ponta a ponta: o caixa no meio, a cozinha atrás.
          ["counter", -3.8, 7.45, 0, { w: 4.6, d: 0.7, h: 1.05 }],
          ["order_counter", 0, 7.45, 0],
          ["counter", 3.8, 7.45, 0, { w: 4.6, d: 0.7, h: 1.05 }],
          ["fridge_case", -4.3, 11.0, 0],
          ["fridge_case", -1.5, 11.0, 0],
          ["counter", 2.6, 11.0, 0, { w: 2.4 }],
          ["menu_board", 2.6, 11.28, 0],
          ...cafeTable(-4.3, 2.0),
          ...cafeTable(-4.3, 4.9),
          ...cafeTable(4.3, 2.0),
          ...cafeTable(4.3, 4.9),
          ["plant", -5.6, 6.5, 0],
          ["plant", 5.6, 6.5, 0],
          ["lamp", -1.7, 0.6, 0],
          ["lamp", 1.7, 0.6, 0],
        ],
      },
    ],
    npcs: [{ role: "pizzaiolo", x: 0, z: 8.6, r: 0, talk: "atendente_sangue", body: "npc_atendente_sangue" }],
  };
}

// ═══ AÇOUGUE (13 × 12) — o prédio `hamburgueria` (VS5, 2026-11-15) ═══════════════
// Pedido do Alex: hamburgueria vira Açougue (Raposa). A máquina de refrigerante saiu: uma
// vitrine refrigerada de carnes no salão; a grelha e o balcão continuam.
function hamburgueria() {
  const HW = 6.1;
  const BACK = 11.4;
  const SPLIT = 7.8;
  /** Par de bancos estofados de frente um para o outro, a mesa no meio. */
  const boothPair = (z) => [
    ["booth", -5.45, z, -90],
    ["table2", -4.52, z, 0, { w: 0.8, d: 1.2 }],
    ["booth", -3.59, z, 90],
  ];
  return {
    level: 0,
    version: "centro-hamburgueria-v2",
    name: "Açougue",
    theme: "hamburgueria",
    door: D(0, 0, 1.6),
    floors: [
      {
        rooms: [R("salao", "Salão", "tile", -HW, 0, HW, SPLIT), R("cozinha", "Cozinha", "tile", -HW, SPLIT, HW, BACK)],
        open: [["salao", "cozinha"]],
        furniture: [
          ["counter", -3.05, 7.45, 0, { w: 6.1, d: 0.7, h: 1.05 }],
          ["order_counter", 1.5, 7.45, 0],
          ["counter", 4.55, 7.45, 0, { w: 3.1, d: 0.7, h: 1.05 }],
          ["stove", -2.2, 11.0, 0, { w: 1.6 }],
          ["fryer", -0.6, 11.0, 0],
          ["counter", 2.6, 11.0, 0, { w: 2.4 }],
          ["menu_board", -4.4, 11.28, 0],
          ["fridge_case", 4.7, 6.55, 0],
          ...boothPair(2.2),
          ...boothPair(5.2),
          ...cafeTable(3.6, 2.2),
          ...cafeTable(3.6, 4.9),
          ["plant", 5.6, 0.6, 0],
        ],
      },
    ],
    npcs: [
      { role: "atendente", x: 1.5, z: 8.4, r: 0, talk: "acougueiro", body: "npc_acougueiro" },
      // 22/11: Seu Beppe (o pizzaiolo, sem pizzaria desde a VS5) escolhendo carne na vitrine
      { role: "cliente", x: 4.3, z: 5.6, r: 180, body: "npc_beppe" },
    ],
  };
}

// ═══ SUPERMERCADO (26 × 20) + sala do vendedor ══════════════════════════════
function supermercado() {
  const HW = 12.6;
  const BACK = 19.4;
  const SX = -6.6; // loja | ala do vendedor e corredor do fundo
  const SZ = 6.5; // sala do vendedor | fundo
  const gondolas = [];
  for (const x of [-4.5, -1.0, 2.5, 6.0, 9.5]) for (const z of [9.2, 13.4]) gondolas.push(["gondola", x, z, 90]);
  const cases = [];
  for (const x of [-4.0, -1.3, 1.4, 4.1, 6.8, 9.5]) cases.push(["fridge_case", x, 18.92, 0]);
  return {
    level: 0,
    version: "centro-supermercado-v2",
    name: "Supermercado",
    theme: "supermercado",
    door: D(0, 0, 3.4),
    floors: [
      {
        rooms: [
          R("loja", "Loja", "tile", SX, 0, HW, BACK),
          R("fundo", "Corredor do fundo", "tile", -HW, SZ, SX, BACK),
          R("vendedor", "Imóveis e Veículos", "carpet", -HW, 0, SX, SZ),
        ],
        open: [["loja", "fundo"]],
        doors: [D(SX, 4.6, 1.2)],
        furniture: [
          // Caixas perto da entrada (o cliente paga de frente, o operador atrás). 03/12/2026 (Alex): um
          // caixa por dieta — Raposa (carne), Vampiro (sangue) e o terceiro, o banquete do Céu (deuses).
          ["checkout", 3.6, 4.0, 0, { diet: "carne" }],
          ["checkout", 7.2, 4.0, 0, { diet: "sangue" }],
          ["checkout", 10.8, 4.0, 0, { diet: "deus" }],
          ["fruit_stand", -3.6, 2.9, 0],
          ["fruit_stand", -3.6, 5.1, 0],
          ...gondolas,
          ...cases,
          ["gondola", -9.6, 10.6, 90],
          ["gondola", -9.6, 14.6, 90],
          ["fridge_case", -12.12, 10.2, -90],
          ["fridge_case", -12.12, 14.2, -90],
          ["plant", 12.0, 0.6, 0],
          // Sala do vendedor: mesa, ele sentado do lado da parede, o cliente de frente.
          ["desk", -10.4, 3.2, -90],
          ["chair", -11.2, 3.2, -90, extra("vendedor", "npc_edu")],
          ["chair", -9.55, 3.2, 90, { use: "seller" }],
          ["poster", -9.6, 0.13, 180],
          ["poster", -12.49, 3.2, -90],
          ["shelf", -12.3, 5.6, -90],
          ["plant", -7.2, 0.6, 0],
          ["armchair", -7.25, 2.0, 90],
        ],
      },
    ],
    npcs: [
      { role: "caixa", x: 3.6, z: 4.85, r: 0, talk: "caixa", body: "npc_neide" },
      { role: "caixa", x: 7.2, z: 4.85, r: 0, talk: "caixa", body: "npc_ronaldo" },
      // 03/12: o caixa dos deuses — a mesma Neide (pedido do Alex)
      { role: "caixa", x: 10.8, z: 4.85, r: 0, talk: "caixa", body: "npc_neide" },
      // 22/11: figurantes — clientes e o Kaio repondo as geladeiras
      { role: "cliente", x: -1.8, z: 4.0, r: -90, body: "npc_cliente_vampiro" },
      { role: "cliente", x: 4.25, z: 11.3, r: 90, body: "npc_cliente_raposa" },
      { role: "repositor", x: 2.75, z: 17.9, r: 180, body: "npc_kaio" },
    ],
  };
}

// ═══ UNIVERSIDADE (28 × 22) ═════════════════════════════════════════════════
function universidade() {
  const HW = 13.6;
  const BACK = 21.4;
  const HALL = 7;
  // 22/11: `npc` = um figurante sentado na 2ª fileira
  const room = (cx, rows, npc = null) => {
    const out = [
      ["blackboard", cx, BACK - 0.13, 0],
      ["lectern", cx, 19.6, 0],
    ];
    rows.forEach((z, i) => {
      out.push(...studyRow(cx - 3.2, z, "study", i === 1 ? npc : null));
      out.push(...studyRow(cx + 2.4, z));
    });
    return out;
  };
  return {
    level: 0,
    version: "centro-universidade-v1",
    name: "Universidade",
    theme: "universidade",
    door: D(0, 0, 3.0),
    floors: [
      {
        rooms: [
          R("hall", "Hall", "stone", -HW, 0, HW, HALL),
          R("salaA", "Sala de aula A", "wood", -HW, HALL, 0, BACK),
          R("salaB", "Sala de aula B", "wood", 0, HALL, HW, BACK),
        ],
        doors: [D(-6.8, HALL, 1.4), D(6.8, HALL, 1.4)],
        furniture: [
          ["reception", -9.0, 4.4, 0],
          ["sofa3", 13.07, 3.5, 90],
          ["plant", -13.0, 0.6, 0],
          ["plant", 13.0, 0.6, 0],
          ["poster", -4.0, HALL - 0.11, 0],
          ["poster", 4.0, HALL - 0.11, 0],
          ...room(-6.8, [9.0, 11.6, 14.2, 16.8], extra("universitaria", "npc_universitaria")),
          ...room(6.8, [9.6, 12.2, 14.8], extra("universitario", "npc_universitario")),
          ["bookcase", 13.18, 17.0, 90],
        ],
      },
    ],
    npcs: [
      { role: "secretaria", x: -9.0, z: 5.25, r: 0, talk: "secretaria", body: "npc_rosalia" },
      { role: "professor", x: -5.6, z: 19.9, r: 0, talk: "professor", body: "npc_quirino" },
    ],
  };
}

// ═══ BIBLIOTECA (14 × 16) ═══════════════════════════════════════════════════
function biblioteca() {
  const HW = 6.6;
  const BACK = 15.4;
  const shelves = [];
  for (const z of [5.5, 7.4, 9.3, 11.2, 13.1]) shelves.push(["bookcase", -6.31, z, -90]);
  for (const z of [1.8, 3.7, 5.6, 7.5, 9.4, 11.3, 13.2]) shelves.push(["bookcase", 6.31, z, 90]);
  for (const x of [-3.8, -1.9, 0, 1.9, 3.8]) shelves.push(["bookcase", x, BACK - 0.29, 0]);
  return {
    level: 0,
    version: "centro-biblioteca-v1",
    name: "Biblioteca",
    theme: "biblioteca",
    door: D(0, 0, 2.0),
    floors: [
      {
        rooms: [R("salao", "Salão de leitura", "carpet", -HW, 0, HW, BACK)],
        furniture: [
          ["reception", -4.2, 2.6, 0],
          ...shelves,
          ...readingTable(-2.2, 7.6, extra("leitor", "npc_leitor")),
          ...readingTable(2.2, 7.6),
          ...readingTable(-2.2, 11.4),
          ...readingTable(2.2, 11.4),
          ["lamp", -0.9, 5.2, 0],
          ["lamp", 0.9, 13.6, 0],
          ["plant", -6.0, 0.6, 0],
        ],
      },
    ],
    // lore v2 C3: a bibliotecária guarda o livro do Ninho (cap. 5, para quem não entra nas Matas)
    npcs: [{ role: "bibliotecaria", x: -4.2, z: 3.45, r: 0, talk: "bibliotecaria", body: "npc_salvia" }],
  };
}

// ═══ ESCOLA (16 × 16) ═══════════════════════════════════════════════════════
function escola() {
  const HW = 7.6;
  const BACK = 15.4;
  const HALL = 5;
  const desks = [];
  // 22/11: dois alunos sentados (a aluna raposa na frente, o aluno vampiro no meio)
  const kids = { "-4.6,7": extra("aluna", "npc_aluna"), "4.6,9.6": extra("aluno", "npc_aluno") };
  for (const x of [-4.6, 0, 4.6]) for (const z of [7.0, 9.6, 12.2]) desks.push(...schoolDesk(x, z, kids[`${x},${z}`] || null));
  return {
    level: 0,
    version: "centro-escola-v1",
    name: "Escola",
    theme: "escola",
    door: D(0, 0, 2.0),
    floors: [
      {
        rooms: [R("entrada", "Entrada", "tile", -HW, 0, HW, HALL), R("sala", "Sala de aula", "wood", -HW, HALL, HW, BACK)],
        doors: [D(0, HALL, 1.4)],
        furniture: [
          ["lockers", -7.27, 1.6, -90],
          ["lockers", -7.27, 3.2, -90],
          ["lockers", 7.27, 1.6, 90],
          ["lockers", 7.27, 3.2, 90],
          ["poster", -3.5, HALL - 0.11, 0],
          ["poster", 3.5, HALL - 0.11, 0],
          ["blackboard", 0, BACK - 0.13, 0],
          ["desk", 3.2, 13.95, 0],
          ...desks,
          ["bookcase", -7.39, 13.6, -90],
          ["plant", 7.0, 5.6, 0],
        ],
      },
    ],
    npcs: [{ role: "professora", x: -1.9, z: 14.3, r: 0, talk: "professora" }],
  };
}

// ═══ ACADEMIA (20 × 16) ═════════════════════════════════════════════════════
function academia() {
  const HW = 9.6;
  const BACK = 15.4;
  return {
    level: 0,
    version: "centro-academia-v1",
    name: "Academia",
    theme: "academia",
    door: D(0, 0, 2.8),
    floors: [
      {
        rooms: [R("salao", "Academia", "rubber", -HW, 0, HW, BACK)],
        furniture: [
          ["reception", -6.5, 3.0, 0],
          ["lockers", -9.27, 6.2, -90],
          ["lockers", -9.27, 7.7, -90],
          // Esteiras viradas para o fundo; quem corre fica em cima.
          ["treadmill", 4.2, 13.8, 180],
          ["treadmill", 5.7, 13.8, 180],
          ["treadmill", 7.2, 13.8, 180],
          ["treadmill", 8.7, 13.8, 180],
          ["squat_rack", -7.6, 13.9, 0],
          ["squat_rack", -4.6, 13.9, 0],
          ["punching_bag", -8.5, 10.4, -90],
          ["punching_bag", -6.8, 10.4, -90],
          ["plyo_box", -1.6, 9.4, 0],
          ["plyo_box", 0.2, 9.4, 0],
          ["gym_mat", 1.6, 6.6, 0],
          ["gym_mat", 3.1, 6.6, 0],
          ["gym_mat", 4.6, 6.6, 0],
          ["kettlebells", 6.9, 6.6, 0],
          ["dumbbell_rack", 9.0, 9.6, 90],
          ["mirror", 9.49, 9.6, 90],
          ["weight_bench", 7.6, 9.6, 90],
          ["plant", 9.0, 0.6, 0],
          ["plant", -2.4, 0.6, 0],
        ],
      },
    ],
    npcs: [
      { role: "recepcionista", x: -6.5, z: 3.85, r: 0, talk: "recepcionista", body: "npc_cida" },
      { role: "personal", x: -2.8, z: 12.2, r: 0, talk: "personal", body: "npc_juca" },
      // 22/11: figurantes descansando entre os aparelhos
      { role: "aluno_academia", x: -4.0, z: 6.8, r: 0, body: "npc_academia_raposa" },
      { role: "aluno_academia", x: 2.6, z: 11.0, r: 0, body: "npc_academia_vampira" },
    ],
  };
}

// ═══ IGREJA (16 × 24) ═══════════════════════════════════════════════════════
function igreja() {
  const HW = 7.6;
  const BACK = 23.4;
  const pews = [];
  // 22/11: um fiel sentado no 3º banco da esquerda (o assento da ponta é dele)
  for (const z of [4.0, 5.75, 7.5, 9.25, 11.0, 12.75, 14.5]) for (const x of [-5.25, -2.45, 2.45, 5.25]) pews.push(["pew", x, z, 180, ...(x === -2.45 && z === 7.5 ? [extra("fiel", "npc_fiel_vampiro")] : [])]);
  return {
    level: 0,
    version: "centro-igreja-v1",
    name: "Igreja",
    theme: "igreja",
    door: D(0, 0, 2.0),
    floors: [
      {
        rooms: [R("nave", "Nave", "stone", -HW, 0, HW, BACK)],
        furniture: [
          ["rug", 0, 9.6, 0, { w: 1.4, d: 16.4 }],
          ...pews,
          ["altar", 0, 19.8, 0],
          ["cross", 0, BACK - 0.14, 0],
          ["candles", -1.6, 19.8, 0],
          ["candles", 1.6, 19.8, 0],
          ["lectern", -2.8, 18.6, 0],
          ["plant", -3.6, 21.6, 0],
          ["plant", 3.6, 21.6, 0],
          ["piano", 7.2, 20.6, 90],
        ],
      },
    ],
    npcs: [{ role: "padre", x: 0, z: 20.95, r: 0, talk: "padre", body: "npc_anselmo" }],
  };
}

// ═══ DELEGACIA (16 × 16) — recepção, corredor e duas celas ══════════════════
function delegacia() {
  const HW = 7.6;
  const BACK = 15.4;
  const LOBBY = 7;
  const HALLZ = 10;
  return {
    level: 0,
    version: "centro-delegacia-v1",
    name: "Delegacia",
    theme: "delegacia",
    door: D(0, 0, 2.0),
    floors: [
      {
        rooms: [
          R("recepcao", "Recepção", "tile", -HW, 0, HW, LOBBY),
          R("corredor", "Corredor", "tile", -HW, LOBBY, HW, HALLZ),
          R("cela1", "Cela 1", "stone", -HW, HALLZ, -2.6, BACK, { cell: true }),
          R("cela2", "Cela 2", "stone", -2.6, HALLZ, 2.4, BACK, { cell: true }),
          R("arquivo", "Arquivo", "tile", 2.4, HALLZ, HW, BACK),
        ],
        // As celas não têm parede para o corredor: a grade (sólida) fecha.
        open: [["corredor", "cela1"], ["corredor", "cela2"]],
        doors: [D(-4.0, LOBBY, 1.4), D(5.0, HALLZ, 1.1)],
        furniture: [
          ["reception", 0, 4.8, 0, { use: "police" }],
          ["chair", -7.27, 1.5, -90],
          ["chair", -7.27, 2.2, -90],
          ["chair", -7.27, 2.9, -90],
          ["desk", 5.6, 2.6, -90],
          ["chair", 6.4, 2.6, -90, extra("policial", "npc_nara")],
          ["flag", 6.9, 6.3, 0],
          ["plant", -6.9, 6.3, 0],
          ["bars", -5.1, HALLZ, 0, { w: 5.0 }],
          ["bars", -0.1, HALLZ, 0, { w: 5.0 }],
          ["cot", -6.9, 14.35, 0],
          ["toilet", -3.3, 14.99, 0],
          ["cot", -1.9, 14.35, 0],
          ["toilet", 1.6, 14.99, 0],
          ["cabinet", 4.0, 15.07, 0],
          ["cabinet", 5.2, 15.07, 0],
          ["shelf", 7.34, 12.6, 90],
          ["lockers", -7.27, 8.5, -90],
        ],
      },
    ],
    npcs: [
      { role: "delegado", x: 0, z: 5.65, r: 0, talk: "delegado", body: "npc_bento" },
      // 22/11: o Soldado Tito de guarda na recepção
      { role: "policial", x: -5.2, z: 5.6, r: 0, body: "npc_tito" },
    ],
  };
}

// Oficinas de 9,5 × 13 m: corredor central contínuo da entrada aos balcões.
// O javali Mestre de Armas permanece personagem planejado; não há asset dele
// nesta entrega. Os atendentes usam corpos não humanos já presentes no jogo.
function forja() {
  return {
    level: 0,
    version: "centro-forja-v1",
    name: "Forja de Lúmen",
    theme: "forja",
    door: D(0, 0, 2.2),
    floors: [{
      rooms: [R("oficina", "Oficina", "stone", -4.35, 0, 4.35, 12.4)],
      furniture: [
        ["forge_anvil", -1.7, 6.3, 0],
        ["refining_bench", 2.9, 6.9, 90],
        ["forge_furnace", 0, 11.2, 0],
        ["shelf", -3.92, 9.4, -90],
        ["cabinet", 3.7, 10.6, 0],
        ["weapon_rack", -3.8, 3.0, -90],
        ["lamp", -3.8, 0.65, 0],
        ["lamp", 3.8, 0.65, 0],
      ],
    }],
    // lore v2 C3 (cap. 4, "Ferro"): o Forjador fala (só ambiente)
    npcs: [{ role: "forjador", x: -1.7, z: 7.9, r: 0, talk: "forjador", body: "npc_tiburcio" }],
  };
}

function arsenal() {
  return {
    level: 0,
    version: "centro-arsenal-v2",
    name: "Arsenal de Lúmen",
    theme: "arsenal",
    door: D(0, 0, 2.2),
    floors: [{
      rooms: [R("vitrine", "Arsenal", "wood", -4.35, 0, 4.35, 12.4)],
      furniture: [
        // dois balcões (mm3d-66): armas à esquerda de quem entra, proteções à direita
        ["weapons_counter", -1.9, 8.7, 0],
        ["armory_counter", 1.9, 8.7, 0],
        ["weapon_rack", -3.7, 3.4, -90],
        ["weapon_rack", 3.7, 3.4, 90],
        ["weapon_rack", -3.7, 6.7, -90],
        ["weapon_rack", 3.7, 6.7, 90],
        ["cabinet", -2.7, 11.75, 0],
        ["cabinet", 2.7, 11.75, 0],
        ["rug", 0, 4.4, 0, { w: 1.9, d: 5.8 }],
        ["lamp", -3.8, 0.65, 0],
        ["lamp", 3.8, 0.65, 0],
      ],
    }],
    // lore v2 C3: um NPC só fala, o Armeiro (a fala muda pela classe de quem ouve; 07-falas §0.2)
    npcs: [{ role: "armeiro", x: -1.9, z: 10.2, r: 0, talk: "armeiro", body: "npc_davi" }, { role: "armeira", x: 1.9, z: 10.2, r: 0, talk: "armeira", body: "npc_dora" }],
  };
}

// B12 — LABORATÓRIO DE CRIOGENIA (pedido do Alex, 08/11; refeito em 02/12/2026): à esquerda as
// cápsulas de gelo e o console do FREEZER (congelar/descongelar); no fundo o balcão da criogenista
// (conversa); à direita o tanque de fragmentos ("Usar fragmentos") e a máquina da MISTURA.
function criolab() {
  return {
    level: 0,
    version: "centro-criolab-v3",
    name: "Laboratório de Criogenia",
    theme: "criolab",
    door: D(0, 0, 2.2),
    floors: [{
      rooms: [R("lab", "Laboratório", "tile", -6.85, 0, 6.85, 12.4)],
      furniture: [
        ["cryo_pod", -6.3, 2.6, -90],
        ["cryo_pod", -6.3, 4.4, -90],
        ["cryo_pod", -6.3, 6.2, -90],
        ["cryo_pod", -6.3, 8.0, -90],
        ["cryo_console", -4.0, 11.4, 0],
        ["lab_counter", 0, 9.6, 0],
        // 03/12/2026: o balcão do Doutor (vende Tickets de Faísca por Gold), à direita do da Nívea
        ["lab_counter", 2.9, 9.6, 0, { w: 1.6, use: "tickets" }],
        ["frag_tank", 6.3, 3.6, 90],
        ["mix_station", 5.95, 7.6, 90],
        ["cryo_pod", 4.2, 11.75, 0],
        ["lamp", -3.8, 0.65, 0],
        ["lamp", 3.8, 0.65, 0],
      ],
    }],
    npcs: [
      { role: "criogenista", x: 0, z: 10.9, r: 0, talk: "nivea", body: "npc_nivea" },
      // 22/11: o assistente do laboratório, ao lado da Nívea; 03/12: é o DOUTOR, que vende os Tickets de Faísca
      { role: "doutor", x: 2.9, z: 10.7, r: 0, talk: "doutor", body: "npc_criogenista" },
    ],
  };
}

const PLANS = { pizzaria, hamburgueria, supermercado, universidade, biblioteca, escola, academia, igreja, delegacia, forja, arsenal, criolab };

const CENTER_INTERIORS = Object.freeze(Object.fromEntries(Object.entries(PLANS).map(([id, f]) => [id, Object.freeze(buildInterior(f()))])));

// Celas da delegacia (mm3d-37f): a cama de quem está preso.
const JAIL_BEDS = Object.freeze(CENTER_INTERIORS.delegacia.beds.map((b) => b.id));

module.exports = { CENTER_INTERIORS, JAIL_BEDS, PLANS };
