import PostalMime from 'postal-mime';
import { logInfo, logWarn, logError, errMsg } from './log.js';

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

// Never log the content or the name of an attachment.
const attachmentSummary = (list: any[]) => list.slice(0, 3).map(a => ({ format: a?.format ?? null, size: a?.size ?? null }));

function subdomainFromHost(host: string) {
  if (!host) return '';
  const parts = host.split('.');
  // return first label as subdomain (naive but sufficient for mapping)
  return parts.length > 2 ? parts[0] : '';
}

// Parse RFC-5322 style headers from a raw email string into a simple map.
function parseEmailHeaders(raw: string) {
  const out: Record<string, string> = {};
  if (!raw) return out;
  // Split headers / body
  const split = raw.split(/\r?\n\r?\n/);
  const headerBlock = split.length ? split[0] : raw;
  // Unfold folded header lines (replace CRLF + SP/TAB with a single space)
  const unfolded = headerBlock.replace(/\r?\n[ \t]+/g, ' ');
  const lines = unfolded.split(/\r?\n/);
  for (const line of lines) {
    const idx = line.indexOf(':');
    if (idx === -1) continue;
    const name = line.slice(0, idx).trim().toLowerCase();
    const value = line.slice(idx + 1).trim();
    if (!out[name]) out[name] = value;
  }
  return out;
}

// Extract simple text and html bodies from raw RFC-5322 / MIME message.
function extractTextHtmlFromRaw(raw: string) {
  const result = { text: '', html: '' };
  if (!raw) return result;

  // Try to find a multipart boundary
  const boundaryMatch = raw.match(/boundary="?([^";\r\n]+)"?/i);
  if (boundaryMatch) {
    const boundary = boundaryMatch[1];
    const parts = raw.split(new RegExp('--' + boundary + '(?:--)?\r?\n'));
    // Iterate parts and pick the first text/plain or text/html
    for (const p of parts) {
      if (!p || p.trim().length === 0) continue;
      const headerBodySplit = p.split(/\r?\n\r?\n/);
      if (headerBodySplit.length < 2) continue;
      const hdr = headerBodySplit[0];
      const body = headerBodySplit.slice(1).join('\n\n').trim();
      const ctMatch = hdr.match(/content-type:\s*([^;\r\n]+)/i);
      const ct = ctMatch ? ctMatch[1].toLowerCase().trim() : '';
      if (!result.text && ct.includes('text/plain')) {
        result.text = body;
      }
      if (!result.html && ct.includes('text/html')) {
        result.html = body;
      }
      if (result.text && result.html) break;
    }
    return result;
  }

  // Not multipart: fallback to everything after first blank line
  const split = raw.split(/\r?\n\r?\n/);
  const body = split.length > 1 ? split.slice(1).join('\n\n').trim() : '';
  if (!body) return result;
  // Heuristic: if body contains HTML tags, treat as html, else plain text
  if (/<[a-z][\s\S]*>/i.test(body)) result.html = body;
  else result.text = body;
  return result;
}

function selectDbForSubdomain(subdomain: string, env: Env) {
  // For now there is only one D1: services-email bound to SERVICES_EMAIL.
  // Extend this function to map other subdomains to different D1 bindings.
  return env.SERVICES_EMAIL;
}

function headersToObject(headers: any): Record<string, string> {
  if (!headers) return {};
  if (typeof headers.entries === 'function') {
    return Object.fromEntries(headers.entries()) as Record<string, string>;
  }
  if (typeof headers === 'object') {
    return Object.fromEntries(
      Object.entries(headers).map(([key, value]) => [key.toLowerCase(), String(value)]),
    ) as Record<string, string>;
  }
  return {};
}

function extensionFromFilename(filename: string | null | undefined): string | null {
  if (!filename || typeof filename !== 'string') return null;
  const lastDot = filename.lastIndexOf('.');
  if (lastDot === -1 || lastDot === filename.length - 1) return null;
  return filename.slice(lastDot + 1).toLowerCase();
}

const ATTACHMENT_SIZE_LIMIT = 10 * 1024 * 1024; // 10 MB

function uint8ArrayToBase64(bytes: Uint8Array) {
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const sub = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode.apply(null, Array.prototype.slice.call(sub));
  }
  return btoa(binary);
}

