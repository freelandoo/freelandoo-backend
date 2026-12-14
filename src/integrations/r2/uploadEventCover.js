const { PutObjectCommand } = require("@aws-sdk/client-s3");
const crypto = require("crypto");
const r2 = require("../../services/r2Client");
const { createLogger } = require("../../utils/logger");

const log = createLogger("r2.uploadEventCover");

module.exports = async function uploadEventCoverToR2({ file }) {
  log.info("upload.start", { mimetype: file?.mimetype });
  const fileExt = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" }[String(file.mimetype).toLowerCase()];
  if (!fileExt) throw new Error("bad_mimetype");
  const fileName = `event-covers/cover-${crypto.randomUUID()}.${fileExt}`;

  await r2.send(
    new PutObjectCommand({
      Bucket: process.env.R2_BUCKET_NAME,
      Key: fileName,
      Body: file.buffer,
      ContentType: file.mimetype,
    })
  );

  const url = `${process.env.R2_PUBLIC_URL}/${fileName}`;
  log.info("upload.ok", { key: fileName });
  return url;
};
