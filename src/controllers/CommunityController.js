const CommunityService = require("../services/CommunityService");
const CommunitySlotService = require("../services/CommunitySlotService");
const CommunityLeadershipService = require("../services/CommunityLeadershipService");
const CommunityMembershipService = require("../services/CommunityMembershipService");
const { sendServiceResult } = require("../utils/sendServiceResult");
const uploadCommunityBannerToR2 = require("../integrations/r2/uploadCommunityBanner");
const uploadProfileAvatarToR2 = require("../integrations/r2/uploadProfileAvatar");

class CommunityController {
  static async createSlotCheckout(req, res) {
    const result = await CommunitySlotService.createCheckout(req.user);
    return sendServiceResult(res, result, 201);
  }

  static async listPendingVotes(req, res) {
    const result = await CommunityLeadershipService.listPending(req.user);
    return sendServiceResult(res, result);
  }

  static async castBallot(req, res) {
    const result = await CommunityLeadershipService.castBallot(
      req.user,
      req.params,
      req.body || {}
    );
    return sendServiceResult(res, result, 201);
  }

  static async create(req, res) {
    const result = await CommunityService.create(req.user, req.body);
    return sendServiceResult(res, result, 201);
  }

  static async getById(req, res) {
    const result = await CommunityService.getById(req.params, req.user);
    return sendServiceResult(res, result);
  }

  static async updatePrivacy(req, res) {
    const result = await CommunityService.updatePrivacy(req.user, req.params, req.body || {});
    return sendServiceResult(res, result);
  }

  static async createMembershipCheckout(req, res) {
    const result = await CommunityMembershipService.createCheckout(req.user, req.params, req.body || {});
    return sendServiceResult(res, result, 201);
  }

  static async getMembershipBill(req, res) {
    const result = await CommunityMembershipService.getBill(req.user, req.params);
    return sendServiceResult(res, result);
  }

  static async cancelMembership(req, res) {
    const result = await CommunityMembershipService.cancelAtPeriodEnd(req.user, req.params);
    return sendServiceResult(res, result);
  }

  static async getMembershipSummary(req, res) {
    const result = await CommunityMembershipService.getSummary(req.user, req.params);
    return sendServiceResult(res, result);
  }

  static async listPublic(req, res) {
    const result = await CommunityService.listPublic(req.query, req.user);
    return sendServiceResult(res, result);
  }

  static async listMine(req, res) {
    const result = await CommunityService.listMine(req.user);
    return sendServiceResult(res, result);
  }

  static async getMembers(req, res) {
    const result = await CommunityService.getMembers(req.params, req.user);
    return sendServiceResult(res, result);
  }

  static async getFeed(req, res) {
    const result = await CommunityService.getFeed(req.params, req.query, req.user);
    return sendServiceResult(res, result);
  }

  static async getCreationEligibility(req, res) {
    const result = await CommunityService.getCreationEligibility(req.user);
    return sendServiceResult(res, result);
  }

  static async updateTheme(req, res) {
    const result = await CommunityService.updateTheme(
      req.user,
      req.params,
      req.body || {}
    );
    return sendServiceResult(res, result);
  }

  static async updateProfile(req, res) {
    const result = await CommunityService.updateProfile(
      req.user,
      req.params,
      req.body || {}
    );
    return sendServiceResult(res, result);
  }

  static async uploadBanner(req, res) {
    if (!req.file) {
      return res.status(400).json({ error: "Envie uma imagem de banner." });
    }
    const url = await uploadCommunityBannerToR2({
      id_profile: req.params.id_profile,
      file: req.file,
    });
    const result = await CommunityService.setBanner(req.user, req.params, url);
    return sendServiceResult(res, result);
  }

  static async uploadAvatar(req, res) {
    if (!req.file) {
      return res.status(400).json({ error: "Envie uma imagem de avatar." });
    }
    // A permissão é conferida ANTES de mandar os bytes ao R2: subir primeiro e
    // perguntar depois deixaria qualquer logado gravar no bucket com o id de
    // uma comunidade alheia, com o 403 chegando tarde e o objeto já pago.
    const guard = await CommunityService._assertCommunityAdmin(
      req.user?.id_user,
      req.params.id_profile
    );
    if (guard.error) return sendServiceResult(res, guard);
    const url = await uploadProfileAvatarToR2({
      id_profile: req.params.id_profile,
      file: req.file,
    });
    const result = await CommunityService.setAvatar(req.user, req.params, url);
    return sendServiceResult(res, result);
  }

  // Volta a herdar a foto de perfil do dono: a foto própria da comunidade é
  // um OVERRIDE, e NULL é "usa o rosto de quem lidera".
  static async clearAvatar(req, res) {
    const result = await CommunityService.setAvatar(req.user, req.params, null);
    return sendServiceResult(res, result);
  }

  static async getFeedPosts(req, res) {
    const result = await CommunityService.getFeedPosts(req.params, req.query, req.user);
    return sendServiceResult(res, result);
  }

  static async listBees(req, res) {
    const result = await CommunityService.listBees(req.user, req.params);
    return sendServiceResult(res, result);
  }

  static async linkFeedItem(req, res) {
    const result = await CommunityService.linkFeedItem(req.user, req.params, req.body || {});
    return sendServiceResult(res, result, 201);
  }

  static async unlinkFeedItem(req, res) {
    const result = await CommunityService.unlinkFeedItem(req.user, req.params);
    return sendServiceResult(res, result);
  }

  static async shareVisit(req, res) {
    const id = String(req.params.id_profile || "");
    try {
      await CommunityService.logShareVisit(req.params, {
        ip: req.ip,
        userAgent: req.headers["user-agent"] || "",
      });
    } catch {
      /* nunca quebra o redirecionamento */
    }
    const front = String(process.env.FRONTEND_URL || "https://freelandoo.com.br").replace(/\/$/, "");
    return res.redirect(302, `${front}/comunidades/${encodeURIComponent(id)}`);
  }

  static async createRecado(req, res) {
    const result = await CommunityService.createRecado(req.user, req.params, req.body || {});
    return sendServiceResult(res, result, 201);
  }

  static async deleteRecado(req, res) {
    const result = await CommunityService.deleteRecado(req.user, req.params);
    return sendServiceResult(res, result);
  }

  static async getBenchmark(req, res) {
    const result = await CommunityService.getBenchmark(req.params, req.user);
    return sendServiceResult(res, result);
  }

  static async getGoal(req, res) {
    const result = await CommunityService.getGoal(req.params, req.user);
    return sendServiceResult(res, result);
  }

  static async setGoal(req, res) {
    const result = await CommunityService.setGoal(req.user, req.params, req.body || {});
    return sendServiceResult(res, result);
  }

  static async clearGoal(req, res) {
    const result = await CommunityService.clearGoal(req.user, req.params);
    return sendServiceResult(res, result);
  }

  static async listAnnouncements(req, res) {
    const result = await CommunityService.listAnnouncements(req.params, req.user);
    return sendServiceResult(res, result);
  }

  static async createAnnouncement(req, res) {
    const result = await CommunityService.createAnnouncement(req.user, req.params, req.body || {});
    return sendServiceResult(res, result, 201);
  }

  static async deleteAnnouncement(req, res) {
    const result = await CommunityService.deleteAnnouncement(req.user, req.params);
    return sendServiceResult(res, result);
  }

  static async join(req, res) {
    const result = await CommunityService.join(req.user, req.params);
    return sendServiceResult(res, result, 201);
  }

  static async leave(req, res) {
    const result = await CommunityService.leave(req.user, req.params);
    return sendServiceResult(res, result);
  }
}

module.exports = CommunityController;
