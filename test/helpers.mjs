import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

export function makeD1() {
  const db = new DatabaseSync(':memory:');
  db.exec(readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'));
  const stmt = (sql, args = []) => ({
    sql, args,
    bind: (...a) => stmt(sql, a),
    async first(col) { const r = db.prepare(sql).get(...args); return r ? (col ? r[col] : { ...r }) : null; },
    async all() { return { results: db.prepare(sql).all(...args).map((r) => ({ ...r })) }; },
    async run() { db.prepare(sql).run(...args); return { success: true }; },
  });
  return {
    prepare: (sql) => stmt(sql),
    async batch(list) {
      db.exec('BEGIN');
      try {
        const out = list.map((s) => /^\s*(SELECT|WITH)/i.test(s.sql) || /RETURNING/i.test(s.sql)
          ? { results: db.prepare(s.sql).all(...s.args).map((r) => ({ ...r })) }
          : (db.prepare(s.sql).run(...s.args), { results: [] }));
        db.exec('COMMIT'); return out;
      } catch (e) { db.exec('ROLLBACK'); throw e; }
    },
  };
}
