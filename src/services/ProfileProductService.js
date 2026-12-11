const pool = require("../databases");
const ProfileProductStorage = require("../storages/ProfileProductStorage");
const ProfileProductMediaStorage = require("../storages/ProfileProductMediaStorage");
const ProfileStorage = require("../storages/ProfileStorage");
const ProductCategoryStorage = require("../storages/ProductCategoryStorage");
const StoreProductPolicyService = require("./StoreProductPolicyService");
const StoreGovernanceService = require("./StoreGovernanceService");
const { DeleteObjectCommand } = require("@aws-sdk/client-s3");
const r2 = require("./r2Client");
const uploadProductMediaToR2 = require("../integrations/r2/uploadProductMedia");
const { processPortfolioMedia } = require("../utils/mediaJobs");
const { hasUpload } = require("../utils/mediaProcessing");
const { parseAffiliateOptIn } = require("../utils/affiliateOptIn");
const { createLogger, runWithLogs } = require("../utils/logger");
const { isProfilePaid } = require("../utils/profilePaywall");
const ProductCollectionService = require("./ProductCollectionService");
const ProductLinkService = require("./ProductLinkService");
const { normalizeProductUrl, storeLabelFromUrl } = require("../utils/productLink");

const log = createLogger("ProfileProductService");

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function normalizeZipcode(z) {
  if (z === null || z === undefined) return null;
  const digits = String(z).replace(/\D/g, "");
  return digits.length === 8 ? digits : null;
}

async function assertOwnerWithProfile(conn, id_profile, id_user) {
  const profile = await ProfileStorage.getProfileById(conn, id_profile);
  if (!profile) return { error: "Perfil não encontrado" };
  if (String(profile.id_user) !== String(id_user)) {
    return { error: "Sem permissão para alterar este perfil" };
  }
  if (profile.is_clan) {
    return { error: "Clans não podem ter loja de produtos" };
  }
  return { profile };
}

// Segurança A1-20: o dono do perfil da URL não é o dono de QUALQUER produto.
// As portas de mídia recebiam `id_profile` (conferido) e `id_profile_product`
// (não conferido): com o próprio perfil na URL e o número do produto alheio
// (sequencial), dava para listar, reordenar e APAGAR as fotos da loja de outra
// pessoa. O produto tem que ser do perfil da URL, e não pode estar apagado.
async function assertProductOfProfile(conn, id_profile, id_profile_product) {
  const product = await ProfileProductStorage.getById(conn, Number(id_profile_product));
  if (!product || String(product.id_profile) !== String(id_profile)) {
    return { error: "Produto não encontrado", statusCode: 404 };
  }
  return { product };
}

// Projeção pública do produto: tudo menos o CEP de origem do vendedor (A1-21).
// O CEP aponta a rua de quem vende (muitas vezes a casa) e só o servidor
// precisa dele, para cotar o frete.
function publicProduct(p) {
  if (!p) return p;
  const { origin_zipcode_override, ...rest } = p;
  return rest;
}

// Mig 479: só o produto `sale` passa pelo checkout e leva as taxas da Loja no
// preço. `own` (contato) e `link` (outra loja) mostram o preço do cadastro —
// a Freelandoo não cobra nada deles, então não há taxa para somar.
async function pricingFor(p) {
  if (p.listing_kind !== "sale") return null;
  return StoreGovernanceService.computeFeesFor(p.price_amount, {
    affiliatesAllowed: p.affiliates_allowed === true,
    affiliatePercent: p.affiliate_percent,
  });
}

// "Pago" no sentido de loja liberada: assinatura ativa OU perfil-conta.
// A função MUDOU DE CASA para `utils/profilePaywall` — é a mesma pergunta que a
// porta de publicar faz, e enquanto ela morou aqui dentro do serviço de
// produtos a publicação não tinha como reusá-la e nasceu sem gate nenhum. O
// re-export (no fim do arquivo) fica por compat com o import do
// ProductRequestResponseService.

