// Conta de recebimento conectada (Split 1:1, Projeto B, B10). Nunca devolve token.
const MpSplit = require("../services/payments/MpSplitService");
const { createLogger } = require("../utils/logger");

const log = createLogger("MpConnectController");

function sendError(res, err) {
  const status = Number(err && err.statusCode) || 500;
  if (status >= 500) log.error("fail", { message: err && err.message, code: err && err.code });
  return res.status(status).json({
    error: status >= 500 && !err.code ? "Erro ao falar com a conta de recebimento." : err.message,
    code: (err && err.code) || null,
  });
}

module.exports = {
  async start(req, res) {
    try {
      const out = await MpSplit.startConnect(req.user && req.user.id_user, {
        returnTo: req.body && req.body.returnTo,
      });
      return res.json(out);
    } catch (err) {
      return sendError(res, err);
    }
  },
  // Chamado pela rota do front que recebe o redirecionamento do gateway. O `state` (uso único,
  // preso a quem começou) é a autenticação aqui: o navegador volta do gateway sem o nosso token.
  async callback(req, res) {
    try {
      const q = req.query || {};
      const out = await MpSplit.finishConnect({ code: q.code, state: q.state, error: q.error });
      return res.json(out);
    } catch (err) {
      return sendError(res, err);
    }
  },
  async status(req, res) {
    try {
      return res.json(await MpSplit.getConnection(req.user.id_user));
    } catch (err) {
      return sendError(res, err);
    }
  },
  async disconnect(req, res) {
    try {
      return res.json(await MpSplit.disconnect(req.user.id_user));
    } catch (err) {
      return sendError(res, err);
    }
  },
};
