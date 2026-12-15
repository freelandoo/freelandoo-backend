// Entrada de produção: migrations e depois o servidor, no MESMO processo Node.
//
// Antes era `npm start` → `sh -c "node run-migrations.js && node index.js"`: o
// SIGTERM do deploy parava no npm/sh e o servidor morria sem desligar direito.
// Aqui o Node é o processo principal do contêiner e recebe o sinal.
const path = require("path");
const { spawnSync } = require("child_process");

const root = path.join(__dirname, "..");
const r = spawnSync(process.execPath, [path.join(root, "run-migrations.js")], {
  cwd: root,
  stdio: "inherit",
});
if (r.status !== 0) process.exit(r.status || 1);

require(path.join(root, "index.js"));
