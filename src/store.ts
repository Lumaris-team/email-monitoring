// Mailbox storage in D1: one table per first-level subdomain, listed in the
// `mailboxes` registry. A table name only reaches SQL after being found there.
import { addressOf, blockPattern, boxForAddress, CLOUDFLARE_ACCOUNTS, labelsOf, MAIN, newBox, OTHERS, patternsFor, SYSTEM_BOXES } from './mailboxes.js';
import { errMsg, logInfo, logWarn } from './log.js';

const MAX_TEXT = 100_000;
const MAX_HTML = 400_000;
// A D1 row holds 2 MB at most, and base64 adds a third.
const MAX_ATTACHMENT = 1024 * 1024;
const MAX_ATTACHMENTS_TOTAL = 4 * 1024 * 1024;
// Below the 500 MB of a free D1 database, with room for indexes.
const STORAGE_BUDGET = 400 * 1024 * 1024;
const PAGE = 40;

export interface IncomingAttachment { name: string; type: string; bytes: Uint8Array }
export interface IncomingMail {
  messageId: string; sender: string; senderName: string; recipient: string; cc: string; replyTo: string;
  subject: string; text: string; html: string; headers: Record<string, string>; authentication: string;
  attachments: IncomingAttachment[];
}

const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;

const boxSchema = (table: string) => [
  `CREATE TABLE IF NOT EXISTS ${quote(table)} (
    id TEXT PRIMARY KEY, received_at TEXT NOT NULL, message_id TEXT, sender TEXT NOT NULL, sender_name TEXT,
    recipient TEXT NOT NULL, cc TEXT, reply_to TEXT, subject TEXT, text_body TEXT, html_body TEXT, headers TEXT,
    authentication TEXT, attachment_count INTEGER NOT NULL DEFAULT 0, stored_bytes INTEGER NOT NULL DEFAULT 0,
    important INTEGER NOT NULL DEFAULT 0, read_at TEXT)`,
  `CREATE INDEX IF NOT EXISTS ${quote(`idx_${table}_received`)} ON ${quote(table)}(received_at DESC, id DESC)`,
];

let ready: Promise<void> | null = null;

/** Creates the tables once per Worker instance, then brings in the former table. */
export function ensureSchema(db: any): Promise<void> {
  ready ??= createSchema(db).catch(error => { ready = null; throw error; });
  return ready;
}

async function createSchema(db: any) {
  await db.batch([
    `CREATE TABLE IF NOT EXISTS mailboxes (name TEXT PRIMARY KEY, subdomain TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`,
    `CREATE TABLE IF NOT EXISTS blocked_senders (pattern TEXT PRIMARY KEY, hits INTEGER NOT NULL DEFAULT 0, last_hit_at TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`,
    `CREATE TABLE IF NOT EXISTS mail_attachments (id TEXT PRIMARY KEY, mail_id TEXT NOT NULL, name TEXT NOT NULL, type TEXT NOT NULL,
      size INTEGER NOT NULL, content TEXT)`,
    'CREATE INDEX IF NOT EXISTS idx_mail_attachments_mail ON mail_attachments(mail_id)',
    'CREATE TABLE IF NOT EXISTS mail_state (key TEXT PRIMARY KEY, value TEXT NOT NULL)',
    ...SYSTEM_BOXES.flatMap(boxSchema),
  ].map(sql => db.prepare(sql)));
  await db.batch([[MAIN, '', 'Adresses du domaine principal'], [CLOUDFLARE_ACCOUNTS, 'cloudflare.account', 'Emails des comptes Cloudflare'],
    [OTHERS, '*', 'Sous-domaines sans boîte']].map(row =>
    db.prepare('INSERT OR IGNORE INTO mailboxes (name, subdomain, description) VALUES (?, ?, ?)').bind(...row)));
  await importFormerTable(db).catch(error => logWarn('email.import.failed', { error: errMsg(error) }));
}

// The former worker wrote everything to `emails`. Its rows are copied once;
// the table itself is left untouched.
async function importFormerTable(db: any) {
  if (await db.prepare("SELECT 1 AS done FROM mail_state WHERE key = 'former_table_imported'").first()) return;
  if (await db.prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = 'emails'").first()) {
    const { results } = await db.prepare('SELECT DISTINCT recipients FROM emails LIMIT 1000').all();
    const boxes = new Set(SYSTEM_BOXES);
    for (const { recipients } of results) {
      const address = addressOf(recipients);
      if (address && labelsOf(address)?.length && boxForAddress(address, boxes) === OTHERS) {
        try { boxes.add((await createBox(db, { subdomain: address.slice(address.lastIndexOf('@') + 1) })).name); } catch { /* stays in others */ }
      }
      await db.prepare(`INSERT OR IGNORE INTO ${quote(boxForAddress(address, boxes))}
          (id, received_at, message_id, sender, recipient, cc, subject, text_body, html_body, headers, stored_bytes)
        SELECT id, COALESCE(received_at, ''), message_id, COALESCE(sender, ''), COALESCE(recipients, ''), cc, subject, text_body, html_body, headers,
          LENGTH(COALESCE(text_body, '')) + LENGTH(COALESCE(html_body, '')) + LENGTH(COALESCE(headers, ''))
        FROM emails WHERE recipients IS ?`).bind(recipients).run();
    }
    logInfo('email.import.done', { recipients: results.length });
  }
  await db.prepare("INSERT OR IGNORE INTO mail_state (key, value) VALUES ('former_table_imported', ?)").bind(new Date().toISOString()).run();
}