function validateInput(payload, { partial = false } = {}) {
  const out = {};

  if (!partial || Object.prototype.hasOwnProperty.call(payload, "name")) {
    if (typeof payload.name !== "string" || payload.name.trim().length === 0) {
      return { error: "Nome do produto é obrigatório" };
    }
    out.name = payload.name.trim().slice(0, 160);
  }

  if (Object.prototype.hasOwnProperty.call(payload, "description")) {
    if (payload.description !== null && typeof payload.description !== "string") {
      return { error: "Descrição inválida" };
    }
    out.description = payload.description ? payload.description.trim() : null;
  }

  if (!partial || Object.prototype.hasOwnProperty.call(payload, "price_amount")) {
    const p = Number(payload.price_amount);
    if (!Number.isInteger(p) || p < 0) {
      return { error: "Preço inválido (em centavos, >= 0)" };
    }
    out.price_amount = p;
  }

  if (!partial || Object.prototype.hasOwnProperty.call(payload, "stock_quantity")) {
    const s = Number(payload.stock_quantity);
    if (!Number.isInteger(s) || s < 0) {
      return { error: "Estoque inválido (>= 0)" };
    }
    out.stock_quantity = s;
  }

  // Peso e medidas eram exigidos para o frete do Melhor Envio. Desde a mig 264
  // toda venda é RETIRADA com o vendedor: continuam aceitos (o dado já existe
  // e pode voltar a servir), mas faltando viram 0 em vez de travar o cadastro.
  if (!partial && payload.weight_grams == null) payload = { ...payload, weight_grams: 0 };
  for (const dim of ["height_cm", "width_cm", "length_cm"]) {
    if (!partial && payload[dim] == null) payload = { ...payload, [dim]: 0 };
  }

  if (!partial || Object.prototype.hasOwnProperty.call(payload, "weight_grams")) {
    const w = Number(payload.weight_grams);
    if (!Number.isInteger(w) || w < 0) {
      return { error: "Peso inválido (em gramas, >= 0)" };
    }
    out.weight_grams = w;
  }

  for (const dim of ["height_cm", "width_cm", "length_cm"]) {
    if (!partial || Object.prototype.hasOwnProperty.call(payload, dim)) {
      const v = Number(payload[dim]);
      if (!Number.isFinite(v) || v < 0) {
        return { error: `Dimensão inválida (${dim})` };
      }
      out[dim] = v;
    }
  }

  if (Object.prototype.hasOwnProperty.call(payload, "origin_zipcode_override")) {
    if (payload.origin_zipcode_override === null || payload.origin_zipcode_override === "") {
      out.origin_zipcode_override = null;
    } else {
      const z = normalizeZipcode(payload.origin_zipcode_override);
      if (!z) return { error: "CEP de origem do produto inválido (8 dígitos)" };
      out.origin_zipcode_override = z;
    }
  }

  if (Object.prototype.hasOwnProperty.call(payload, "is_active")) {
    if (typeof payload.is_active !== "boolean") return { error: "is_active inválido" };
    out.is_active = payload.is_active;
  }

  if (Object.prototype.hasOwnProperty.call(payload, "id_product_category")) {
    if (payload.id_product_category === null || payload.id_product_category === "") {
      out.id_product_category = null;
    } else {
      const c = Number(payload.id_product_category);
      if (!Number.isInteger(c) || c <= 0) return { error: "Categoria inválida" };
      out.id_product_category = c;
    }
  }

  // Atributos filtráveis por categoria (mig 139). Sanitiza: chaves [a-z0-9_],
  // valores string (ex.: brand) ou array de strings (ex.: sizes, colors).
  if (Object.prototype.hasOwnProperty.call(payload, "attributes")) {
    const a = payload.attributes;
    if (a === null) {
      out.attributes = {};
    } else if (typeof a !== "object" || Array.isArray(a)) {
      return { error: "attributes inválido (esperado objeto)" };
    } else {
      const clean = {};
      for (const k of Object.keys(a).slice(0, 20)) {
        if (!/^[a-z0-9_]{1,40}$/.test(k)) continue;
        const v = a[k];
        if (typeof v === "string") {
          const s = v.trim().slice(0, 80);
          if (s) clean[k] = s;
        } else if (typeof v === "number" && Number.isFinite(v)) {
          clean[k] = String(v);
        } else if (Array.isArray(v)) {
          const arr = v
            .filter((x) => typeof x === "string" || typeof x === "number")
            .map((x) => String(x).trim().slice(0, 80))
            .filter(Boolean)
            .slice(0, 30);
          if (arr.length > 0) clean[k] = arr;
        }
      }
      out.attributes = clean;
    }
  }

  // ⚠️ SÓ RETIRADA (mig 264): a Loja voltou sem frete — comprador e vendedor
  // combinam a retirada na conversa. O campo que o cliente manda é IGNORADO;
  // quem decide é esta linha, para que nenhum produto novo nasça com envio.
  if (!partial || Object.prototype.hasOwnProperty.call(payload, "delivery_mode")) {
    out.delivery_mode = "local_pickup";
  }

  // Coleção (mig 271): `null` solta o produto de qualquer coleção. Que ela
  // exista e seja DESTE perfil é conferido no create/update, que têm o perfil.
  if (Object.prototype.hasOwnProperty.call(payload, "id_collection")) {
    const c = payload.id_collection;
    if (c === null || c === "" || c === undefined) {
      out.id_collection = null;
    } else {
      const n = Number(c);
      if (!Number.isInteger(n) || n <= 0) return { error: "Coleção inválida" };
      out.id_collection = n;
    }
  }
  // Destaque da vitrine (mig 271): o que a home do site põe na frente.
  if (Object.prototype.hasOwnProperty.call(payload, "is_featured")) {
    out.is_featured = payload.is_featured === true || payload.is_featured === "true";
  }

  const optInErr = parseAffiliateOptIn(payload, out);
  if (optInErr) return { error: optInErr };

  // Jeito de anunciar (mig 479). O cliente escolhe só entre `own` e `link`:
  // `sale` (checkout) não nasce mais pelo formulário.
  if (!partial || Object.prototype.hasOwnProperty.call(payload, "listing_kind")) {
    const k = payload.listing_kind == null || payload.listing_kind === "" ? "own" : payload.listing_kind;
    if (k !== "own" && k !== "link") return { error: "Jeito de anunciar inválido" };
    out.listing_kind = k;
  }
  if (Object.prototype.hasOwnProperty.call(payload, "external_url")) {
    if (payload.external_url === null || payload.external_url === "") {
      out.external_url = null;
    } else {
      const n = normalizeProductUrl(payload.external_url);
      if (n.error) return { error: n.error };
      out.external_url = n.url;
    }
  }
  if (out.listing_kind === "link" && !out.external_url && !partial) {
    return { error: "Cole o link do produto" };
  }

  return { data: out };
}

