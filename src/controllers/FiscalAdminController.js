// Painel admin fiscal — configuração (Projeto B, fatia B3). Só Administrator
// (a trava fica nas rotas). Textos pt-only: painel interno.
const pool = require("../databases");
const S = require("../services/tax/FiscalAdminService");
const Nfse = require("../services/finance/NfseQueueService");

function fail(res, err) {
  if (err instanceof S.FiscalAdminError || err instanceof Nfse.NfseQueueError) {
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

// ── Fila de NFS-e (B6) ──────────────────────────────────────────────────────

FiscalAdminController.nfseMonth = async function nfseMonth(req, res) {
  try {
    const out = await Nfse.listMonth(pool, req.query.month, { status: req.query.status || null });
    return res.json(out);
  } catch (err) {
    return fail(res, err);
  }
};

// Só leitura: baixar não muda status (o admin marca como exportadas à parte).
FiscalAdminController.nfseExport = async function nfseExport(req, res) {
  try {
    const out = await Nfse.exportMonth(pool, req.query.month, req.query.format);
    res.setHeader("Content-Type", out.contentType);
    res.setHeader("Content-Disposition", `attachment; filename="${out.filename}"`);
    res.setHeader("Cache-Control", "no-store");
    return res.send(out.body);
  } catch (err) {
    return fail(res, err);
  }
};

FiscalAdminController.nfseMarkExported = async function nfseMarkExported(req, res) {
  try {
    const out = await Nfse.markExported(pool, req.params.ym);
    return res.json(out);
  } catch (err) {
    return fail(res, err);
  }
};

module.exports = FiscalAdminController;
