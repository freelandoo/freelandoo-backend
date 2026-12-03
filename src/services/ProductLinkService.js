// src/services/ProductLinkService.js — ler o produto de um link de loja (mig 479).
//
// O vendedor cola o link (de afiliado ou não) e o formulário vem preenchido:
// nome, descrição, foto e preço. Tudo continua editável — o que a loja não
// publica volta vazio e a pessoa digita.
//
// ═══ SEGURANÇA (SSRF) ═══
// A URL é do USUÁRIO e quem abre é o SERVIDOR. Por isso, a CADA salto:
//   - só http(s), só nas portas padrão (80/443) — nada de varrer porta interna;
//   - o host tem que resolver, hoje, só para IP público (`isPrivateIp`);
//   - redirecionamento é seguido À MÃO, até 5 saltos, revalidando o destino
//     (os encurtadores de afiliado — amzn.to, meli.la — sempre redirecionam;
//     seguir sozinho deixaria um 302 levar o servidor para a rede interna);
//   - corpo lido até um teto, com tempo-limite.
// Resta a janela entre a consulta de DNS e a conexão (rebinding em
// milissegundos) — a mesma aceita no `safeFetch` (A4).
//
// ═══ IDENTIDADE ═══
// O robô se apresenta como robô (FreelandooBot). Loja que recusa robô (a
// Amazon costuma recusar) devolve a página de bloqueio: o formulário fica
// vazio para preencher à mão. Não se tenta passar por navegador.

const dns = require("dns").promises;
const { isPrivateIp } = require("../utils/webhookUrl");
const {
  normalizeProductUrl,
  storeLabelFromUrl,
  extractProductMeta,
  mercadoLivreItemId,
} = require("../utils/productLink");
const { createLogger, runWithLogs } = require("../utils/logger");

const log = createLogger("ProductLinkService");

const MAX_HOPS = 5;
const PAGE_TIMEOUT_MS = 8000;
const PAGE_MAX_BYTES = 1_500_000;
const IMAGE_MAX_BYTES = 8 * 1024 * 1024;
const IMAGE_TYPES = ["image/jpeg", "image/png", "image/webp", "image/gif", "image/avif"];
const GENERIC_NAME_RE =
  /^(mercado ?(libre|livre)|amazon(\.com(\.br)?)?|shopee( brasil)?|magalu|magazine luiza|aliexpress|shein|americanas|robot check|access denied|just a moment\.*|attention required!?.*)$/i;
const USER_AGENT = "Mozilla/5.0 (compatible; FreelandooBot/1.0; +https://www.freelandoo.com.br)";

class UnsafeLinkError extends Error {
  constructor(message) {
    super(message);
    this.name = "UnsafeLinkError";
  }
}

async function assertPublicUrl(raw) {
  let u;
  try {
    u = new URL(raw);
  } catch {
    throw new UnsafeLinkError("Link inválido");
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") throw new UnsafeLinkError("Link inválido");
  if (u.username || u.password) throw new UnsafeLinkError("Link inválido");
  if (u.port && u.port !== "80" && u.port !== "443") throw new UnsafeLinkError("Link inválido");
  // Teste local (Postgres portátil, simulador) pode liberar a rede interna;
  // em produção a chave é ignorada, como a do webhook (A6).
  if (process.env.ALLOW_INSECURE_PRODUCT_LINK === "1" && process.env.NODE_ENV !== "production") return u;
  let addresses;
  try {
    addresses = await dns.lookup(u.hostname, { all: true });
  } catch {
    throw new UnsafeLinkError("Esse endereço não existe");
  }
  if (!addresses.length || addresses.some((a) => isPrivateIp(a.address))) {
    throw new UnsafeLinkError("Link inválido");
  }
  return u;
}

/** Lê o corpo até `maxBytes`; passou disso, corta (HTML) ou recusa (imagem). */
async function readCapped(res, maxBytes, { truncate }) {
  if (!res.body) return Buffer.alloc(0);
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      if (!truncate) throw new UnsafeLinkError("Arquivo grande demais");
      chunks.push(Buffer.from(value.subarray(0, value.length - (total - maxBytes))));
      break;
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}

/**
 * GET seguindo redirecionamento à mão, revalidando cada salto.
 * Devolve `{ res, url }` com a resposta final (2xx) e o endereço dela.
 */
async function fetchFollowing(startUrl, { accept, timeoutMs = PAGE_TIMEOUT_MS }) {
  let url = startUrl;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    for (let hop = 0; hop <= MAX_HOPS; hop += 1) {
      await assertPublicUrl(url);
      const res = await fetch(url, {
        redirect: "manual",
        signal: controller.signal,
        headers: {
          "User-Agent": USER_AGENT,
          Accept: accept,
          "Accept-Language": "pt-BR,pt;q=0.9,en;q=0.5",
        },
      });
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get("location");
        await res.body?.cancel().catch(() => {});
        if (!loc) throw new UnsafeLinkError("A loja não respondeu");
        url = new URL(loc, url).toString();
        continue;
      }
      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        throw new UnsafeLinkError(`A loja respondeu ${res.status}`);
      }
      return { res, url, clear: () => clearTimeout(timer) };
    }
    throw new UnsafeLinkError("Redirecionamentos demais");
  } catch (err) {
    clearTimeout(timer);
    throw err;
  }
}