async function readAttachmentContent(att: any): Promise<{ base64: string | null; size: number | null }>{
  try {
    if (att && att.content != null) {
      return await readAttachmentContent(att.content);
    }

    // Determine size if provided
    let size: number | null = null;
    if (typeof att.size === 'number') size = att.size;
    if (!size && typeof att.length === 'number') size = att.length;

    if (ArrayBuffer.isView(att)) {
      const view = att as ArrayBufferView;
      size = view.byteLength;
      if (size !== null && size > ATTACHMENT_SIZE_LIMIT) return { base64: 'Attachment too large', size };
      return { base64: uint8ArrayToBase64(new Uint8Array(view.buffer, view.byteOffset, view.byteLength)), size };
    }

    // If there's an explicit ArrayBuffer-like access
    if (typeof att.arrayBuffer === 'function') {
      const buf = await att.arrayBuffer();
      size = buf.byteLength;
      if (size !== null && size > ATTACHMENT_SIZE_LIMIT) return { base64: 'Attachment too large', size };
      const b64 = uint8ArrayToBase64(new Uint8Array(buf));
      return { base64: b64, size };
    }

    // If it's already an ArrayBuffer or Uint8Array
    if (att instanceof ArrayBuffer) {
      const buf = att as ArrayBuffer;
      size = buf.byteLength;
      if (size !== null && size > ATTACHMENT_SIZE_LIMIT) return { base64: 'Attachment too large', size };
      return { base64: uint8ArrayToBase64(new Uint8Array(buf)), size };
    }
    if (att && att.buffer instanceof ArrayBuffer) {
      const buf = att.buffer as ArrayBuffer;
      size = buf.byteLength;
      if (size !== null && size > ATTACHMENT_SIZE_LIMIT) return { base64: 'Attachment too large', size };
      return { base64: uint8ArrayToBase64(new Uint8Array(buf)), size };
    }

    // If it's a ReadableStream or body-like, use Response to read
    if (att && (typeof att.getReader === 'function' || typeof att.stream === 'function' || typeof att.body === 'object')) {
      const buf = await new Response(att).arrayBuffer();
      size = buf.byteLength;
      if (size !== null && size > ATTACHMENT_SIZE_LIMIT) return { base64: 'Attachment too large', size };
      return { base64: uint8ArrayToBase64(new Uint8Array(buf)), size };
    }

    // If att.data is a base64 string already or a binary string
    // common provider fields containing base64 content
    const maybeBase64 = att && (att.base64 || att.b64 || att.content || att.data);
    if (typeof maybeBase64 === 'string') {
      const maybe = maybeBase64;
      // if contains non-base64 chars, encode it
      if (maybe.length > 100 && /^[A-Za-z0-9+/=\s]+$/.test(maybe)) return { base64: maybe.replace(/\s+/g, ''), size: maybe.length };
      return { base64: btoa(maybe), size: maybe.length };
    }

    return { base64: null, size: size };
  } catch (e) {
    return { base64: null, size: null };
  }
}

async function processAttachmentsArray(arr: any[]): Promise<any[]> {
  // Accept arrays, single objects, or maps of attachments
  if (!arr) return [];
  let items: any[];
  if (Array.isArray(arr)) items = arr;
  else if (typeof arr === 'object') items = Object.values(arr);
  else items = [arr];

  const out: any[] = [];
  for (const a of items) {
    try {
      const name = a && (a.name || a.filename || a.fileName || (a.headers && a.headers['content-disposition'] && (() => {
        const m = String(a.headers['content-disposition']).match(/filename="?([^";]+)"?/);
        return m ? m[1] : null;
      })())) || null;
      const type = a && (a.contentType || a.type || a.mime || (a.headers && (a.headers['content-type'] || a.headers['Content-Type'])) ) || null;
      const format = type || extensionFromFilename(name) || null;
      const { base64, size } = await readAttachmentContent(a);
      let finalSize = size;
      if (!finalSize && typeof a.size === 'number') finalSize = a.size;
      out.push({ base64: base64 === null ? null : base64, format, name: name || null, size: finalSize || null });
    } catch (e) {
      out.push({ base64: null, format: null, name: null, size: null });
    }
  }
  return out;
}

