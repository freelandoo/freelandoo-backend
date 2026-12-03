const ProfileProductService = require("../services/ProfileProductService");
const ShippingService = require("../services/ShippingService");
const ProductLinkService = require("../services/ProductLinkService");
const { sendServiceResult } = require("../utils/sendServiceResult");

class ProfileProductController {
  static async list(req, res) {
    const result = await ProfileProductService.list(req.user, req.params);
    return sendServiceResult(res, result);
  }

  static async create(req, res) {
    const result = await ProfileProductService.create(req.user, req.params, req.body);
    return sendServiceResult(res, result, 201);
  }

  static async update(req, res) {
    const result = await ProfileProductService.update(req.user, req.params, req.body);
    return sendServiceResult(res, result);
  }

  static async remove(req, res) {
    const result = await ProfileProductService.remove(req.user, req.params);
    return sendServiceResult(res, result);
  }

  static async listPublic(req, res) {
    const result = await ProfileProductService.listPublic(req.params.id_profile, req.query || {});
    return sendServiceResult(res, result);
  }

  static async getPublicById(req, res) {
    const result = await ProfileProductService.getPublicById(
      req.params.id_profile,
      req.params.id_profile_product
    );
    return sendServiceResult(res, result);
  }

  // Mig 479: lê nome/foto/preço do link de uma loja para pré-preencher o formulário.
  static async linkPreview(req, res) {
    const result = await ProductLinkService.preview(req.user, req.body || {});
    return sendServiceResult(res, result);
  }

  static async importMediaFromUrl(req, res) {
    const result = await ProfileProductService.importMediaFromUrl(req.user, req.params, req.body || {});
    return sendServiceResult(res, result, 201);
  }

  // ─── Mídias ──────────────────────────────────────────────────────────
  static async uploadMedia(req, res) {
    const result = await ProfileProductService.uploadMedia(req.user, req.params, req.file);
    return sendServiceResult(res, result, 201);
  }

  static async deleteMedia(req, res) {
    const result = await ProfileProductService.deleteMedia(req.user, req.params);
    return sendServiceResult(res, result);
  }

  static async listMedia(req, res) {
    const result = await ProfileProductService.listMedia(req.user, req.params);
    return sendServiceResult(res, result);
  }

  static async reorderMedia(req, res) {
    const result = await ProfileProductService.reorderMedia(req.user, req.params, req.body);
    return sendServiceResult(res, result);
  }

  // ─── Frete público ───────────────────────────────────────────────────
  static async quoteShipping(req, res) {
    const result = await ShippingService.quote({
      id_profile: req.params.id_profile,
      id_profile_product: req.params.id_profile_product,
      destination_zipcode: req.body?.destination_zipcode,
      quantity: req.body?.quantity,
    });
    return sendServiceResult(res, result);
  }
}

module.exports = ProfileProductController;