// Processa e grava uma mídia de produto (R2 + linha). Quem chama já conferiu
// dono e produto. Serve ao upload do formulário e à foto que veio do link.
async function storeProductMedia(id_profile, id_profile_product, file) {
  const mimetype = String(file.mimetype || "").toLowerCase();
  const mediaType = mimetype.startsWith("image/")
    ? "image"
    : mimetype.startsWith("video/")
      ? "video"
      : null;
  if (!mediaType) return { error: "Tipo de arquivo não permitido" };

  const processedFile = await processPortfolioMedia(file, mediaType);

  const r2Result = await uploadProductMediaToR2({
    id_profile,
    id_profile_product: String(id_profile_product),
    file: processedFile,
  });

  const meta = processedFile.mediaMetadata || {};
  const media = await ProfileProductMediaStorage.create(pool, {
    id_profile_product: Number(id_profile_product),
    id_profile,
    media_url: r2Result.url,
    media_type: mediaType,
    thumbnail_url: r2Result.thumbnail_url,
    storage_key: r2Result.key,
    thumbnail_key: r2Result.thumbnail_key,
    original_filename: meta.original_filename || file.originalname,
    mime_type: meta.mime_type || processedFile.mimetype,
    width: meta.width || null,
    height: meta.height || null,
    size_bytes: meta.size_bytes || processedFile.size || null,
    duration_seconds: meta.duration_seconds || null,
    sort_order: 0,
  });

  return { media };
}

