// Adapter for node:sqlite, used by the CLI and the tests. Node 22.5+.
import { DatabaseSync } from "node:sqlite";

export function openSqlite(path = "ilovemail.db") {
  return new DatabaseSync(path);
}

export function sqliteAdapter(db) {
  return {
    async all(sql, ...params) {
      return db.prepare(sql).all(...params);
    },
    async first(sql, ...params) {
      return db.prepare(sql).get(...params) || null;
    },
    async run(sql, ...params) {
      const result = db.prepare(sql).run(...params);
      return { changes: Number(result?.changes || 0) };
    },
    async exec(sql) {
      db.exec(sql);
    },
  };
}
