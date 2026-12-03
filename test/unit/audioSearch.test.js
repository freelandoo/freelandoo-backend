const test = require("node:test");
const assert = require("node:assert");
const s = require("../../src/utils/audioSearch");

const rows = [
  { id_audio_track: "1", title: "Boleto de Janeiro", theme: "ano-novo", genre: "sertanejo", tags: ["boleto", "ipva", "sem dinheiro"], lyrics: "Boleto de janeiro não perdoa / IPVA, IPTU e fatura" },
  { id_audio_track: "2", title: "Tio do Pavê", theme: "natal", genre: "rock", tags: ["tio do pave", "piada sem graca", "familia"], lyrics: "Lá vem o tio do pavê" },
  { id_audio_track: "3", title: "Mensagem de Ex", theme: "ano-novo", genre: "sertanejo", tags: ["ex", "saudade", "recaida"], lyrics: "Mensagem de ex na virada" },
  { id_audio_track: "4", title: "Pix de Presente", theme: "natal", genre: "piseiro", tags: ["pix", "dinheiro", "presente"], lyrics: "Manda um pix de presente" },
  { id_audio_track: "5", title: "Sem Uva Passa", theme: "natal", genre: "funk", tags: ["uva passa", "ceia"], lyrics: "Sem uva passa, tira do prato" },
];
const idx = rows.map(s.buildEntry);
const titles = (r) => r.map((t) => t.title);

test("3 letras já acham pelo começo da palavra", () => {
  assert.equal(s.search(idx, "bol").tracks[0].title, "Boleto de Janeiro");
});

test("sem acento e sem caixa", () => {
  assert.equal(s.search(idx, "PAVE").tracks[0].title, "Tio do Pavê");
});

test("erro de digitação", () => {
  assert.equal(s.search(idx, "boleo").tracks[0].title, "Boleto de Janeiro");
});

test("acha pela letra da música", () => {
  assert.ok(titles(s.search(idx, "iptu").tracks).includes("Boleto de Janeiro"));
});

test("sinônimo vai para relacionadas", () => {
  const r = s.search(idx, "grana");
  assert.deepEqual(r.tracks, []);
  assert.ok(titles(r.related).includes("Pix de Presente"));
});

test("palavra do dicionário não vira erro de digitação (grana ≠ graça, funk ≠ punk)", () => {
  assert.ok(!titles(s.search(idx, "grana").tracks).includes("Tio do Pavê"));
});

test("traição sem música própria mostra as de ex como relacionadas", () => {
  assert.ok(titles(s.search(idx, "traição").related).includes("Mensagem de Ex"));
});

test("várias palavras: todas precisam casar", () => {
  const r = s.search(idx, "natal funk");
  assert.deepEqual(titles(r.tracks), ["Sem Uva Passa"]);
});

test("relacionadas não repetem as exatas", () => {
  const r = s.search(idx, "ceia");
  const ids = new Set(r.tracks.map((t) => t.id_audio_track));
  assert.ok(r.related.every((t) => !ids.has(t.id_audio_track)));
});
