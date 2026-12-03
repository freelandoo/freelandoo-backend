const { test } = require("node:test");
const assert = require("node:assert/strict");
const {
  normalizeProductUrl,
  storeLabelFromUrl,
  extractProductMeta,
  parsePriceCents,
  mercadoLivreItemId,
} = require("../../src/utils/productLink");

test("normalizeProductUrl: completa https, recusa lixo e credencial", () => {
  assert.equal(normalizeProductUrl("loja.com.br/p/1").url, "https://loja.com.br/p/1");
  assert.equal(normalizeProductUrl(" https://a.com/x#frag ").url, "https://a.com/x");
  assert.ok(normalizeProductUrl("").error);
  assert.ok(normalizeProductUrl("javascript:alert(1)").error);
  assert.ok(normalizeProductUrl("ftp://a.com/x").error);
  assert.ok(normalizeProductUrl("https://user:pw@a.com/").error);
  assert.ok(normalizeProductUrl("https://localhost/").error);
});

test("storeLabelFromUrl: lojas e encurtadores conhecidos", () => {
  assert.equal(storeLabelFromUrl("https://www.amazon.com.br/dp/B0"), "Amazon");
  assert.equal(storeLabelFromUrl("https://amzn.to/abc"), "Amazon");
  assert.equal(storeLabelFromUrl("https://produto.mercadolivre.com.br/MLB-1"), "Mercado Livre");
  assert.equal(storeLabelFromUrl("https://meli.la/xyz"), "Mercado Livre");
  assert.equal(storeLabelFromUrl("https://s.shopee.com.br/1"), "Shopee");
  assert.equal(storeLabelFromUrl("https://www.lojinha.com.br/p"), "lojinha.com.br");
});

test("parsePriceCents: formatos brasileiro e internacional", () => {
  assert.equal(parsePriceCents("1.299,90"), 129990);
  assert.equal(parsePriceCents("R$ 1.299,90"), 129990);
  assert.equal(parsePriceCents("1299.90"), 129990);
  assert.equal(parsePriceCents("1,299.90"), 129990);
  assert.equal(parsePriceCents("99,9"), 9990);
  assert.equal(parsePriceCents("1.299"), 129900);
  assert.equal(parsePriceCents(49.9), 4990);
  assert.equal(parsePriceCents("0"), null);
  assert.equal(parsePriceCents("grátis"), null);
});

test("extractProductMeta: JSON-LD Product vence o Open Graph", () => {
  const html = `<html><head>
    <title>Título da página</title>
    <meta property="og:title" content="OG título">
    <meta property="og:image" content="/img/og.jpg">
    <script type="application/ld+json">{"@context":"https://schema.org","@graph":[
      {"@type":"BreadcrumbList"},
      {"@type":"Product","name":"Tênis Corrida &amp; Trilha","description":"<p>Leve</p>",
       "image":["https://cdn.loja.com/t.jpg"],
       "offers":{"@type":"Offer","price":"349.90","priceCurrency":"BRL"}}]}</script>
  </head></html>`;
  const m = extractProductMeta(html, "https://loja.com/p/1");
  assert.equal(m.name, "Tênis Corrida & Trilha");
  assert.equal(m.description, "Leve");
  assert.equal(m.image_url, "https://cdn.loja.com/t.jpg");
  assert.equal(m.price_cents, 34990);
});

test("extractProductMeta: só Open Graph e meta de preço, foto relativa", () => {
  const html = `<meta content="Fone Bluetooth" property="og:title">
    <meta property="og:description" content="Bateria de 30h">
    <meta property="og:image" content="/fotos/fone.webp">
    <meta property="product:price:amount" content="199,00">
    <meta property="product:price:currency" content="BRL">`;
  const m = extractProductMeta(html, "https://loja.com.br/fone");
  assert.equal(m.name, "Fone Bluetooth");
  assert.equal(m.description, "Bateria de 30h");
  assert.equal(m.image_url, "https://loja.com.br/fotos/fone.webp");
  assert.equal(m.price_cents, 19900);
});

test("extractProductMeta: preço em outra moeda não entra; AggregateOffer usa lowPrice", () => {
  const usd = `<script type="application/ld+json">{"@type":"Product","name":"X","offers":{"price":"10","priceCurrency":"USD"}}</script>`;
  assert.equal(extractProductMeta(usd, "https://a.com").price_cents, null);
  const agg = `<script type="application/ld+json">[{"@type":["Product"],"name":"Y","offers":{"@type":"AggregateOffer","lowPrice":89.5,"priceCurrency":"BRL"}}]</script>`;
  assert.equal(extractProductMeta(agg, "https://a.com").price_cents, 8950);
});

test("extractProductMeta: página sem nada útil devolve nulos, JSON quebrado não derruba", () => {
  const m = extractProductMeta(`<script type="application/ld+json">{quebrado</script><p>oi</p>`, "https://a.com");
  assert.deepEqual(m, { name: null, description: null, image_url: null, price_cents: null });
});

test("mercadoLivreItemId", () => {
  assert.equal(mercadoLivreItemId("https://produto.mercadolivre.com.br/MLB-1234567890-tenis-_JM"), "MLB1234567890");
  assert.equal(mercadoLivreItemId("https://www.mercadolivre.com.br/p/MLB19876543"), "MLB19876543");
  assert.equal(mercadoLivreItemId("https://amazon.com.br/dp/B0"), null);
});
