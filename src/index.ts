import { WorkerEntrypoint } from 'cloudflare:workers';
import PostalMime from 'postal-mime';
import { logInfo, logWarn, logError, errMsg } from './log.js';
import { addressOf } from './mailboxes.js';
import {
  createBox, ensureSchema, IncomingAttachment, IncomingMail, isBlocked, listBlocked, listBoxes, listMails, markMail,
  readAttachment, readMail, saveMail, setBlocked,
} from './store.js';

export interface Env {
  SERVICES_EMAIL: any;
  // Wrangler secret. HTTP ingestion stays closed while it is not configured.
  EMAIL_INGEST_TOKEN?: string;
}

const MAX_BODY = 25 * 1024 * 1024;

// Email Routing uses the email() handler and never this HTTP route, which is
// public: only a caller holding the shared token may write to the mailbox.
async function isAuthorized(request: Request, env: Env) {
  const expected = env.EMAIL_INGEST_TOKEN;
  if (typeof expected !== 'string' || expected.length < 32) return false;
  const encoder = new TextEncoder();
  const [a, b] = await Promise.all([request.headers.get('authorization') || '', `Bearer ${expected}`]
    .map(async value => new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(value)))));
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

function bytesOf(content: unknown): Uint8Array {
  if (content instanceof ArrayBuffer) return new Uint8Array(content);
  if (ArrayBuffer.isView(content)) return new Uint8Array(content.buffer, content.byteOffset, content.byteLength);
  return new TextEncoder().encode(String(content ?? ''));
}

const joinAddresses = (list: any): string => (Array.isArray(list) ? list : list ? [list] : [])
  .map((item: any) => item?.address || '').filter(Boolean).join(', ');

/** Raw MIME message → what the mailbox stores. */
async function parseMime(raw: any, envelopeFrom: string, envelopeTo: string): Promise<IncomingMail> {
  const mail: any = await PostalMime.parse(raw);
  const list: { key: string; value: string }[] = Array.isArray(mail.headers) ? mail.headers : [];
  const headers: Record<string, string> = {};
  for (const { key, value } of list) headers[key] ??= value;
  // Only the verdict written by Cloudflare counts: a sender can add the same header.
  const verdict = list.find(item => item.key === 'authentication-results')?.value || '';
  return {
    messageId: mail.messageId || '',
    sender: addressOf(mail.from?.address) || addressOf(envelopeFrom) || 'inconnu',
    senderName: mail.from?.name || '',
    recipient: addressOf(envelopeTo) || addressOf(mail.to?.[0]?.address),
    cc: joinAddresses(mail.cc),
    replyTo: joinAddresses(mail.replyTo),
    subject: mail.subject || '',
    text: mail.text || '',
    html: mail.html || '',
    headers,
    authentication: /^\s*mx\.cloudflare\.net\b/i.test(verdict) ? verdict : '',
    attachments: (mail.attachments || []).map((item: any): IncomingAttachment => ({
      name: item.filename || '', type: item.mimeType || 'application/octet-stream', bytes: bytesOf(item.content),
    })),
  };
}

/** JSON or form sent by another provider, with the field names already in use. */
async function parseHttp(request: Request): Promise<IncomingMail> {
  const isJson = (request.headers.get('content-type') || '').includes('application/json');
  const attachments: IncomingAttachment[] = [];
  let fields: any = {};
  if (isJson) {
    fields = await request.json();
    for (const item of Array.isArray(fields.attachments) ? fields.attachments : []) {
      try {
        const bytes = Uint8Array.from(atob(String(item?.base64 || '')), char => char.charCodeAt(0));
        if (bytes.length) attachments.push({ name: String(item.name || ''), type: String(item.format || ''), bytes });
      } catch { /* not base64 */ }
    }
  } else {
    const form: any = await request.formData();
    for (const [key, value] of form.entries()) {
      if (typeof value === 'string') fields[key] = value;
      else attachments.push({ name: value.name || '', type: value.type || '', bytes: new Uint8Array(await value.arrayBuffer()) });
    }
  }
  const from = String(fields.from || fields.sender || '');
  const headers = fields.headers && typeof fields.headers === 'object' ? fields.headers : {};
  return {
    messageId: String(fields.messageId || fields['message-id'] || ''), sender: addressOf(from) || 'inconnu',
    senderName: from.includes('<') ? from.slice(0, from.indexOf('<')).replaceAll('"', '').trim() : '', recipient: addressOf(fields.to),
    cc: String(fields.cc || ''), replyTo: '', subject: String(fields.subject || ''), text: String(fields.text || fields.body || ''),
    html: String(fields.html || ''), headers, authentication: '', attachments,
  };
}

/**
 * Read access to the mailbox. Reachable only through a service binding that
 * names this entrypoint (admin-worker): no public address leads here.
 */
export class Mailbox extends WorkerEntrypoint<Env> {
  // « # » and not « private »: a TypeScript private method stays callable over RPC.
  async #db() {
    await ensureSchema(this.env.SERVICES_EMAIL);
    return this.env.SERVICES_EMAIL;
  }
  async boxes() { return listBoxes(await this.#db()); }
  async createBox(input: unknown) { return createBox(await this.#db(), input); }
  async mails(input: unknown) { return listMails(await this.#db(), input); }
  async mail(input: unknown) { return readMail(await this.#db(), input); }
  async mark(input: unknown) { return markMail(await this.#db(), input); }
  async attachment(input: unknown) { return readAttachment(await this.#db(), input); }
  async blocked() { return listBlocked(await this.#db()); }
  async setBlocked(input: unknown) { return setBlocked(await this.#db(), input); }
}

export default {
  async fetch(request: Request, env: Env) {
    if (!(await isAuthorized(request, env))) return new Response(null, { status: 404 });
    if (request.method !== 'POST') return new Response('Method Not Allowed', { status: 405 });
    if (Number(request.headers.get('content-length')) > MAX_BODY) return new Response(null, { status: 413 });
    let mail: IncomingMail;
    try {
      mail = await parseHttp(request);
    } catch (error) {
      logWarn('email.payload.invalid', { error: errMsg(error) });
      return new Response('Invalid payload', { status: 400 });
    }
    try {
      await ensureSchema(env.SERVICES_EMAIL);
      if (await isBlocked(env.SERVICES_EMAIL, [mail.sender])) return new Response(null, { status: 403 });
      const saved = await saveMail(env.SERVICES_EMAIL, mail);
      logInfo('email.stored', saved);
      return Response.json({ ok: true, id: saved.id }, { status: 201 });
    } catch (error) {
      logError('email.store.failed', { error: errMsg(error) });
      return new Response('Internal Server Error', { status: 500 });
    }
  },

  /** Emails delivered by Cloudflare Email Routing. */
  async email(message: any, env: Env) {
    try {
      const db = env.SERVICES_EMAIL;
      await ensureSchema(db);
      const envelopeFrom = addressOf(message.from);
      if (await isBlocked(db, [envelopeFrom])) { message.setReject('Address not accepted'); return; }
      const mail = await parseMime(message.raw, envelopeFrom, message.to);
      // The displayed sender can differ from the one used for the delivery.
      if (mail.sender !== envelopeFrom && await isBlocked(db, [mail.sender])) { message.setReject('Address not accepted'); return; }
      logInfo('email.stored', await saveMail(db, mail));
    } catch (error) {
      logError('email.store.failed', { error: errMsg(error) });
      // The sender is told: an email must never disappear silently.
      message.setReject('Temporary storage error, please try again later');
    }
  },
};