class ProfileProductService {
  // ─── CRUD dono ─────────────────────────────────────────────────────────────
  static async list(user, params) {
    return runWithLogs(log, "list", () => ({ id_user: user?.id_user, id_profile: params?.id_profile }), async () => {
      if (!user?.id_user) return { error: "Não autenticado" };
      const { id_profile } = params;
      if (!id_profile || !UUID_RE.test(id_profile)) return { error: "id_profile inválido" };
      const own = await assertOwnerWithProfile(pool, id_profile, user.id_user);
      if (own.error) return { error: own.error };

      const products = await ProfileProductStorage.list(pool, id_profile);
      const ids = products.map((p) => Number(p.id_profile_product));
      const mediaMap = await ProfileProductMediaStorage.listByProducts(pool, ids);
      const isPaid = await isProfilePaid(pool, id_profile);

      return {
        profile_is_paid: isPaid,
        products: products.map((p) => ({
          ...p,
          media: mediaMap.get(String(p.id_profile_product)) || [],
        })),
      };
    });
  }

  static async create(user, params, body) {
    return runWithLogs(log, "create", () => ({ id_user: user?.id_user, id_profile: params?.id_profile }), async () => {
      if (!user?.id_user) return { error: "Não autenticado" };
      const { id_profile } = params;
      if (!id_profile || !UUID_RE.test(id_profile)) return { error: "id_profile inválido" };

      const v = validateInput(body || {});
      if (v.error) return { error: v.error };

      if (v.data.id_product_category == null) {
        return { error: "Categoria do produto é obrigatória" };
      }

      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const own = await assertOwnerWithProfile(client, id_profile, user.id_user);
        if (own.error) { await client.query("ROLLBACK"); return { error: own.error }; }

        const cat = await ProductCategoryStorage.getById(client, v.data.id_product_category);
        if (!cat || cat.status !== "active") {
          await client.query("ROLLBACK");
          return { error: "Categoria inválida ou inativa" };
        }

        if (v.data.id_collection != null &&
            !(await ProductCollectionService.belongsTo(client, id_profile, v.data.id_collection))) {
          await client.query("ROLLBACK");
          return { error: "Coleção não encontrada" };
        }

        const wantsActive = v.data.is_active !== false; // default TRUE
        if (wantsActive) {
          const paid = await isProfilePaid(client, id_profile);
          if (!paid) {
            await client.query("ROLLBACK");
            return { error: "Apenas perfis pagos podem publicar produtos. Ative a assinatura para vender." };
          }
        }

        // Policy: avalia título+descrição+categoria contra regras de loja.
        const policy = await StoreProductPolicyService.checkProduct({
          title: v.data.name,
          description: v.data.description,
          id_product_category: v.data.id_product_category,
        });
        if (policy.action === "block" || policy.action === "ban_product" || policy.action === "ban_category" || policy.action === "hide_product") {
          await client.query("ROLLBACK");
          return {
            error: policy.reason || "Este produto não é permitido pela política da plataforma.",
            policy_action: policy.action,
          };
        }

        const linkFields =
          v.data.listing_kind === "link"
            ? { external_store: storeLabelFromUrl(v.data.external_url), price_seen_at: new Date() }
            : { external_url: null, external_store: null, price_seen_at: null };
        const product = await ProfileProductStorage.create(client, {
          id_profile,
          ...v.data,
          ...linkFields,
          // Sem checkout, a comissão de afiliado da Loja não tem de onde sair.
          affiliates_allowed: false,
          affiliate_percent: null,
        });

        // Se policy disse "review", marca produto e bloqueia visibilidade pública.
        if (policy.action === "review") {
          await client.query(
            `UPDATE public.tb_profile_product
                SET moderation_status = 'pending_review', updated_at = NOW()
              WHERE id_profile_product = $1`,
            [product.id_profile_product]
          );
          product.moderation_status = "pending_review";
        }
        await client.query("COMMIT");
        return { product: { ...product, media: [] } };
      } catch (err) {
        await client.query("ROLLBACK");
        throw err;
      } finally { client.release(); }
    });
  }

  static async update(user, params, body) {
    return runWithLogs(log, "update", () => ({ id_user: user?.id_user, id_profile: params?.id_profile, id_profile_product: params?.id_profile_product }), async () => {
      if (!user?.id_user) return { error: "Não autenticado" };
      const { id_profile, id_profile_product } = params;
      if (!id_profile || !UUID_RE.test(id_profile)) return { error: "id_profile inválido" };
      if (!id_profile_product || isNaN(Number(id_profile_product))) return { error: "id_profile_product inválido" };

      const v = validateInput(body || {}, { partial: true });
      if (v.error) return { error: v.error };
      if (Object.keys(v.data).length === 0) return { error: "Nenhum campo para atualizar" };

      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const own = await assertOwnerWithProfile(client, id_profile, user.id_user);
        if (own.error) { await client.query("ROLLBACK"); return { error: own.error }; }

        const existing = await ProfileProductStorage.getById(client, Number(id_profile_product));
        if (!existing || String(existing.id_profile) !== String(id_profile)) {
          await client.query("ROLLBACK");
          return { error: "Produto não encontrado" };
        }

        if (Object.prototype.hasOwnProperty.call(v.data, "id_product_category")) {
          if (v.data.id_product_category == null) {
            await client.query("ROLLBACK");
            return { error: "Categoria do produto é obrigatória" };
          }
          const cat = await ProductCategoryStorage.getById(client, v.data.id_product_category);
          if (!cat || cat.status !== "active") {
            await client.query("ROLLBACK");
            return { error: "Categoria inválida ou inativa" };
          }
        }

        if (v.data.id_collection != null &&
            !(await ProductCollectionService.belongsTo(client, id_profile, v.data.id_collection))) {
          await client.query("ROLLBACK");
          return { error: "Coleção não encontrada" };
        }

        // Jeito de anunciar (mig 479): link exige endereço; trocar link ou preço
        // renova o "preço visto em"; sair do link limpa os campos dele.
        const has = (k) => Object.prototype.hasOwnProperty.call(v.data, k);
        const willKind = has("listing_kind") ? v.data.listing_kind : existing.listing_kind;
        if (willKind === "link") {
          const willUrl = has("external_url") ? v.data.external_url : existing.external_url;
          if (!willUrl) {
            await client.query("ROLLBACK");
            return { error: "Cole o link do produto" };
          }
          if (has("external_url")) v.data.external_store = storeLabelFromUrl(willUrl);
          if (has("external_url") || has("price_amount") || existing.listing_kind !== "link") {
            v.data.price_seen_at = new Date();
          }
        } else if (has("listing_kind")) {
          v.data.external_url = null;
          v.data.external_store = null;
          v.data.price_seen_at = null;
        }
        if (has("affiliates_allowed")) {
          v.data.affiliates_allowed = false;
          v.data.affiliate_percent = null;
        }

        // Se está reativando (ou criando ativo) e o sub não é mais pago, bloqueia.
        const willBeActive =
          Object.prototype.hasOwnProperty.call(v.data, "is_active")
            ? v.data.is_active
            : existing.is_active;
        if (willBeActive) {
          const paid = await isProfilePaid(client, id_profile);
          if (!paid) {
            await client.query("ROLLBACK");
            return { error: "Perfil sem assinatura ativa. Reative a assinatura ou marque o produto como inativo." };
          }
        }

        // Re-avalia policy se nome/descrição/categoria mudaram
        const willName = Object.prototype.hasOwnProperty.call(v.data, "name") ? v.data.name : existing.name;
        const willDesc = Object.prototype.hasOwnProperty.call(v.data, "description") ? v.data.description : existing.description;
        const willCat = Object.prototype.hasOwnProperty.call(v.data, "id_product_category") ? v.data.id_product_category : existing.id_product_category;
        const fieldsChanged =
          Object.prototype.hasOwnProperty.call(v.data, "name") ||
          Object.prototype.hasOwnProperty.call(v.data, "description") ||
          Object.prototype.hasOwnProperty.call(v.data, "id_product_category");

        if (fieldsChanged) {
          const policy = await StoreProductPolicyService.checkProduct({
            title: willName,
            description: willDesc,
            id_product_category: willCat,
          });
          if (policy.action === "block" || policy.action === "ban_product" || policy.action === "ban_category" || policy.action === "hide_product") {
            await client.query("ROLLBACK");
            return {
              error: policy.reason || "Este produto não é permitido pela política da plataforma.",
              policy_action: policy.action,
            };
          }
          if (policy.action === "review") {
            v.data.__moderation_status = "pending_review";
          } else if (existing.moderation_status === "pending_review") {
            v.data.__moderation_status = "active";
          }
        }

        const pendingModeration = v.data.__moderation_status;
        delete v.data.__moderation_status;
        const product = await ProfileProductStorage.update(client, Number(id_profile_product), v.data);

        if (pendingModeration) {
          await client.query(
            `UPDATE public.tb_profile_product
                SET moderation_status = $2, updated_at = NOW()
              WHERE id_profile_product = $1`,
            [Number(id_profile_product), pendingModeration]
          );
          product.moderation_status = pendingModeration;
        }
        await client.query("COMMIT");
        const media = await ProfileProductMediaStorage.listByProduct(pool, Number(id_profile_product));
        return { product: { ...product, media } };
      } catch (err) {
        await client.query("ROLLBACK");
        throw err;
      } finally { client.release(); }
    });
  }

  static async remove(user, params) {
    return runWithLogs(log, "remove", () => ({ id_user: user?.id_user, id_profile: params?.id_profile, id_profile_product: params?.id_profile_product }), async () => {
      if (!user?.id_user) return { error: "Não autenticado" };
      const { id_profile, id_profile_product } = params;
      if (!id_profile || !UUID_RE.test(id_profile)) return { error: "id_profile inválido" };
      if (!id_profile_product || isNaN(Number(id_profile_product))) return { error: "id_profile_product inválido" };

      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const own = await assertOwnerWithProfile(client, id_profile, user.id_user);
        if (own.error) { await client.query("ROLLBACK"); return { error: own.error }; }

        const existing = await ProfileProductStorage.getById(client, Number(id_profile_product));
        if (!existing || String(existing.id_profile) !== String(id_profile)) {
          await client.query("ROLLBACK");
          return { error: "Produto não encontrado" };
        }
        await ProfileProductStorage.softDelete(client, Number(id_profile_product));
        await client.query("COMMIT");
        return { message: "Produto removido" };
      } catch (err) {
        await client.query("ROLLBACK");
        throw err;
      } finally { client.release(); }
    });
  }

  // ─── Listagem pública ──────────────────────────────────────────────────────
  static async listPublic(id_profile, filters = {}) {
    return runWithLogs(log, "listPublic", () => ({ id_profile, ...filters }), async () => {
      if (!id_profile || !UUID_RE.test(id_profile)) return { error: "id_profile inválido" };
      const profile = await ProfileStorage.getProfileById(pool, id_profile);
      if (!profile) return { error: "Perfil não encontrado" };
      if (profile.is_clan) return { products: [] }; // clans não vendem produto

      const paid = await isProfilePaid(pool, id_profile);
      if (!paid) return { products: [] }; // loja pausada quando assinatura não-ativa

      const id_product_category = filters.id_product_category ? Number(filters.id_product_category) : null;
      const min_price_cents = filters.min_price_cents != null && filters.min_price_cents !== "" ? Number(filters.min_price_cents) : null;
      const max_price_cents = filters.max_price_cents != null && filters.max_price_cents !== "" ? Number(filters.max_price_cents) : null;
      const sort = ["recent", "price_asc", "price_desc"].includes(filters.sort) ? filters.sort : "recent";

      const products = await ProfileProductStorage.list(pool, id_profile, {
        only_active: true,
        id_product_category: Number.isInteger(id_product_category) && id_product_category > 0 ? id_product_category : null,
        min_price_cents: Number.isInteger(min_price_cents) && min_price_cents >= 0 ? min_price_cents : null,
        max_price_cents: Number.isInteger(max_price_cents) && max_price_cents >= 0 ? max_price_cents : null,
        sort,
      });
      const ids = products.map((p) => Number(p.id_profile_product));
      const mediaMap = await ProfileProductMediaStorage.listByProducts(pool, ids);
      const enriched = await Promise.all(products.map(async (p) => ({
        ...publicProduct(p),
        media: mediaMap.get(String(p.id_profile_product)) || [],
        pricing: await pricingFor(p),
      })));
      return { products: enriched };
    });
  }

  static async getPublicById(id_profile, id_profile_product) {
    return runWithLogs(log, "getPublicById", () => ({ id_profile, id_profile_product }), async () => {
      if (!id_profile || !UUID_RE.test(id_profile)) return { error: "id_profile inválido" };
      if (!id_profile_product || isNaN(Number(id_profile_product))) return { error: "id_profile_product inválido" };

      const profile = await ProfileStorage.getProfileById(pool, id_profile);
      if (!profile) return { error: "Perfil não encontrado" };
      if (profile.is_clan) return { error: "Produto não encontrado" };

      const paid = await isProfilePaid(pool, id_profile);
      if (!paid) return { error: "Loja indisponível" };

      const product = await ProfileProductStorage.getById(pool, Number(id_profile_product));
      if (
        !product ||
        String(product.id_profile) !== String(id_profile) ||
        !product.is_active ||
        product.moderation_status !== "active"
      ) {
        return { error: "Produto não encontrado" };
      }
      const media = await ProfileProductMediaStorage.listByProduct(pool, Number(id_profile_product));
      const pricing = await pricingFor(product);
      // A9: no trilho de custódia, vendedor sem conta de recebimento (ou preço fora da faixa) = sem "Comprar";
      // o anúncio continua de pé e a página manda falar com o vendedor.
      let checkout = null;
      if (pricing) {
        try {
          checkout = await require("./payments/StoreEscrowService").publicCheckout({
            flow: "profile_product_order",
            sellerUserId: profile.id_user,
            amountCents: pricing.display_price_cents,
          });
        } catch (err) {
          log.warn("getPublicById.checkout_state_fail", { id_profile_product, message: err && err.message });
        }
      }
      return { product: { ...publicProduct(product), media, pricing, checkout } };
    });
  }

  // ─── Mídias ────────────────────────────────────────────────────────────────
  static async uploadMedia(user, params, file) {
    return runWithLogs(log, "uploadMedia", () => ({ id_user: user?.id_user, ...params }), async () => {
      if (!user?.id_user) return { error: "Não autenticado" };
      const { id_profile, id_profile_product } = params;
      if (!id_profile || !UUID_RE.test(id_profile)) return { error: "id_profile inválido" };
      if (!id_profile_product || isNaN(Number(id_profile_product))) return { error: "id_profile_product inválido" };

      const own = await assertOwnerWithProfile(pool, id_profile, user.id_user);
      if (own.error) return { error: own.error };

      const product = await ProfileProductStorage.getById(pool, Number(id_profile_product));
      if (!product || String(product.id_profile) !== String(id_profile)) {
        return { error: "Produto não encontrado" };
      }

      // Ver `hasUpload`: o arquivo chega em DISCO, sem buffer.
      if (!hasUpload(file)) return { error: "Arquivo não enviado" };

      return storeProductMedia(id_profile, id_profile_product, file);
    });
  }

  /**
   * POST /:id_profile_product/media/from-url  { url }  (mig 479)
   *
   * A foto que o link da loja trouxe vira mídia NOSSA, no R2 — apontar para a
   * loja quebraria (hotlink recusado, endereço que expira). O navegador não
   * consegue baixar a foto de outra loja (CORS), então quem baixa é o servidor,
   * com as mesmas travas de SSRF da leitura do link.
   */
  static async importMediaFromUrl(user, params, body = {}) {
    return runWithLogs(log, "importMediaFromUrl", () => ({ id_user: user?.id_user, ...params }), async () => {
      if (!user?.id_user) return { error: "Não autenticado" };
      const { id_profile, id_profile_product } = params;
      if (!id_profile || !UUID_RE.test(id_profile)) return { error: "id_profile inválido" };
      if (!id_profile_product || isNaN(Number(id_profile_product))) return { error: "id_profile_product inválido" };

      const own = await assertOwnerWithProfile(pool, id_profile, user.id_user);
      if (own.error) return { error: own.error };
      const prod = await assertProductOfProfile(pool, id_profile, id_profile_product);
      if (prod.error) return prod;

      const current = await ProfileProductMediaStorage.listByProduct(pool, Number(id_profile_product));
      if (current.length >= 8) return { error: "Máximo de 8 arquivos por produto." };

      const dl = await ProductLinkService.downloadImage(body.url);
      if (dl.error) return { error: dl.error };
      return storeProductMedia(id_profile, id_profile_product, dl.file);
    });
  }

  static async deleteMedia(user, params) {
    return runWithLogs(log, "deleteMedia", () => ({ id_user: user?.id_user, ...params }), async () => {
      if (!user?.id_user) return { error: "Não autenticado" };
      const { id_profile, id_profile_product, id_product_media } = params;
      if (!id_profile || !UUID_RE.test(id_profile)) return { error: "id_profile inválido" };
      if (!id_profile_product || isNaN(Number(id_profile_product))) return { error: "id_profile_product inválido" };
      if (!id_product_media || isNaN(Number(id_product_media))) return { error: "id_product_media inválido" };

      const own = await assertOwnerWithProfile(pool, id_profile, user.id_user);
      if (own.error) return { error: own.error };
      const prod = await assertProductOfProfile(pool, id_profile, id_profile_product);
      if (prod.error) return prod;

      const media = await ProfileProductMediaStorage.findById(pool, Number(id_product_media));
      if (!media || String(media.id_profile_product) !== String(id_profile_product)) {
        return { error: "Mídia não encontrada" };
      }

      const keysToDelete = [media.storage_key, media.thumbnail_key].filter(Boolean);
      for (const key of keysToDelete) {
        try {
          await r2.send(new DeleteObjectCommand({ Bucket: process.env.R2_BUCKET_NAME, Key: key }));
        } catch (err) {
          log.warn("deleteMedia.r2_fail", { key, err: err?.message });
        }
      }

      await ProfileProductMediaStorage.remove(pool, Number(id_product_media));
      return { deleted: true };
    });
  }

  static async listMedia(user, params) {
    return runWithLogs(log, "listMedia", () => ({ id_user: user?.id_user, ...params }), async () => {
      if (!user?.id_user) return { error: "Não autenticado" };
      const { id_profile, id_profile_product } = params;
      if (!id_profile || !UUID_RE.test(id_profile)) return { error: "id_profile inválido" };
      if (!id_profile_product || isNaN(Number(id_profile_product))) return { error: "id_profile_product inválido" };

      const own = await assertOwnerWithProfile(pool, id_profile, user.id_user);
      if (own.error) return { error: own.error };
      const prod = await assertProductOfProfile(pool, id_profile, id_profile_product);
      if (prod.error) return prod;

      const media = await ProfileProductMediaStorage.listByProduct(pool, Number(id_profile_product));
      return { media };
    });
  }

  static async reorderMedia(user, params, body) {
    return runWithLogs(log, "reorderMedia", () => ({ id_user: user?.id_user, ...params }), async () => {
      if (!user?.id_user) return { error: "Não autenticado" };
      const { id_profile, id_profile_product } = params;
      if (!id_profile || !UUID_RE.test(id_profile)) return { error: "id_profile inválido" };
      if (!id_profile_product || isNaN(Number(id_profile_product))) return { error: "id_profile_product inválido" };

      const { ordered_ids } = body || {};
      if (!Array.isArray(ordered_ids) || ordered_ids.length === 0) {
        return { error: "ordered_ids é obrigatório (array de ids)" };
      }

      const own = await assertOwnerWithProfile(pool, id_profile, user.id_user);
      if (own.error) return { error: own.error };
      const prod = await assertProductOfProfile(pool, id_profile, id_profile_product);
      if (prod.error) return prod;

      await ProfileProductMediaStorage.reorder(pool, Number(id_profile_product), ordered_ids);
      const media = await ProfileProductMediaStorage.listByProduct(pool, Number(id_profile_product));
      return { media };
    });
  }
}

module.exports = ProfileProductService;
module.exports.isProfilePaid = isProfilePaid;
module.exports.normalizeZipcode = normalizeZipcode;
