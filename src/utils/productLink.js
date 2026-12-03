// src/utils/productLink.js — ler um produto a partir do link de uma loja (mig 479).
//
// Funções PURAS (sem rede): quem busca a página é o ProductLinkService. Aqui só
// se lê o HTML que chegou.
//
// ═══ DE ONDE SAI CADA CAMPO, EM ORDEM ═══
//   1. JSON-LD `Product` — o que a loja publica para o Google: nome, foto,
//      preço, descrição. É o mais confiável e é o que Shopify, Nuvemshop, VTEX,
//      WooCommerce, Magalu e companhia entregam.
//   2. Open Graph / meta de produto (`og:title`, `og:image`,
//      `product:price:amount`, `itemprop="price"`).
//   3. `<title>` e `<meta name="description">`.
// Campo que nenhuma fonte trouxe volta `null`: o formulário deixa vazio para a
// pessoa preencher, e nunca inventa.

const MAX_NAME = 160;
const MAX_DESCRIPTION = 2000;
const MAX_URL = 2000;

/** Lojas conhecidas, pelo fim do host — inclusive os encurtadores de afiliado. */
const STORES = [
  ["amazon.com.br", "Amazon"],
  ["amazon.com", "Amazon"],
  ["amzn.to", "Amazon"],
  ["a.co", "Amazon"],
  ["mercadolivre.com.br", "Mercado Livre"],
  ["mercadolibre.com", "Mercado Livre"],
  ["meli.la", "Mercado Livre"],
  ["shopee.com.br", "Shopee"],
  ["shope.ee", "Shopee"],
  ["magazineluiza.com.br", "Magalu"],
  ["magalu.com", "Magalu"],
  ["divulgador.magalu.com", "Magalu"],
  ["americanas.com.br", "Americanas"],
  ["submarino.com.br", "Submarino"],
  ["shoptime.com.br", "Shoptime"],
  ["casasbahia.com.br", "Casas Bahia"],
  ["pontofrio.com.br", "Ponto"],
  ["extra.com.br", "Extra"],
  ["aliexpress.com", "AliExpress"],
  ["s.click.aliexpress.com", "AliExpress"],
  ["shein.com", "Shein"],
  ["netshoes.com.br", "Netshoes"],
  ["centauro.com.br", "Centauro"],
  ["kabum.com.br", "KaBuM!"],
  ["nike.com.br", "Nike"],
  ["adidas.com.br", "Adidas"],
  ["zattini.com.br", "Zattini"],
  ["dafiti.com.br", "Dafiti"],
  ["renner.com.br", "Renner"],
  ["riachuelo.com.br", "Riachuelo"],
  ["cea.com.br", "C&A"],
  ["leroymerlin.com.br", "Leroy Merlin"],
  ["madeiramadeira.com.br", "MadeiraMadeira"],
  ["fastshop.com.br", "Fast Shop"],
  ["carrefour.com.br", "Carrefour"],
  ["boticario.com.br", "O Boticário"],
  ["natura.com.br", "Natura"],
  ["sephora.com.br", "Sephora"],
  ["belezanaweb.com.br", "Beleza na Web"],
  ["olx.com.br", "OLX"],
  ["enjoei.com.br", "Enjoei"],
];

/**
 * Normaliza o link colado: aparas, `https://` na frente se faltar, só http(s),
 * sem usuário/senha no endereço. Devolve `{ url }` ou `{ error }`.
 */
