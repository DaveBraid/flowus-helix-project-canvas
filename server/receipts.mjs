import { DatabaseSync } from 'node:sqlite';
import { closeSync, openSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// 只允许显式初始化。挂载丢失时不能启用一份空账本再复制。
export function initialize(path) {
  closeSync(openSync(path, 'wx', 0o600));
  const db = new DatabaseSync(path);
  try { db.exec('CREATE TABLE receipts (id TEXT PRIMARY KEY, value TEXT NOT NULL)'); }
  finally { db.close(); }
}

export function openReceipts(path) {
  if (!statSync(path).isFile()) throw new Error('Missing receipt file');
  const db = new DatabaseSync(path);
  db.exec('PRAGMA synchronous=FULL');
  const get = db.prepare('SELECT value FROM receipts WHERE id=?');
  const insert = db.prepare('INSERT INTO receipts VALUES (?,?)');
  const update = db.prepare('UPDATE receipts SET value=? WHERE id=?');
  return {
    get(id) { const row = get.get(id); return row && JSON.parse(row.value); },
    reserve(entry) { insert.run(entry.requestId, JSON.stringify(entry)); },
    save(entry) {
      if (update.run(JSON.stringify(entry), entry.requestId).changes !== 1) throw new Error('Missing receipt');
    },
    close() { db.close(); },
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url) && process.argv[2] === '--init') initialize(process.argv[3]);
