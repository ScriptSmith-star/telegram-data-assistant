const SENSITIVE_KEY_NAMES = new Set([
  'bottoken',
  'bot_token',
  'token',
  'accesstoken',
  'access_token',
  'refreshtoken',
  'refresh_token',
  'apikey',
  'api_key',
  'x-api-key',
  'x_api_key',
  'authorization',
  'proxy-authorization',
  'webhooksecret',
  'webhook_secret',
  'x-telegram-bot-api-secret-token',
  'sessionsecret',
  'session_secret',
  'password',
  'passwd',
  'pwd',
  'secret',
  'piisalt',
  'pii_salt',
  'ledgerclean_pii_salt',
  'cookie',
  'set-cookie',
  'privatekey',
  'private_key',
]);

const TG_BOT_URL_RE = /(https?:\/\/api\.telegram\.org\/(?:file\/)?)bot\d{5,15}:[A-Za-z0-9_-]{8,}/gi;
const TG_BOT_TOKEN_RE = /\b\d{6,15}:AA[A-Za-z0-9_-]{20,}\b/g;
const AUTH_SCHEME_RE = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi;
const KV_SECRET_RE =
  /\b(x-telegram-bot-api-secret-token|x-api-key|api[_-]?key|authorization|webhook[_-]?secret|bot[_-]?token|session[_-]?secret|access[_-]?token|refresh[_-]?token|pii[_-]?salt|password|passwd|pwd|secret|token)(\s*[:=]\s*)(?:"([^"\r\n]{6,})"|'([^'\r\n]{6,})'|([^\s,'";\]}\r\n]{6,}))/gi;
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const CARD_RE = /\b[3-6](?:[ -]?\d){12,18}\b/g;
const PHONE_RE = /(?<!\d)(?:\+?\d[\d\s().-]{7,18}\d)(?!\d)/g;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const MAX_DEPTH = 10;

export function isSensitiveKey(key: string): boolean {
  const lower = key.toLowerCase();
  if (SENSITIVE_KEY_NAMES.has(lower)) return true;
  const compact = lower.replace(/[^a-z0-9]/g, '');
  return (
    SENSITIVE_KEY_NAMES.has(compact) ||
    compact.endsWith('secret') ||
    compact.endsWith('password') ||
    compact.endsWith('passwd') ||
    compact.endsWith('apikey') ||
    compact.endsWith('bottoken') ||
    compact.endsWith('piisalt')
  );
}

/**
 * Redacts credentials, Telegram bot tokens (including embedded URLs),
 * authorization headers/values, and common raw PII patterns from free text.
 */
export function redactText(input: string): string {
  if (!input) return input;
  let out = input.replace(TG_BOT_URL_RE, '$1bot[REDACTED]');
  out = out.replace(TG_BOT_TOKEN_RE, '[REDACTED_BOT_TOKEN]');
  out = out.replace(AUTH_SCHEME_RE, '$1 [REDACTED]');
  out = out.replace(KV_SECRET_RE, (_m, key: string, sep: string) => `${key}${sep}[REDACTED]`);
  out = out.replace(EMAIL_RE, (match) => {
    const [local = '', domain = ''] = match.split('@');
    if (local.includes('***') || domain.includes('***') || local === '*') return match;
    return '[REDACTED_EMAIL]';
  });
  out = out.replace(CARD_RE, '[REDACTED_CARD]');
  out = out.replace(PHONE_RE, (token) => {
    if (ISO_DATE_RE.test(token.trim())) return token;
    const digits = token.replace(/\D/g, '');
    if (digits.length >= 9 && digits.length <= 15 && /[+\s\-()]/.test(token)) {
      return '[REDACTED_PHONE]';
    }
    return token;
  });
  return out;
}

export function redactUnknown(value: unknown, depth = 0, seen = new WeakSet<object>()): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return redactText(value);
  if (typeof value !== 'object') return value;
  if (depth >= MAX_DEPTH) return '[REDACTED_DEPTH]';
  if (seen.has(value)) return '[Circular]';
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((item) => redactUnknown(item, depth + 1, seen));
  }

  if (value instanceof Date) {
    return value.toISOString();
  }

  if (value instanceof Error) {
    const out: Record<string, unknown> = {
      name: value.name,
      message: redactText(value.message),
    };
    if (value.stack) out.stack = redactText(value.stack);
    const errWithCause = value as Error & { cause?: unknown; code?: unknown };
    if (errWithCause.code !== undefined) out.code = redactUnknown(errWithCause.code, depth + 1, seen);
    if (errWithCause.cause !== undefined) out.cause = redactUnknown(errWithCause.cause, depth + 1, seen);
    return out;
  }

  const record = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(record)) {
    if (isSensitiveKey(k)) {
      out[k] = '[REDACTED]';
    } else {
      out[k] = redactUnknown(v, depth + 1, seen);
    }
  }
  return out;
}
