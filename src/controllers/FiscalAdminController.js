// Painel admin fiscal — configuração (Projeto B, fatia B3). Só Administrator
// (a trava fica nas rotas). Textos pt-only: painel interno.
const pool = require("../databases");
const S = require("../services/tax/FiscalAdminService");
const Nfse = require("../services/finance/NfseQueueService");
const Monthly = require("../services/finance/FiscalMonthReportService");
const Habituality = require("../services/finance/HabitualityService");
const Emission = require("../services/finance/nfse/NfseEmissionService");
const NotificationService = require("../services/NotificationService");

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function companyOf(req) {
  const c = req.query.company ? String(req.query.company) : null;
  if (c && !UUID_RE.test(c)) throw new Monthly.FiscalReportError("invalid_company", "empresa inválida");
  return c;
}

function fail(res, err) {
  if (err instanceof S.FiscalAdminError || err instanceof Nfse.NfseQueueError || err instanceof Monthly.FiscalReportError ||
      err instanceof Habituality.HabitualityError || err instanceof Emission.NfseEmissionError) {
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

// ── Emissão automática de NFS-e (B11, mig 747) ──────────────────────────────

FiscalAdminController.nfseEmission = async function nfseEmission(req, res) {
  try {
    return res.json(await Emission.status(pool));
  } catch (err) {
    return fail(res, err);
  }
};

FiscalAdminController.nfseIssuer = async function nfseIssuer(req, res) {
  try {
    await Emission.updateIssuer(pool, req.body || {});
    return res.json(await Emission.status(pool));
  } catch (err) {
    return fail(res, err);
  }
};

FiscalAdminController.nfseSwitch = async function nfseSwitch(req, res) {
  try {
    return res.json(await Emission.setSwitch(pool, (req.body || {}).on));
  } catch (err) {
    return fail(res, err);
  }
};

FiscalAdminController.nfseRetry = async function nfseRetry(req, res) {
  try {
    return res.json({ item: await Emission.retry(pool, req.params.id) });
  } catch (err) {
    return fail(res, err);
  }
};

FiscalAdminController.nfseSweepNow = async function nfseSweepNow(req, res) {
  try {
    const out = await Emission.sweep(pool);
    return res.json({ ...out, results: undefined });
  } catch (err) {
    return fail(res, err);
  }
};

FiscalAdminController.nfseTest = async function nfseTest(req, res) {
  try {
    const b = req.body || {};
    return res.json(await Emission.emitTest(pool, {
      idNfse: b.idNfse || null,
      takerDoc: b.takerDoc || null,
      takerName: b.takerName || null,
      cancel: b.cancel === true,
    }));
  } catch (err) {
    return fail(res, err);
  }
};

// ── Painel fiscal mensal (B7) ───────────────────────────────────────────────

FiscalAdminController.monthReport = async function monthReport(req, res) {
  try {
    const out = await Monthly.monthReport(pool, req.query.month, { companyId: companyOf(req) });
    return res.json(out);
  } catch (err) {
    return fail(res, err);
  }
};

// ZIP do fechamento (resumo + livro linha a linha + notas). Contém CPF/CNPJ: só admin.
FiscalAdminController.monthExport = async function monthExport(req, res) {
  try {
    const out = await Monthly.exportZip(pool, req.query.month, { companyId: companyOf(req) });
    res.setHeader("Content-Type", out.contentType);
    res.setHeader("Content-Disposition", `attachment; filename="${out.filename}"`);
    res.setHeader("Cache-Control", "no-store");
    return res.send(out.body);
  } catch (err) {
    return fail(res, err);
  }
};

// ── Habitualidade do vendedor PF (B9) ───────────────────────────────────────

const monthOf = (req) => (req.query.month ? String(req.query.month) : Habituality.currentMonth());
const screenAlerts = (rep) => ({
  ...rep,
  flagged: rep.flagged.map(({ sellerDoc, ...f }) => ({ ...f, sellerDocMasked: Habituality.maskCpf(sellerDoc) })),
});

FiscalAdminController.habitualityMonth = async function habitualityMonth(req, res) {
  try {
    const rep = await Habituality.monthAlerts(pool, monthOf(req));
    return res.json(screenAlerts(rep));
  } catch (err) {
    return fail(res, err);
  }
};

FiscalAdminController.habitualityConfig = async function habitualityConfig(req, res) {
  try {
    const settings = await Habituality.updateSettings(pool, req.body || {}, { userId: req.user?.id_user || null });
    return res.json({ settings });
  } catch (err) {
    return fail(res, err);
  }
};

// Varre o mês agora (a mesma varredura de hora em hora). Avisa o vendedor só com o aviso ligado.
FiscalAdminController.habitualityScan = async function habitualityScan(req, res) {
  try {
    const out = await Habituality.scan(pool, monthOf(req), {
      notify: (x) => NotificationService.notifyFiscalHabituality(x),
    });
    return res.json(out);
  } catch (err) {
    return fail(res, err);
  }
};

module.exports = FiscalAdminController;