export default {
  async fetch(request: Request, env: Env) {
    if (!(await isAuthorized(request, env))) return new Response(null, { status: 404 });
    if (request.method !== 'POST') {
      return new Response('Method Not Allowed', { status: 405 });
    }
    if (Number(request.headers.get('content-length')) > MAX_BODY) return new Response(null, { status: 413 });

    const host = request.headers.get('host') || '';
    const subdomain = subdomainFromHost(host);
    const db = selectDbForSubdomain(subdomain, env);

    let payload: any = {};
    const ct = request.headers.get('content-type') || '';
    try {
      if (ct.includes('application/json')) {
        payload = await request.json();
      } else {
        const form = await request.formData();
        // Common fields from Email Routing or other providers
        payload.from = form.get('from')?.toString() || form.get('sender')?.toString() || '';
        payload.to = form.get('to')?.toString() || '';
        payload.cc = form.get('cc')?.toString() || '';
        payload.bcc = form.get('bcc')?.toString() || '';
        payload.subject = form.get('subject')?.toString() || '';
        payload.text = form.get('text')?.toString() || form.get('body')?.toString() || '';
        payload.html = form.get('html')?.toString() || '';
        payload.messageId = form.get('message-id')?.toString() || form.get('messageId')?.toString() || '';
        payload.raw = form.get('raw')?.toString() || '';
        // attachments (collect raw File/Blob objects to process later)
        const attachmentsRaw: any[] = [];
        const anyForm = form as any;
        if (typeof anyForm.entries === 'function') {
          for (const entry of anyForm.entries()) {
            const [k, v] = entry as [string, any];
            if (v) {
              // if file-like, push the object so we can read arrayBuffer later
              attachmentsRaw.push(v);
            }
          }
        } else {
          const maybeAttach = anyForm.get ? (anyForm.get('attachment') || anyForm.get('attachments')) : null;
          if (maybeAttach) attachmentsRaw.push(maybeAttach);
        }
        // Inspect raw attachments collected from form
        try {
          logInfo('email.attachments.raw', { count: attachmentsRaw.length, sample: attachmentsRaw.slice(0,3).map(a => ({ type: typeof a, keys: a && typeof a === 'object' ? Object.keys(a).slice(0,5) : null })) });
        } catch (e) {
          logWarn('email.attachments.raw_unserializable', { error: errMsg(e) });
        }
        // process attachments into { base64, format, name, size }
        payload.attachments = await processAttachmentsArray(attachmentsRaw);
        logInfo('email.attachments.processed', { count: payload.attachments.length, sample: attachmentSummary(payload.attachments) });
        // capture headers if sent as a field
        const headersField = form.get('headers')?.toString();
        if (headersField) {
          try { payload.headers = JSON.parse(headersField); } catch { payload.headers = headersField; }
        }
      }
    } catch (e) {
      logWarn('email.payload.invalid', { error: errMsg(e) });
      return new Response('Invalid payload', { status: 400 });
    }

    // Persist into D1
    const id = crypto.randomUUID();
    const received_at = new Date().toISOString();

    const insertSql = `INSERT INTO emails (id, received_at, message_id, sender, recipients, cc, bcc, subject, text_body, html_body, headers, attachments, raw, size, subdomain)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;
    const stmt = db.prepare(insertSql);

    const recipients = payload.to || '';
    const size = payload.size || 0;
    try {
      const rawToStore = (payload.text || payload.html) ? '' : (payload.raw || '');
      const params = [
        id,
        received_at,
        payload.messageId || '',
        payload.from || '',
        recipients,
        payload.cc || '',
        payload.bcc || '',
        payload.subject || '',
        payload.text || '',
        payload.html || '',
        JSON.stringify(payload.headers || {}),
        JSON.stringify(payload.attachments || []),
        rawToStore,
        size,
        subdomain,
      ];

      const placeholderCount = (insertSql.match(/\?/g) || []).length;
      if (placeholderCount !== params.length) {
        logError('email.store.failed', { reason: 'param_mismatch', placeholderCount, paramsLength: params.length, id });
        return new Response('Internal Server Error', { status: 500 });
      }

      const res = await stmt.bind(...params).run();
      logInfo('email.stored', { id, subdomain, messageId: payload.messageId, size, changes: res?.meta?.changes ?? null });
      return new Response(JSON.stringify({ ok: true, id }), { status: 201, headers: { 'content-type': 'application/json' } });
    } catch (e) {
      logError('email.store.failed', { id, subdomain, error: errMsg(e) });
      return new Response('Internal Server Error', { status: 500 });
    }
  }
,

  // Handle incoming emails from Email Routing
  async email(message: any, env: Env, ctx: any) {
    try {
      // Quick diagnostics: ensure the D1 binding is present in `env`.
      if (!env || !env.SERVICES_EMAIL) {
        logError('email.handler.failed', { reason: 'SERVICES_EMAIL binding missing' });
        return;
      }
      const toField = Array.isArray(message.to) ? (message.to[0] || '') : (message.to || '');
      const fromField = message.from || '';
      const headerMap = headersToObject(message.headers);
      const subject = message.subject || message.headers?.get?.('subject') || headerMap['subject'] || '';
      const text = message.text || '';
      const html = message.html || '';
      const headers = message.headers || {};
      const host = toField.split('@')[1] || '';
      const subdomain = subdomainFromHost(host);
      const db = selectDbForSubdomain(subdomain, env);

      const id = crypto.randomUUID();
      const received_at = new Date().toISOString();

      const insertSql = `INSERT INTO emails (id, received_at, message_id, sender, recipients, cc, bcc, subject, text_body, html_body, headers, attachments, raw, size, subdomain)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;
      const stmt = db.prepare(insertSql);

      const messageId = message.messageId || message['message-id'] || message.headers?.get?.('message-id') || headerMap['message-id'] || '';
      const recipients = toField || '';
      const size = message.size || 0;

      // Helper to read ReadableStream to string when present
      async function streamToString(s: any) {
        try {
          if (!s) return '';
          // Use Response to consume a ReadableStream or other body-like object
          return await new Response(s).text();
        } catch (err) {
          return '';
        }
      }

      // Parse the raw MIME email. Cloudflare's email() handler does not expose
      // a message.attachments property; attachments come from the MIME parser.
      const parsedEmail = await PostalMime.parse(message.raw);

      // Inspect raw attachments parsed from MIME
      try {
        const parsedAttachments = Array.isArray(parsedEmail.attachments) ? parsedEmail.attachments : [];
        if (Array.isArray(parsedAttachments)) {
          logInfo('email.attachments.mime_raw', { count: parsedAttachments.length, sample: parsedAttachments.slice(0,3).map((a: any) => ({ keys: a && typeof a === 'object' ? Object.keys(a).slice(0,5) : null, filename: a?.filename || a?.name || null, contentType: a?.contentType || a?.mimeType || null })) });
        } else {
          logInfo('email.attachments.mime_raw', { non_array: true, type: typeof parsedAttachments });
        }
      } catch (e) {
        logWarn('email.attachments.mime_raw_unserializable', { error: errMsg(e) });
      }
      // Process attachments into full objects with base64 (or "Attachment too large")
      const sanitizedAttachments = await processAttachmentsArray(parsedEmail.attachments || []);
      logInfo('email.attachments.processed', { count: sanitizedAttachments.length, sample: attachmentSummary(sanitizedAttachments) });

      // Ensure raw is a string (Email Routing may supply a ReadableStream)
      let rawString = '';
      if (typeof message.raw === 'string') {
        rawString = message.raw;
      } else if (message.raw && (typeof message.raw.getReader === 'function' || typeof message.raw.stream === 'function')) {
        rawString = await streamToString(message.raw);
      } else if (message.raw && typeof message.raw === 'object') {
        // fallback: try Response
        rawString = await streamToString(message.raw);
      }

      // If some fields are missing, try to parse headers from raw and merge
      const parsedFromRaw = parseEmailHeaders(rawString || '');
      const mergedHeaders = Object.assign({}, headerMap || {}, parsedFromRaw || {});
      const finalFrom = fromField || headerMap['from'] || parsedFromRaw['from'] || '';
      const finalSubject = subject || headerMap['subject'] || parsedFromRaw['subject'] || '';
      const finalMessageId = messageId || headerMap['message-id'] || parsedFromRaw['message-id'] || '';
      const finalRecipients = recipients || headerMap['to'] || parsedFromRaw['to'] || '';

      // Extract text/html parts from raw and use as fallback when `text`/`html` are missing.
      const extracted = extractTextHtmlFromRaw(rawString || '');
      const parsedText = parsedEmail.text || '';
      const parsedHtml = parsedEmail.html || '';
      // Limit stored body lengths to a practical size
      const MAX_TEXT = 5000;
      const MAX_HTML = 20000;
      const textCandidate = text || parsedText || extracted.text || '';
      const htmlCandidate = html || parsedHtml || extracted.html || '';
      const finalText = textCandidate.length > MAX_TEXT ? textCandidate.slice(0, MAX_TEXT) : textCandidate;
      const finalHtml = htmlCandidate.length > MAX_HTML ? htmlCandidate.slice(0, MAX_HTML) : htmlCandidate;

      // Decide whether to persist raw: only store raw if both text and html are empty
      const rawToStore = (finalText || finalHtml) ? '' : (rawString || '');
      // Discard rawString variable to avoid accidental logging later
      rawString = '';

      try {
        const params = [
          id,
          received_at,
          finalMessageId,
          finalFrom,
          finalRecipients,
          message.cc || message.headers?.get?.('cc') || headerMap['cc'] || parsedFromRaw['cc'] || '',
          message.bcc || message.headers?.get?.('bcc') || headerMap['bcc'] || parsedFromRaw['bcc'] || '',
          finalSubject,
          finalText,
          finalHtml,
          JSON.stringify(mergedHeaders || {}),
          JSON.stringify(sanitizedAttachments || []),
          rawToStore,
          size,
          subdomain,
        ];
        const placeholderCount = (insertSql.match(/\?/g) || []).length;
        if (placeholderCount !== params.length) {
          logError('email.store.failed', { reason: 'param_mismatch', placeholderCount, paramsLength: params.length, id });
        } else {
          const res = await stmt.bind(...params).run();
          logInfo('email.stored', { id, subdomain, messageId, size, changes: res?.meta?.changes ?? null });
        }
      } catch (innerErr) {
        logError('email.store.failed', { id, subdomain, error: errMsg(innerErr) });
      }
    } catch (e) {
      logError('email.handler.failed', { error: errMsg(e) });
    }
  }
}
