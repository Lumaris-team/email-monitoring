// Which table receives an email. Pure functions, covered by test/mailboxes.test.mjs.
//
//   contact@lumaris.fr.eu.org                     → main
//   team@help.lumaris.fr.eu.org                   → help            (once created)
//   alerts.security.lumaris.fr.eu.org             → security        (level next to the domain)
//   yoan@yoan.cloudflare.account.lumaris.fr.eu.org → cloudflare_accounts
//   anything else                                 → others
export const ROOT_DOMAIN = 'lumaris.fr.eu.org';
export const MAIN = 'main';
export const OTHERS = 'others';
export const CLOUDFLARE_ACCOUNTS = 'cloudflare_accounts';
export const SYSTEM_BOXES = [MAIN, OTHERS, CLOUDFLARE_ACCOUNTS];
export const MAX_LEVELS = 3;

const LABEL = /^[a-z](?:[a-z0-9-]{0,38}[a-z0-9])?$/;
const RESERVED = new Set([...SYSTEM_BOXES, 'emails', 'mailboxes', 'blocked_senders', 'mail_attachments', 'mail_state', 'd1_migrations']);

/** « Yoan <yoan@example.com> » or a bare address → lower-case address, or "". */
export function addressOf(value: unknown): string {
  const text = String(value ?? '').trim();
  const inner = text.match(/<([^<>]+)>\s*$/)?.[1] ?? text;
  const address = inner.trim().toLowerCase();
  return /^[^\s@<>,;"]+@[a-z0-9.-]+$/.test(address) && address.length <= 320 ? address : '';
}

/** Labels before the domain, from left to right; null for another domain. */
export function labelsOf(address: string): string[] | null {
  const host = address.slice(address.lastIndexOf('@') + 1);
  if (host === ROOT_DOMAIN) return [];
  return host.endsWith(`.${ROOT_DOMAIN}`) ? host.slice(0, -ROOT_DOMAIN.length - 1).split('.') : null;
}

const isCloudflareAccount = (labels: string[]) => labels.at(-1) === 'account' && labels.at(-2) === 'cloudflare';
const tableOf = (label: string) => label.replaceAll('-', '_');

export function boxForAddress(address: string, boxes: Iterable<string>): string {
  const labels = labelsOf(address);
  if (!labels) return OTHERS;
  if (!labels.length) return MAIN;
  if (isCloudflareAccount(labels)) return CLOUDFLARE_ACCOUNTS;
  const table = tableOf(labels.at(-1) as string);
  return !RESERVED.has(table) && new Set(boxes).has(table) ? table : OTHERS;
}

/** Table for a new subdomain. Throws a readable code when it is refused. */
export function newBox(subdomain: unknown): { subdomain: string; table: string } {
  const name = String(subdomain ?? '').trim().toLowerCase().replace(new RegExp(`\\.?${ROOT_DOMAIN.replaceAll('.', '\\.')}$`), '');
  const labels = name.split('.');
  if (labels.length > MAX_LEVELS) throw new Error('subdomain_too_deep');
  if (!labels.every(label => LABEL.test(label))) throw new Error('subdomain_invalid');
  if (isCloudflareAccount(labels)) return { subdomain: name, table: CLOUDFLARE_ACCOUNTS };
  const table = tableOf(labels.at(-1) as string);
  // SQLite and D1 keep these prefixes for themselves.
  if (RESERVED.has(table) || /^(?:sqlite_|d1_|cf_)/.test(table)) throw new Error('subdomain_reserved');
  return { subdomain: name, table };
}

/** Accepted patterns: one address, or « @domain » (its subdomains included). */
export function blockPattern(value: unknown): string {
  const text = String(value ?? '').trim().toLowerCase();
  if (/^@[a-z0-9](?:[a-z0-9-]*\.)+[a-z]{2,}$/.test(text) && text.length <= 254) return text;
  const address = addressOf(text);
  if (!address) throw new Error('sender_invalid');
  return address;
}

/** Every pattern that would block this sender. */
export function patternsFor(address: string): string[] {
  if (!address) return [];
  const labels = address.slice(address.lastIndexOf('@') + 1).split('.').slice(-10);
  const domains = labels.slice(0, -1).map((_, index) => `@${labels.slice(index).join('.')}`);
  return [address, ...domains];
}
