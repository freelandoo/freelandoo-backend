// Painel admin fiscal — configuração (Projeto B, fatia B3). Só Administrator
// (a trava fica nas rotas). Textos pt-only: painel interno.
const pool = require("../databases");
const S = require("../services/tax/FiscalAdminService");

function fail(res, err) {
  if (err instanceof S.FiscalAdminError) {
    return res.status(err.status).json({ error: err.code, message: err.message, ...err.extra });
  }
  throw err;
}

class FiscalAdminController {
  static async overview(req, res) {
    const [streams, profiles, months, routes, preview] = await Promise.all([
      S.listStreams(pool),
      S.listProfiles(pool),
      S.listMonths(pool),
      S.listRoutes(pool),
      S.ratePreview(pool),
    ]);
    return res.json({ streams, profiles, months, routes, preview });
  }

  static async updateStream(req, res) {
    try {
      const stream = await S.updateStream(pool, req.params.revenue_stream, req.body || {});
      return res.json({ stream });
    } catch (err) {
      return fail(res, err);
    }
  }

  static async openProfile(req, res) {
    const client = await pool.connect();
    try {
      const out = await S.openProfile(client, req.body || {}, { userId: req.user?.id_user || null });
      return res.status(201).json(out);
    } catch (err) {
      return fail(res, err);
    } finally {
      client.release();
    }
  }

  static async upsertMonth(req, res) {
    try {
      const month = await S.upsertMonth(pool, req.params.ym, req.body || {}, { userId: req.user?.id_user || null });
      const preview = await S.ratePreview(pool);
      return res.json({ month, preview });
    } catch (err) {
      return fail(res, err);
    }
  }

  static async updateRoute(req, res) {
    try {
      const out = await S.updateRoute(pool, req.params.flow_type, req.body || {}, { userId: req.user?.id_user || null });
      return res.json(out);
    } catch (err) {
      return fail(res, err);
    }
  }
}

module.exports = FiscalAdminController;
