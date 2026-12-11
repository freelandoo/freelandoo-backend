// src/routes/myNfse.routes.js
//
// "Minhas notas fiscais" (Projeto B, B12): as NFS-e emitidas pela API em que a pessoa é a tomadora — comprador da
// venda direta ou, na intermediação, dona da conta de recebimento com o documento da nota.
//
// O DANFSe oficial do Emissor Nacional exige o certificado da empresa (mTLS), então não é repassado: a pessoa baixa
// o XML da nota guardado na emissão e um PDF simplificado gerado aqui, com a chave para conferir no portal nacional.

const express = require("express");
const authMiddleware = require("../middlewares/authMiddleware");
const asyncHandler = require("../utils/asyncHandler");
const pool = require("../databases");
const Delivery = require("../services/finance/nfse/NfseDeliveryService");
const { buildTextPdf } = require("../utils/simplePdf");

const router = express.Router();

router.get(
  "/",
  authMiddleware,
  asyncHandler(async (req, res) => {
    const items = await Delivery.listMine(pool, req.user.id_user);
    res.json({ items });
  })
);

router.get(
  "/:id/xml",
  authMiddleware,
  asyncHandler(async (req, res) => {
    const row = await Delivery.getMine(pool, req.user.id_user, req.params.id);
    if (!row || !row.nfse_xml) return res.status(404).json({ error: "Nota não encontrada." });
    res.setHeader("Content-Type", "application/xml; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="nfse-${row.access_key}.xml"`);
    res.setHeader("Cache-Control", "private, no-store");
    return res.send(row.nfse_xml);
  })
);

function pdfFor(row) {
  const note = Delivery.publicNote(row);
  const money = new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" }).format(note.valueCents / 100);
  const fmt = (d) => (d ? new Date(d).toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo" }) : "-");
  const items = [
    { text: "NFS-e - Comprovante simplificado", size: 16, bold: true },
    { text: "Freelandoo", size: 11, gap: 4 },
    { text: `Situação: ${note.status === "CANCELED" ? "CANCELADA" : "EMITIDA"}`, size: 12, bold: true, gap: 14 },
    { text: `Número: ${note.number || "-"}`, gap: 6 },
    { text: `Emissão: ${fmt(note.issuedAt)}` },
  ];
  if (note.canceledAt) items.push({ text: `Cancelamento: ${fmt(note.canceledAt)}` });
  items.push(
    { text: `Valor do serviço: ${money}` },
    { text: `Serviço: ${note.description || "-"}` },
    { text: "Chave de acesso:", bold: true, gap: 10 },
    { text: note.accessKey, size: 10 },
    {
      text: "Este documento é um resumo gerado pela Freelandoo e não substitui o DANFSe. A nota vale pela chave de acesso: confira em www.nfse.gov.br (Consulta pública) ou baixe o XML em Minhas notas fiscais.",
      size: 9,
      gap: 18,
    }
  );
  return buildTextPdf(items);
}

router.get(
  "/:id/pdf",
  authMiddleware,
  asyncHandler(async (req, res) => {
    const row = await Delivery.getMine(pool, req.user.id_user, req.params.id);
    if (!row) return res.status(404).json({ error: "Nota não encontrada." });
    const pdf = pdfFor(row);
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="nfse-${row.access_key}.pdf"`);
    res.setHeader("Cache-Control", "private, no-store");
    return res.send(pdf);
  })
);

module.exports = router;
module.exports.pdfFor = pdfFor;
