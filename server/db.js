'use strict';
/* Database access through libSQL: a local SQLite file in development, Turso (cloud SQLite) in production.
   Same statements either way; every call is async. */
const fs = require('node:fs');
const path = require('node:path');
const { createClient } = require('@libsql/client');

function openDb({ url, authToken }) {
  if (url.startsWith('file:')) fs.mkdirSync(path.dirname(url.slice(5)), { recursive: true });
  const client = createClient({ url, authToken, intMode: 'number' });
  const run = (sql, args) => client.execute({ sql, args });
  return {
    exec: (sql) => client.executeMultiple(sql),
    batch: (stmts) => client.batch(stmts.map(([sql, args]) => ({ sql, args })), 'write'),
    prepare: (sql) => ({
      get: async (...args) => (await run(sql, args)).rows[0],
      all: async (...args) => (await run(sql, args)).rows,
      run: async (...args) => { const r = await run(sql, args); return { changes: r.rowsAffected, lastInsertRowid: Number(r.lastInsertRowid ?? 0) }; },
    }),
    close: () => client.close(),
  };
}

module.exports = { openDb };
