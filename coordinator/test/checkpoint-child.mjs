// This local adapter supplies process-persistent checkpoints for fault injection.
import { DatabaseSync } from "node:sqlite";
import { coordinate, initLedger, readVerdict, recordVerdict } from "../coordinator.mjs";
import { assignment, receipt } from "./fixture.mjs";

const [file, mode] = process.argv.slice(2);
const db = new DatabaseSync(file);
db.exec("PRAGMA busy_timeout=8000");
const sql = { exec(statement, ...params) {
  const query = db.prepare(statement);
  if (query.columns().length) return query.all(...params);
  query.run(...params);
  return [];
} };
initLedger(sql);
db.exec("CREATE TABLE IF NOT EXISTS checkpoints (name TEXT PRIMARY KEY, value TEXT NOT NULL)");
db.exec("CREATE TABLE IF NOT EXISTS reads (n INTEGER)");
const step = { async do(name, _options, action) {
  const query = db.prepare("SELECT value FROM checkpoints WHERE name=?");
  const existing = query.get(name);
  if (existing) return JSON.parse(existing.value);
  const result = await action();
  db.prepare("INSERT OR IGNORE INTO checkpoints VALUES (?, ?)").run(name, JSON.stringify(result));
  return JSON.parse(query.get(name).value);
} };
const job = assignment();
if (mode === "reuse-id") job.reference = "OTHER";
const result = await coordinate(job, job.jobId, ["qa123"], step, {
  readReceipts() { db.prepare("INSERT INTO reads VALUES (1)").run(); return [receipt]; },
  record(id, key, entry) {
    const saved = recordVerdict(sql, id, key, entry);
    if (mode === "crash-after-write") process.exit(86);
    return saved;
  },
  read(id) { return readVerdict(sql, id); },
});
console.log(JSON.stringify(result));
