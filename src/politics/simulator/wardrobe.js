// src/politics/simulator/wardrobe.js — Simulador RPG, fatia A8: guarda-roupa (puro).
//
// O personagem = esqueleto (mixamorig, clipe `idle`) + 1 GLB por parte, ligados pelo nome do osso.
// Slots: `cabeca` (aparência: rosto, cabelo e barba; não está à venda), `tronco` (com braços e mãos),
// `calca` (sem pé), `tenis` (é o pé) e `acessorio` (opcional, desenhado em código no front).
// Só aparência: nenhuma peça mexe em nota, caixa, voto, empresas, ranking ou atributos. Preço fixo,
// sem sorteio nem caixa aleatória; compra só com o patrimônio pessoal legítimo (carteira da A9 antiga).
//
// As peças com GLB vêm de `wardrobeAssets.json` (gerado pelo pipeline do personagem, com sha256 e
// miniatura). Peça da lista sem arquivo publicado não aparece. O tom de pele é o `baseColorFactor`
// do material cujo nome começa com `pele_material_prefixo`.

const ASSETS = require("./wardrobeAssets.json");

const SLOTS = Object.freeze(["cabeca", "tronco", "calca", "tenis", "acessorio"]);
const REQUIRED_SLOTS = Object.freeze(["cabeca", "tronco", "calca", "tenis"]);
const STYLES = Object.freeze(["casual", "social", "esportivo", "executivo"]);

// [slot, nome, estilo, rótulo pt, preço em reais (virtuais)]. A cabeça é aparência (preço 0, fora da venda).
const LIST = Object.freeze([
  ["cabeca", "curto", "social", "Cabelo curto", 0], ["cabeca", "raspado", "esportivo", "Raspado", 0],
  ["cabeca", "blackpower", "casual", "Black power", 0], ["cabeca", "cacheado", "casual", "Cacheado", 0],
  ["cabeca", "rabo", "casual", "Rabo de cavalo", 0], ["cabeca", "coque", "casual", "Coque", 0],
  ["cabeca", "franja", "casual", "Franja", 0], ["cabeca", "barba", "social", "Barba cheia", 0],
  ["cabeca", "grisalho", "executivo", "Grisalho", 0], ["cabeca", "calvo", "social", "Calvo", 0],
  ["tronco", "social", "executivo", "Camisa social", 0], ["tronco", "camiseta", "casual", "Camiseta", 400],
  ["tronco", "regata", "esportivo", "Regata", 350], ["tronco", "polo", "social", "Camisa polo", 900],
  ["tronco", "time", "esportivo", "Camisa de time", 1_200], ["tronco", "moletom", "casual", "Moletom", 1_500],
  ["tronco", "jaqueta", "casual", "Jaqueta", 3_800], ["tronco", "terno", "executivo", "Terno completo", 22_000],
  ["calca", "jeans", "casual", "Jeans", 0], ["calca", "bermuda", "casual", "Bermuda", 300],
  ["calca", "jogger", "esportivo", "Jogger", 600], ["calca", "chino", "social", "Chino", 1_100],
  ["calca", "social", "executivo", "Calça social", 1_800], ["calca", "terno", "executivo", "Calça de terno", 9_000],
  ["tenis", "casual", "casual", "Tênis casual", 0], ["tenis", "skate", "casual", "Tênis de skate", 700],
  ["tenis", "canoalto", "casual", "Tênis cano alto", 900], ["tenis", "corrida", "esportivo", "Tênis de corrida", 1_400],
  ["tenis", "social", "executivo", "Sapato social", 2_200], ["tenis", "mocassim", "social", "Mocassim", 4_800],
]);
// Acessórios desenhados em código no front (sem GLB): `variant` diz o desenho, `color` a cor.
const CODE_ITEMS = Object.freeze([
  ["acessorio", "relogio_digital", "esportivo", "Relógio digital", 500, "relogio", "#22262c"],
  ["acessorio", "oculos", "casual", "Óculos de grau", 800, "oculos", "#2a2622"],
  ["acessorio", "oculos_sol", "esportivo", "Óculos escuros", 1_600, "oculos_sol", "#121212"],
  ["acessorio", "relogio_prata", "social", "Relógio clássico prata", 2_800, "relogio", "#c9ccd2"],
  ["acessorio", "relogio_ouro", "executivo", "Relógio dourado", 35_000, "relogio", "#d9aa48"],
]);