function normalizeProductUrl(raw) {
  let s = typeof raw === "string" ? raw.trim() : "";
  if (!s) return { error: "Cole o link do produto" };
  if (s.length > MAX_URL) return { error: "Link longo demais" };
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = `https://${s}`;
  let u;
  try {
    u = new URL(s);
  } catch {
    return { error: "Link inválido" };
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return { error: "Link inválido" };
  if (u.username || u.password) return { error: "Link inválido" };
  if (!u.hostname.includes(".")) return { error: "Link inválido" };
  u.hash = "";
  return { url: u.toString() };
}

/** "Amazon", "Mercado Livre"… ou o host sem `www.` quando a loja não é conhecida. */
function storeLabelFromUrl(url) {
  let host;
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
  host = host.replace(/^www\./, "");
  for (const [suffix, label] of STORES) {
    if (host === suffix || host.endsWith(`.${suffix}`)) return label;
  }
  return host.slice(0, 60);
}

function decodeEntities(s) {
  return String(s)
    .replace(/&#(\d+);/g, (_, n) => safeChar(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => safeChar(parseInt(n, 16)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;|&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&");
}

function safeChar(code) {
  try {
    return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : "";
  } catch {
    return "";
  }
}

function cleanText(s, max) {
  if (s == null) return null;
  const t = decodeEntities(String(s))
    .replace(/<[^>]*>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return t ? t.slice(0, max) : null;
}

/**
 * Preço em CENTAVOS a partir de número ou texto: "1299.9", "1.299,90",
 * "R$ 1.299,90", 1299.9. Ambíguo ou fora de faixa → null.
 */
function parsePriceCents(v) {
  if (v == null || v === "") return null;
  if (typeof v === "number") {
    return Number.isFinite(v) && v > 0 && v < 10_000_000 ? Math.round(v * 100) : null;
  }
  let s = String(v).replace(/[^\d.,]/g, "");
  if (!s) return null;
  const lastComma = s.lastIndexOf(",");
  const lastDot = s.lastIndexOf(".");
  if (lastComma > -1 && lastDot > -1) {
    // O separador que vem por último é o decimal.
    s = lastComma > lastDot ? s.replace(/\./g, "").replace(",", ".") : s.replace(/,/g, "");
  } else if (lastComma > -1) {
    // Só vírgula: decimal se tiver 1–2 casas depois dela ("99,9"), milhar se 3.
    const tail = s.length - lastComma - 1;
    s = tail === 3 && s.indexOf(",") === lastComma ? s.replace(",", "") : s.replace(/,/g, ".");
    if ((s.match(/\./g) || []).length > 1) return null;
  } else if (lastDot > -1) {
    const tail = s.length - lastDot - 1;
    const dots = (s.match(/\./g) || []).length;
    if (dots > 1 || tail === 3) s = s.replace(/\./g, ""); // "1.299" é milhar
  }
  const n = Number(s);
  return Number.isFinite(n) && n > 0 && n < 10_000_000 ? Math.round(n * 100) : null;
}

function absoluteUrl(src, base) {
  if (!src || typeof src !== "string") return null;
  try {
    const u = new URL(decodeEntities(src.trim()), base);
    if (u.protocol !== "https:" && u.protocol !== "http:") return null;
    const out = u.toString();
    return out.length <= MAX_URL ? out : null;
  } catch {
    return null;
  }
}

// ─── JSON-LD ─────────────────────────────────────────────────────────────────

function typeIs(node, name) {
  const t = node && node["@type"];
  if (Array.isArray(t)) return t.some((x) => String(x).toLowerCase() === name);
  return typeof t === "string" && t.toLowerCase() === name;
}

/** Acha o primeiro nó `Product` (ou `ProductGroup`) em qualquer profundidade. */
function findProductNode(node, depth = 0) {
  if (!node || typeof node !== "object" || depth > 6) return null;
  if (Array.isArray(node)) {
    for (const n of node) {
      const hit = findProductNode(n, depth + 1);
      if (hit) return hit;
    }
    return null;
  }
  if (typeIs(node, "product") || typeIs(node, "productgroup")) return node;
  for (const key of ["@graph", "mainEntity", "itemListElement", "item"]) {
    if (node[key]) {
      const hit = findProductNode(node[key], depth + 1);
      if (hit) return hit;
    }
  }
  return null;
}

function firstImage(img) {
  if (!img) return null;
  if (typeof img === "string") return img;
  if (Array.isArray(img)) return firstImage(img[0]);
  if (typeof img === "object") return img.url || img.contentUrl || null;
  return null;
}

function offerPrice(offers) {
  if (!offers) return { cents: null, currency: null };
  const list = Array.isArray(offers) ? offers : [offers];
  for (const o of list) {
    if (!o || typeof o !== "object") continue;
    const spec = Array.isArray(o.priceSpecification) ? o.priceSpecification[0] : o.priceSpecification;
    const raw = o.price ?? o.lowPrice ?? spec?.price ?? null;
    const cents = parsePriceCents(raw);
    if (cents != null) {
      return { cents, currency: o.priceCurrency || spec?.priceCurrency || null };
    }
    if (o.offers) {
      const inner = offerPrice(o.offers);
      if (inner.cents != null) return inner;
    }
  }
  return { cents: null, currency: null };
}

function readJsonLd(html) {
  const re = /<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let m;
  while ((m = re.exec(html))) {
    let data;
    try {
      data = JSON.parse(m[1].trim());
    } catch {
      continue;
    }
    let product = findProductNode(data);
    if (!product) continue;
    // ProductGroup (variações): o preço e a foto costumam estar na 1ª variação.
    const variant = Array.isArray(product.hasVariant) ? product.hasVariant[0] : null;
    const price = offerPrice(product.offers || variant?.offers);
    return {
      name: product.name || variant?.name || null,
      description: product.description || null,
      image: firstImage(product.image) || firstImage(variant?.image),
      price_cents: price.cents,
      currency: price.currency,
    };
  }
  return null;
}

// ─── meta tags ───────────────────────────────────────────────────────────────

/** Lê todas as <meta> em um mapa `chave(minúscula) → content` (a 1ª vence). */
function readMetaTags(html) {
  const out = new Map();
  const re = /<meta\b[^>]*>/gi;
  let m;
  while ((m = re.exec(html))) {
    const tag = m[0];
    const key = (tag.match(/\b(?:property|name|itemprop)\s*=\s*["']([^"']+)["']/i) || [])[1];
    const content = (tag.match(/\bcontent\s*=\s*"([^"]*)"/i) || tag.match(/\bcontent\s*=\s*'([^']*)'/i) || [])[1];
    if (!key || content == null) continue;
    const k = key.toLowerCase();
    if (!out.has(k)) out.set(k, content);
  }
  return out;
}

/**
 * Extrai nome, descrição, foto e preço de uma página de produto.
 * `pageUrl` resolve fotos com endereço relativo.
 */
function extractProductMeta(html, pageUrl) {
  const page = typeof html === "string" ? html : "";
  const ld = readJsonLd(page) || {};
  const meta = readMetaTags(page);
  const title = (page.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1];

  const name =
    cleanText(ld.name, MAX_NAME) ||
    cleanText(meta.get("og:title"), MAX_NAME) ||
    cleanText(meta.get("twitter:title"), MAX_NAME) ||
    cleanText(title, MAX_NAME);

  const description =
    cleanText(ld.description, MAX_DESCRIPTION) ||
    cleanText(meta.get("og:description"), MAX_DESCRIPTION) ||
    cleanText(meta.get("description"), MAX_DESCRIPTION) ||
    cleanText(meta.get("twitter:description"), MAX_DESCRIPTION);

  const image =
    absoluteUrl(ld.image, pageUrl) ||
    absoluteUrl(meta.get("og:image:secure_url"), pageUrl) ||
    absoluteUrl(meta.get("og:image"), pageUrl) ||
    absoluteUrl(meta.get("twitter:image"), pageUrl) ||
    absoluteUrl(meta.get("image"), pageUrl);

  let price_cents = ld.price_cents ?? null;
  let currency = ld.currency || null;
  if (price_cents == null) {
    for (const k of ["product:price:amount", "og:price:amount", "price", "product:sale_price:amount"]) {
      const c = parsePriceCents(meta.get(k));
      if (c != null) {
        price_cents = c;
        currency =
          meta.get("product:price:currency") || meta.get("og:price:currency") || meta.get("pricecurrency") || null;
        break;
      }
    }
  }
  // Só real: um preço em dólar entrando como reais seria a vitrine mentindo.
  if (price_cents != null && currency && String(currency).toUpperCase() !== "BRL") {
    price_cents = null;
  }

  return { name, description, image_url: image, price_cents };
}

/** Id do anúncio do Mercado Livre no link ("MLB-1234567890" → "MLB1234567890"). */
function mercadoLivreItemId(url) {
  const m = String(url || "").match(/\b(MLB)-?(\d{6,14})\b/i);
  return m ? `${m[1].toUpperCase()}${m[2]}` : null;
}

module.exports = {
  normalizeProductUrl,
  storeLabelFromUrl,
  extractProductMeta,
  parsePriceCents,
  mercadoLivreItemId,
};