async function fetchPage(url) {
  const { res, url: finalUrl, clear } = await fetchFollowing(url, {
    accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.5",
  });
  try {
    const type = String(res.headers.get("content-type") || "").toLowerCase();
    if (type && !type.includes("html") && !type.includes("xml")) {
      await res.body?.cancel().catch(() => {});
      return { html: "", finalUrl };
    }
    const buf = await readCapped(res, PAGE_MAX_BYTES, { truncate: true });
    return { html: buf.toString("utf8"), finalUrl };
  } finally {
    clear();
  }
}

/**
 * Mercado Livre: a API pública do anúncio é mais firme que a página. Falhou
 * (a API passou a pedir token para parte das chamadas), volta `null` e o
 * serviço lê a página como de qualquer loja.
 */
async function fetchMercadoLivre(itemId) {
  try {
    const { res, clear } = await fetchFollowing(`https://api.mercadolibre.com/items/${itemId}`, {
      accept: "application/json",
      timeoutMs: 5000,
    });
    let item;
    try {
      item = JSON.parse((await readCapped(res, PAGE_MAX_BYTES, { truncate: false })).toString("utf8"));
    } finally {
      clear();
    }
    if (!item || !item.title) return null;
    const pic = Array.isArray(item.pictures) ? item.pictures[0] : null;
    return {
      name: String(item.title).slice(0, 160),
      description: null,
      image_url: pic?.secure_url || pic?.url || item.thumbnail || null,
      price_cents:
        item.currency_id === "BRL" && Number(item.price) > 0 ? Math.round(Number(item.price) * 100) : null,
    };
  } catch {
    return null;
  }
}

class ProductLinkService {
  /**
   * POST /profile/:id_profile/products/link-preview  { url }
   *
   * Nunca falha por a loja não colaborar: devolve o que achou (`found` diz se
   * veio alguma coisa) e o formulário completa o resto. Só recusa link
   * malformado ou que aponte para rede interna.
   */
  static async preview(user, body = {}) {
    return runWithLogs(log, "preview", () => ({ id_user: user?.id_user }), async () => {
      if (!user?.id_user) return { error: "Não autenticado" };
      const n = normalizeProductUrl(body.url);
      if (n.error) return { error: n.error };

      let meta = { name: null, description: null, image_url: null, price_cents: null };
      let finalUrl = n.url;
      let reason = null;
      try {
        const page = await fetchPage(n.url);
        finalUrl = page.finalUrl;
        meta = extractProductMeta(page.html, finalUrl);
      } catch (err) {
        if (err instanceof UnsafeLinkError && err.message === "Link inválido") {
          return { error: "Link inválido" };
        }
        reason = err instanceof UnsafeLinkError ? err.message : "A loja não respondeu";
      }

      const mlId = mercadoLivreItemId(finalUrl) || mercadoLivreItemId(n.url);
      if (mlId && (meta.price_cents == null || !meta.image_url || !meta.name)) {
        const ml = await fetchMercadoLivre(mlId);
        if (ml) {
          meta = {
            name: meta.name || ml.name,
            description: meta.description || ml.description,
            image_url: meta.image_url || ml.image_url,
            price_cents: meta.price_cents ?? ml.price_cents,
          };
        }
      }

      // Página de bloqueio/login costuma ter como título só o nome do site
      // ("Mercado Libre", "Amazon.com.br"): isso não é nome de produto.
      if (meta.name && GENERIC_NAME_RE.test(meta.name.trim())) meta = { ...meta, name: null };

      const found = !!(meta.name || meta.image_url || meta.price_cents != null);
      return {
        preview: {
          url: n.url,
          final_url: finalUrl,
          store: storeLabelFromUrl(finalUrl) || storeLabelFromUrl(n.url),
          name: meta.name,
          description: meta.description,
          image_url: meta.image_url,
          price_cents: meta.price_cents,
          found,
          reason: found ? null : reason || "A loja não publica os dados do produto na página",
        },
      };
    });
  }

  /**
   * Baixa a foto de um produto por link para virar mídia nossa (R2). A foto
   * apontando para a loja quebraria (hotlink recusado, link que expira).
   * Devolve um "arquivo" no formato do multer em memória.
   */
  static async downloadImage(rawUrl) {
    const n = normalizeProductUrl(rawUrl);
    if (n.error) return { error: "Foto inválida" };
    try {
      const { res, clear } = await fetchFollowing(n.url, {
        accept: "image/avif,image/webp,image/png,image/jpeg,image/*;q=0.8",
      });
      try {
        const type = String(res.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
        if (!IMAGE_TYPES.includes(type)) {
          await res.body?.cancel().catch(() => {});
          return { error: "O endereço da foto não é uma imagem" };
        }
        const buffer = await readCapped(res, IMAGE_MAX_BYTES, { truncate: false });
        if (!buffer.length) return { error: "Foto vazia" };
        const ext = type.split("/")[1] || "jpg";
        return {
          file: {
            buffer,
            mimetype: type,
            originalname: `produto.${ext}`,
            size: buffer.length,
          },
        };
      } finally {
        clear();
      }
    } catch (err) {
      return { error: err instanceof UnsafeLinkError ? err.message : "Não foi possível baixar a foto" };
    }
  }
}

module.exports = ProductLinkService;
module.exports.UnsafeLinkError = UnsafeLinkError;