const APPEARANCE_OPTIONS = Object.freeze({
  skin: Object.freeze([
    { key: "pele_1", label: "Tom 1", color: "#f1d2b8" }, { key: "pele_2", label: "Tom 2", color: "#e0b393" },
    { key: "pele_3", label: "Tom 3", color: "#c99a7a" }, { key: "pele_4", label: "Tom 4", color: "#a8765a" },
    { key: "pele_5", label: "Tom 5", color: "#7d5440" }, { key: "pele_6", label: "Tom 6", color: "#5a3a2a" },
  ]),
  hair_color: Object.freeze([
    { key: "preto", label: "Preto", color: "#1e1a17" }, { key: "castanho", label: "Castanho", color: "#3a2a20" },
    { key: "castanho_claro", label: "Castanho-claro", color: "#6b4a2e" }, { key: "loiro", label: "Loiro", color: "#b8925a" },
    { key: "ruivo", label: "Ruivo", color: "#8a3e22" }, { key: "grisalho", label: "Grisalho", color: "#9a9590" },
  ]),
});
const APPEARANCE_KEYS = Object.freeze(Object.keys(APPEARANCE_OPTIONS));
const DEFAULT_APPEARANCE = Object.freeze({ skin: "pele_3", hair_color: "castanho" });
const DEFAULT_EQUIPPED = Object.freeze({ cabeca: "cabeca_curto", tronco: "tronco_social", calca: "calca_jeans", tenis: "tenis_casual", acessorio: null });

const tierOf = (cents) => (cents >= 2_000_000 ? "premium" : cents >= 500_000 ? "fino" : "basico");

/** Catálogo visível: peças da lista com GLB publicado + acessórios em código. Ordem: slot, preço, nome. */
function buildCatalog(assets = ASSETS) {
  const base = String(assets?.base_url || "");
  const pieces = assets?.pieces || {};
  const out = [];
  for (const [slot, nome, style, label, reais] of LIST) {
    const key = `${slot}_${nome}`;
    const a = Object.hasOwn(pieces, key) ? pieces[key] : null;
    if (!a) continue;
    const price_cents = reais * 100;
    out.push({ key, slot, style, label, label_key: `sim3dWrItem_${key}`, price_cents, for_sale: slot !== "cabeca",
      tier: tierOf(price_cents), glb_url: base + a.file, glb_hash: a.sha256, thumb_url: a.thumb ? base + a.thumb : null,
      color: null, variant: nome });
  }
  for (const [slot, nome, style, label, reais, variant, color] of CODE_ITEMS) {
    const key = `${slot}_${nome}`, price_cents = reais * 100;
    out.push({ key, slot, style, label, label_key: `sim3dWrItem_${key}`, price_cents, for_sale: true, tier: tierOf(price_cents),
      glb_url: null, glb_hash: null, thumb_url: null, color, variant });
  }
  const order = (x) => SLOTS.indexOf(x.slot);
  return Object.freeze(out.sort((a, b) => order(a) - order(b) || a.price_cents - b.price_cents || a.key.localeCompare(b.key)).map(Object.freeze));
}

const CATALOG = buildCatalog();
const ITEM_BY_KEY = Object.freeze(Object.fromEntries(CATALOG.map((i) => [i.key, i])));
const itemOf = (key, cat = ITEM_BY_KEY) => (typeof key === "string" && Object.hasOwn(cat, key) ? cat[key] : null);

/** Posse = peças de graça (preço 0) + as compradas que ainda existem no catálogo. */
function ownedSet(purchasedKeys = [], catalog = CATALOG) {
  const s = new Set(catalog.filter((i) => i.price_cents === 0).map((i) => i.key));
  const by = Object.fromEntries(catalog.map((i) => [i.key, i]));
  for (const k of purchasedKeys) if (Object.hasOwn(by, k)) s.add(k);
  return s;
}

/** Equipado guardado → equipado válido: peça sumida, de outro slot ou não possuída volta ao padrão do slot. */
function sanitizeEquipped(raw, owned, cat = ITEM_BY_KEY) {
  const out = {};
  for (const slot of SLOTS) {
    const k = raw && typeof raw === "object" ? raw[slot] : undefined;
    const it = itemOf(k, cat);
    out[slot] = it && it.slot === slot && owned.has(k) ? k : DEFAULT_EQUIPPED[slot];
    if (out[slot] && !itemOf(out[slot], cat)) out[slot] = null; // padrão ainda não publicado
  }
  return out;
}

