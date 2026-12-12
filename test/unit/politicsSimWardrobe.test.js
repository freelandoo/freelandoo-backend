// test/unit/politicsSimWardrobe.test.js — Simulador RPG, fatia A8: guarda-roupa (módulo puro).
const test = require("node:test");
const assert = require("node:assert");
const W = require("../../src/politics/simulator/wardrobe");
const ASSETS = require("../../src/politics/simulator/wardrobeAssets.json");

test("catálogo: só peça publicada (com GLB e sha256) + acessórios em código; cabeça fora da venda", () => {
  const keys = W.CATALOG.map((i) => i.key);
  for (const k of ["cabeca_curto", "tronco_social", "calca_jeans", "tenis_casual"]) assert.ok(keys.includes(k), k);
  // A9 completa: as 30 peças publicadas entram (peça fora do JSON não entra: ver o teste do buildCatalog)
  assert.strictEqual(keys.filter((k) => ASSETS.pieces[k]).length, 30, "as 30 peças publicadas aparecem");
  for (const i of W.CATALOG) {
    assert.ok(W.SLOTS.includes(i.slot) && W.STYLES.includes(i.style), i.key);
    assert.ok(Number.isSafeInteger(i.price_cents) && i.price_cents >= 0);
    assert.strictEqual(i.label_key, `sim3dWrItem_${i.key}`);
    if (i.slot === "acessorio") { assert.strictEqual(i.glb_url, null); assert.ok(i.variant && i.color); continue; }
    assert.match(i.glb_url, /^\/simulador-3d\/avatar\/[a-z]+-[a-z]+-[0-9a-f]{8}\.glb$/);
    assert.match(i.glb_hash, /^[0-9a-f]{64}$/);
    assert.ok(i.glb_url.includes(i.glb_hash.slice(0, 8)), "nome do arquivo leva o hash");
    assert.match(i.thumb_url, /\.webp$/);
  }
  assert.ok(W.CATALOG.filter((i) => i.slot === "cabeca").every((i) => !i.for_sale && i.price_cents === 0));
  assert.ok(W.CATALOG.filter((i) => i.slot !== "cabeca").every((i) => i.for_sale));
  // a lista inteira (30 peças da A9) tem estilo e preço; as sementes são de graça
  assert.strictEqual(W.LIST.length, 30);
  assert.strictEqual(new Set(W.LIST.map((r) => `${r[0]}_${r[1]}`)).size, 30);
  for (const k of Object.values(W.DEFAULT_EQUIPPED).filter(Boolean)) assert.strictEqual(W.ITEM_BY_KEY[k].price_cents, 0, k);
});

test("buildCatalog: peça nova no JSON entra sozinha; chave do protótipo não vira peça", () => {
  const a = { ...ASSETS, pieces: { ...ASSETS.pieces, tronco_terno: { file: "tronco-terno-abcdef12.glb", sha256: "ab".repeat(32), thumb: null } } };
  const c = W.buildCatalog(a);
  const t = c.find((i) => i.key === "tronco_terno");
  assert.ok(t && t.price_cents === 2_200_000 && t.tier === "premium" && t.style === "executivo" && t.thumb_url === null);
  assert.strictEqual(W.itemOf("constructor"), null);
  assert.strictEqual(W.itemOf("__proto__"), null);
  assert.ok(!W.buildCatalog({ base_url: "/x/", pieces: Object.create({ tronco_polo: { file: "p.glb" } }) }).some((i) => i.key === "tronco_polo"));
});

test("posse: grátis + compradas que existem; equipado inválido volta ao padrão", () => {
  const owned = W.ownedSet(["acessorio_oculos", "peca_que_sumiu"]);
  assert.ok(owned.has("tronco_social") && owned.has("acessorio_oculos") && !owned.has("peca_que_sumiu") && !owned.has("acessorio_relogio_ouro"));
  const eq = W.sanitizeEquipped({ cabeca: "tronco_social", tronco: "x", acessorio: "acessorio_relogio_ouro", calca: "calca_jeans" }, owned);
  assert.deepStrictEqual(eq, { cabeca: "cabeca_curto", tronco: "tronco_social", calca: "calca_jeans", tenis: "tenis_casual", acessorio: null });
  assert.deepStrictEqual(W.sanitizeEquipped(null, owned), { ...W.DEFAULT_EQUIPPED });
  assert.strictEqual(W.sanitizeEquipped({ acessorio: "acessorio_oculos" }, owned).acessorio, "acessorio_oculos");
});

test("vestir: slot obrigatório não esvazia, peça de outro slot e não possuída recusam", () => {
  const owned = W.ownedSet([]);
  assert.strictEqual(W.validateEquip({ slot: "tronco", item: null }, owned).code, "slot_obrigatorio");
  assert.deepStrictEqual(W.validateEquip({ slot: "acessorio", item: null }, owned), { slot: "acessorio", item: null });
  assert.strictEqual(W.validateEquip({ slot: "tronco", item: "calca_jeans" }, owned).code, "slot_invalido");
  assert.strictEqual(W.validateEquip({ slot: "chapeu", item: "calca_jeans" }, owned).code, "slot_invalido");
  assert.strictEqual(W.validateEquip({ slot: "acessorio", item: "acessorio_oculos" }, owned).statusCode, 409);
  assert.strictEqual(W.validateEquip({ slot: "acessorio", item: "nada" }, owned).code, "item_desconhecido");
  assert.strictEqual(W.validateEquip({ slot: "calca", item: "calca_jeans", preco: 0 }, owned).code, "campo_desconhecido");
  assert.deepStrictEqual(W.validateEquip({ slot: "calca", item: "calca_jeans" }, owned), { slot: "calca", item: "calca_jeans" });
});

test("aparência: só pele e cor do cabelo, opção da lista, parcial", () => {
  assert.deepStrictEqual(W.validateAppearance({ skin: "pele_6" }), { patch: { skin: "pele_6" } });
  assert.strictEqual(W.validateAppearance({ skin: "verde" }).code, "aparencia_invalida");
  assert.strictEqual(W.validateAppearance({ beard: "cheia" }).code, "campo_desconhecido");
  assert.strictEqual(W.validateAppearance({}).code, "aparencia_vazia");
  assert.strictEqual(W.validateAppearance([]).code, "corpo_invalido");
  assert.deepStrictEqual(W.sanitizeAppearance({ skin: "pele_1", hair_color: "azul" }), { skin: "pele_1", hair_color: "castanho" });
});

test("view: esqueleto, prefixo do material da pele e nota de só aparência", () => {
  const owned = W.ownedSet([]);
  const v = W.wardrobeView({ owned, equipped: { ...W.DEFAULT_EQUIPPED }, appearance: { ...W.DEFAULT_APPEARANCE }, balance_cents: 123 });
  assert.match(v.skeleton.glb_url, /^\/simulador-3d\/avatar\/esqueleto-idle-[0-9a-f]{8}\.glb$/);
  assert.deepStrictEqual(v.skeleton.clips, ["idle"]);
  assert.strictEqual(v.rig.skin_material_prefix, "sim3d_pele");
  assert.strictEqual(v.balance_cents, 123);
  assert.strictEqual(v.items.length, W.CATALOG.length);
  assert.ok(v.items.find((i) => i.key === "tronco_social").owned && !v.items.find((i) => i.key === "acessorio_oculos").owned);
  assert.deepStrictEqual(Object.keys(v.appearance_options), ["skin", "hair_color"]);
});
