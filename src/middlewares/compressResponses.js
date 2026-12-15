const compression = require("compression");

// G-10: compressão das respostas do Express (gzip/deflate/br conforme o
// Accept-Encoding). Limite de 1 KB: abaixo disso o cabeçalho custa mais que o
// ganho. O filtro padrão do `compression` já pula tipos não compressíveis
// (imagem, vídeo, zip) e `Cache-Control: no-transform`; aqui também pula
// `text/event-stream`, para um SSE futuro não ficar preso no buffer.
function shouldCompress(req, res) {
  const type = String(res.getHeader("Content-Type") || "");
  if (type.startsWith("text/event-stream")) return false;
  return compression.filter(req, res);
}

function compressResponses() {
  return compression({ threshold: 1024, filter: shouldCompress });
}

module.exports = { compressResponses, shouldCompress };