function sanitizeAppearance(raw) {
  const out = {};
  for (const k of APPEARANCE_KEYS) {
    const v = raw && typeof raw === "object" ? raw[k] : undefined;
    out[k] = APPEARANCE_OPTIONS[k].some((o) => o.key === v) ? v : DEFAULT_APPEARANCE[k];
  }
  return out;
}

const fail = (error, code, statusCode = 400) => ({ error, code, statusCode });

/** PUT /me/wardrobe/equipped {slot, item|null}. */
function validateEquip(body, owned, cat = ITEM_BY_KEY) {
  if (!body || typeof body !== "object") return fail("Corpo inválido.", "corpo_invalido");
  const extra = Object.keys(body).filter((k) => !["slot", "item"].includes(k));
  if (extra.length) return fail(`Campo desconhecido: ${extra.join(", ")}.`, "campo_desconhecido");
  const { slot, item } = body;
  if (!SLOTS.includes(slot)) return fail(`slot inválido (${SLOTS.join(", ")}).`, "slot_invalido");
  if (item === null || item === undefined) {
    if (REQUIRED_SLOTS.includes(slot)) return fail("Este slot não pode ficar vazio.", "slot_obrigatorio");
    return { slot, item: null };
  }
  const it = itemOf(item, cat);
  if (!it) return fail("Peça desconhecida.", "item_desconhecido");
  if (it.slot !== slot) return fail("Peça não serve neste slot.", "slot_invalido");
  if (!owned.has(item)) return fail("Compre a peça antes de usar.", "nao_possui", 409);
  return { slot, item };
}

/** PUT /me/appearance {skin?, hair_color?} (parcial). */
function validateAppearance(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return fail("Corpo inválido.", "corpo_invalido");
  const keys = Object.keys(body);
  if (!keys.length) return fail("Nada para mudar.", "aparencia_vazia");
  const extra = keys.filter((k) => !APPEARANCE_KEYS.includes(k));
  if (extra.length) return fail(`Campo desconhecido: ${extra.join(", ")} (rosto, cabelo e barba vêm da peça da cabeça).`, "campo_desconhecido");
  for (const k of keys) if (!APPEARANCE_OPTIONS[k].some((o) => o.key === body[k])) return fail(`Opção inválida em ${k}.`, "aparencia_invalida");
  return { patch: Object.fromEntries(keys.map((k) => [k, body[k]])) };
}

/** Resposta de GET /me/wardrobe. */
function wardrobeView({ owned, equipped, appearance, balance_cents }, assets = ASSETS, catalog = CATALOG) {
  const base = String(assets?.base_url || "");
  return {
    balance_cents: balance_cents ?? null,
    slots: SLOTS, required_slots: REQUIRED_SLOTS, styles: STYLES,
    skeleton: assets?.skeleton ? { glb_url: base + assets.skeleton.file, glb_hash: assets.skeleton.sha256, clips: assets.skeleton.clips || [] } : null,
    rig: { bones: assets?.esqueleto || null, height_m: assets?.altura_m ?? null, forward: assets?.frente || null,
      skin_material_prefix: assets?.pele_material_prefixo || null },
    items: catalog.map((i) => ({ ...i, owned: owned.has(i.key) })),
    equipped, appearance, appearance_options: APPEARANCE_OPTIONS,
    note: "Só aparência: roupa não mexe em nota, caixa, voto, empresas, ranking nem atributos. Compra só com o patrimônio pessoal legítimo, preço fixo, sem sorteio.",
  };
}

module.exports = {
  SLOTS, REQUIRED_SLOTS, STYLES, LIST, CODE_ITEMS, APPEARANCE_OPTIONS, APPEARANCE_KEYS, DEFAULT_APPEARANCE, DEFAULT_EQUIPPED,
  CATALOG, ITEM_BY_KEY, buildCatalog, itemOf, ownedSet, sanitizeEquipped, sanitizeAppearance, validateEquip, validateAppearance,
  wardrobeView, tierOf,
};