async function boxNames(db: any): Promise<string[]> {
  return (await db.prepare('SELECT name FROM mailboxes').all()).results.map((row: any) => String(row.name));
}

async function knownBox(db: any, name: unknown): Promise<string> {
  const row = await db.prepare('SELECT name FROM mailboxes WHERE name = ?').bind(String(name ?? '')).first();
  if (!row) throw new Error('mailbox_not_found');
  return String(row.name);
}

// ---------- Reception ----------
export async function isBlocked(db: any, senders: string[]): Promise<boolean> {
  const patterns = [...new Set(senders.flatMap(patternsFor))];
  if (!patterns.length) return false;
  const marks = patterns.map(() => '?').join(', ');
  const { results } = await db.prepare(`UPDATE blocked_senders SET hits = hits + 1, last_hit_at = ?
    WHERE pattern IN (${marks}) RETURNING pattern`).bind(new Date().toISOString(), ...patterns).all();
  return results.length > 0;
}

function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

export async function saveMail(db: any, mail: IncomingMail) {
  const boxes = await boxNames(db);
  const box = boxForAddress(mail.recipient, boxes);
  const id = crypto.randomUUID();
  const text = mail.text.slice(0, MAX_TEXT);
  const html = mail.html.slice(0, MAX_HTML);
  const headers = JSON.stringify(mail.headers).slice(0, 60_000);

  let total = 0;
  const attachments = mail.attachments.slice(0, 50).map(({ name, type, bytes }) => {
    const kept = bytes.length <= MAX_ATTACHMENT && total + bytes.length <= MAX_ATTACHMENTS_TOTAL;
    if (kept) total += bytes.length;
    // A file too large for D1 keeps its name and size.
    return { name: name.slice(0, 250) || 'Sans nom', type: type.slice(0, 120), size: bytes.length, content: kept ? toBase64(bytes) : null };
  });
  const bytes = text.length + html.length + headers.length + attachments.reduce((sum, item) => sum + (item.content?.length ?? 0), 0);

  const write = () => db.batch([
    db.prepare(`INSERT INTO ${quote(box)} (id, received_at, message_id, sender, sender_name, recipient, cc, reply_to, subject, text_body,
        html_body, headers, authentication, attachment_count, stored_bytes) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .bind(id, new Date().toISOString(), mail.messageId.slice(0, 500), mail.sender, mail.senderName.slice(0, 200), mail.recipient,
        mail.cc.slice(0, 2000), mail.replyTo.slice(0, 500), mail.subject.slice(0, 1000), text, html, headers,
        mail.authentication.slice(0, 2000), attachments.length, bytes),
    ...attachments.map(item => db.prepare('INSERT INTO mail_attachments (id, mail_id, name, type, size, content) VALUES (?, ?, ?, ?, ?, ?)')
      .bind(crypto.randomUUID(), id, item.name, item.type, item.size, item.content)),
  ]);

  const used = await usage(db, boxes);
  if (used + bytes > STORAGE_BUDGET) await freeSpace(db, boxes, used + bytes - STORAGE_BUDGET);
  try {
    await write();
  } catch (error) {
    if (!/full|maximum.*size|too large/i.test(errMsg(error))) throw error;
    await freeSpace(db, boxes, Math.max(bytes, 10 * 1024 * 1024));
    await write();
  }
  return { id, box, attachments: attachments.length };
}

async function usage(db: any, boxes: string[]): Promise<number> {
  const sizes = await db.batch(boxes.map(box => db.prepare(`SELECT COALESCE(SUM(stored_bytes), 0) AS bytes FROM ${quote(box)}`)));
  return sizes.reduce((sum: number, result: any) => sum + Number(result.results[0]?.bytes || 0), 0);
}

/** Deletes the oldest emails first, across every box. Important ones are kept. */
async function freeSpace(db: any, boxes: string[], needed: number) {
  let freed = 0;
  let deleted = 0;
  while (freed < needed) {
    const pages = await db.batch(boxes.map(box => db.prepare(
      `SELECT id, received_at, stored_bytes FROM ${quote(box)} WHERE important = 0 ORDER BY received_at, id LIMIT 25`)));
    const oldest = pages.flatMap((page: any, index: number) => page.results.map((row: any) => ({ ...row, box: boxes[index] })))
      .sort((a: any, b: any) => String(a.received_at).localeCompare(String(b.received_at))).slice(0, 25);
    if (!oldest.length) break;
    const batch = [];
    for (const row of oldest) {
      if (freed >= needed) break;
      batch.push(db.prepare('DELETE FROM mail_attachments WHERE mail_id = ?').bind(row.id));
      batch.push(db.prepare(`DELETE FROM ${quote(row.box)} WHERE id = ? AND important = 0`).bind(row.id));
      freed += Math.max(1, Number(row.stored_bytes) || 0);
      deleted++;
    }
    await db.batch(batch);
  }
  logWarn('email.storage.cleaned', { deleted, freed });
}

// ---------- Reading, for admin-worker only ----------
export async function listBoxes(db: any) {
  const { results: boxes } = await db.prepare('SELECT name, subdomain, description, created_at FROM mailboxes ORDER BY created_at, name').all();
  const counts = await db.batch(boxes.map((box: any) => db.prepare(
    `SELECT COUNT(*) AS total, COALESCE(SUM(read_at IS NULL), 0) AS unread, COALESCE(SUM(stored_bytes), 0) AS bytes FROM ${quote(box.name)}`)));
  const rows = boxes.map((box: any, index: number) => ({ ...box, system: SYSTEM_BOXES.includes(box.name), ...counts[index].results[0] }));
  return { boxes: rows, budget: STORAGE_BUDGET };
}

export async function createBox(db: any, input: any) {
  const { subdomain, table } = newBox(input?.subdomain);
  if (table !== CLOUDFLARE_ACCOUNTS) await db.batch(boxSchema(table).map(sql => db.prepare(sql)));
  await db.prepare('INSERT OR IGNORE INTO mailboxes (name, subdomain, description) VALUES (?, ?, ?)')
    .bind(table, subdomain.split('.').at(-1), String(input?.description ?? '').slice(0, 200)).run();
  return { name: table, subdomain };
}

export async function listMails(db: any, input: any) {
  const box = await knownBox(db, input?.box);
  const where: string[] = [];
  const values: unknown[] = [];
  if (input?.filter === 'unread') where.push('read_at IS NULL');
  if (input?.filter === 'important') where.push('important = 1');
  const query = String(input?.query ?? '').trim().slice(0, 100);
  if (query) {
    // INSTR rather than LIKE: D1 limits a LIKE pattern to 50 bytes.
    const columns = ['subject', 'sender', 'sender_name', 'recipient', 'text_body'];
    where.push(`(${columns.map(column => `INSTR(LOWER(${column}), LOWER(?)) > 0`).join(' OR ')})`);
    values.push(...columns.map(() => query));
  }
  const cursor = String(input?.before ?? '').match(/^([\dT:.Z -]{0,40})\|([\da-f-]{1,40})$/i);
  if (cursor) { where.push('(received_at, id) < (?, ?)'); values.push(cursor[1], cursor[2]); }
  const { results } = await db.prepare(`SELECT id, received_at, sender, sender_name, recipient, subject, SUBSTR(text_body, 1, 160) AS preview,
      attachment_count, important, read_at FROM ${quote(box)} ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
    ORDER BY received_at DESC, id DESC LIMIT ${PAGE + 1}`).bind(...values).all();
  const mails = results.slice(0, PAGE);
  const last = mails.at(-1);
  return { mails, next: results.length > PAGE && last ? `${last.received_at}|${last.id}` : null };
}

export async function readMail(db: any, input: any) {
  const box = await knownBox(db, input?.box);
  const id = String(input?.id ?? '');
  const mail = await db.prepare(`SELECT * FROM ${quote(box)} WHERE id = ?`).bind(id).first();
  if (!mail) throw new Error('mail_not_found');
  const { results: attachments } = await db.prepare(
    'SELECT id, name, type, size, content IS NOT NULL AS stored FROM mail_attachments WHERE mail_id = ? ORDER BY rowid').bind(id).all();
  return { ...mail, box, attachments };
}

export async function markMail(db: any, input: any) {
  const box = await knownBox(db, input?.box);
  const changes: string[] = [];
  const values: unknown[] = [];
  if (typeof input?.important === 'boolean') { changes.push('important = ?'); values.push(input.important ? 1 : 0); }
  if (typeof input?.read === 'boolean') { changes.push('read_at = ?'); values.push(input.read ? new Date().toISOString() : null); }
  if (!changes.length) throw new Error('nothing_to_change');
  const result = await db.prepare(`UPDATE ${quote(box)} SET ${changes.join(', ')} WHERE id = ?`).bind(...values, String(input?.id ?? '')).run();
  if (!result.meta?.changes) throw new Error('mail_not_found');
  return { ok: true };
}

export async function readAttachment(db: any, input: any) {
  const row = await db.prepare('SELECT name, type, content FROM mail_attachments WHERE id = ?').bind(String(input?.id ?? '')).first();
  if (!row?.content) throw new Error('attachment_not_found');
  return row;
}

export async function listBlocked(db: any) {
  return { blocked: (await db.prepare('SELECT pattern, hits, last_hit_at, created_at FROM blocked_senders ORDER BY created_at DESC').all()).results };
}

export async function setBlocked(db: any, input: any) {
  const pattern = blockPattern(input?.pattern);
  await (input?.blocked === false
    ? db.prepare('DELETE FROM blocked_senders WHERE pattern = ?').bind(pattern)
    : db.prepare('INSERT OR IGNORE INTO blocked_senders (pattern) VALUES (?)').bind(pattern)).run();
  return { pattern };
}
