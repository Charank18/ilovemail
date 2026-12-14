// Adapter for a Cloudflare D1 binding.
// D1's exec() rejects multi-statement input, so each statement is prepared and
// run on its own. That is also why the schema is plain CREATE ... IF NOT EXISTS.
export function d1Adapter(db) {
  return {
    async all(sql, ...params) {
      const { results } = await db.prepare(sql).bind(...params).all();
      return results || [];
    },
    async first(sql, ...params) {
      return (await db.prepare(sql).bind(...params).first()) || null;
    },
    async run(sql, ...params) {
      const result = await db.prepare(sql).bind(...params).run();
      return { changes: result?.meta?.changes ?? 0 };
    },
    async exec(sql) {
      const statements = String(sql)
        .split(";")
        .map((statement) => statement.trim())
        .filter(Boolean);
      for (const statement of statements) {
        await db.prepare(statement).run();
      }
    },
  };
}
