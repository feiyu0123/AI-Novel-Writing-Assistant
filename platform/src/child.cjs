const path = require("node:path");
const fs = require("node:fs");
const { DatabaseSync } = require("node:sqlite");
const { hasDurableWork } = require("../../demo/src/sandboxes/activity.cjs");
const server = path.resolve(__dirname, "../../server/dist");
const database = process.env.DATABASE_URL.slice(5);
const lease = new DatabaseSync(".runtime-lease.sqlite");
lease.exec("PRAGMA busy_timeout=2000; BEGIN IMMEDIATE");
if (!fs.existsSync(database)) {
  const schema = fs.readFileSync(path.resolve(__dirname, "../.build/workspace.sql"), "utf8");
  const temp = `${database}.${process.pid}.tmp`;
  const db = new DatabaseSync(temp);
  db.exec(schema);
  db.close();
  fs.renameSync(temp, database);
}
const workspace = require(path.join(server, "platform/deployment/workspace"));
let runtime;
let closing = false;
async function close() {
  if (closing) return;
  closing = true;
  try {
    await runtime?.close();
    await require(path.join(server, "db/prisma")).prisma.$disconnect();
  } finally {
    process.exit(0);
  }
}
process.once("disconnect", close);
process.on("message", (message) => {
  if (message.type === "shutdown") return void close();
  if (message.type === "platform-catalog-updated") workspace.invalidateCatalog();
  if (message.type === "idle" && runtime && !closing) {
    let idle = false;
    try {
      idle = !hasDurableWork(database, { workspaceRag: process.env.RAG_ENABLED === "true" });
    } catch {
      /* fail closed on schema mismatch or lock */
    }
    process.send({ type: "idle", id: message.id, idle });
  }
});
require(path.join(server, "app"))
  .startServer({ host: "127.0.0.1", port: 0, allowLan: false })
  .then((result) => {
    runtime = result;
    process.send({ type: "ready", port: runtime.server.address().port });
  })
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
