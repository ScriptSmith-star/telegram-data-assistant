import { type Context, GrammyError } from 'grammy';
import { type InlineKeyboardMarkup } from 'grammy/types';

export const TELEGRAM_MAX_MESSAGE_LENGTH = 4096;

export function escapeHtml(input: string): string {
  return input
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

export function bold(text: string): string {
  return `<b>${escapeHtml(text)}</b>`;
}

export function italic(text: string): string {
  return `<i>${escapeHtml(text)}</i>`;
}

export function code(text: string): string {
  return `<code>${escapeHtml(text)}</code>`;
}

export function pre(text: string): string {
  return `<pre>${escapeHtml(text)}</pre>`;
}

const TRACKED_TAGS = new Set(['b', 'strong', 'i', 'em', 'u', 's', 'code', 'pre', 'blockquote']);

function updateOpenTags(segment: string, stack: string[]): void {
  const tagRegex = /<\/?([a-zA-Z]+)(?:\s[^>]*)?>/g;
  let match: RegExpExecArray | null;
  while ((match = tagRegex.exec(segment)) !== null) {
    const raw = match[0];
    const name = (match[1] ?? '').toLowerCase();
    if (!TRACKED_TAGS.has(name)) continue;
    if (raw.startsWith('</')) {
      for (let i = stack.length - 1; i >= 0; i--) {
        if (stack[i] === name) {
          stack.splice(i, 1);
          break;
        }
      }
    } else if (!raw.endsWith('/>')) {
      stack.push(name);
    }
  }
}

function closingTagsFor(stack: string[]): string {
  let out = '';
  for (let i = stack.length - 1; i >= 0; i--) {
    out += `</${stack[i]}>`;
  }
  return out;
}

function openingTagsFor(stack: string[]): string {
  return stack.map((t) => `<${t}>`).join('');
}

function findSafeSplitIndex(text: string, limit: number): number {
  if (text.length <= limit) return text.length;

  let idx = text.lastIndexOf('\n\n', limit);
  if (idx >= Math.floor(limit * 0.35)) {
    return adjustOutOfTagAndEntity(text, idx + 1);
  }

  idx = text.lastIndexOf('\n', limit);
  if (idx >= Math.floor(limit * 0.25)) {
    return adjustOutOfTagAndEntity(text, idx + 1);
  }

  idx = text.lastIndexOf(' ', limit);
  if (idx >= Math.floor(limit * 0.25)) {
    return adjustOutOfTagAndEntity(text, idx + 1);
  }

  return adjustOutOfTagAndEntity(text, limit);
}

function adjustOutOfTagAndEntity(text: string, idx: number): number {
  let cut = Math.max(1, Math.min(idx, text.length));

  // Avoid splitting inside an HTML tag <...>
  const lastLt = text.lastIndexOf('<', cut - 1);
  const lastGt = text.lastIndexOf('>', cut - 1);
  if (lastLt > lastGt && lastLt > 0) {
    cut = lastLt;
  }

  // Avoid splitting inside an HTML entity &...;
  const lastAmp = text.lastIndexOf('&', cut - 1);
  const lastSemi = text.lastIndexOf(';', cut - 1);
  if (lastAmp > lastSemi && cut - lastAmp <= 10 && lastAmp > 0) {
    cut = lastAmp;
  }

  return Math.max(1, cut);
}

/**
 * Splits an HTML message into chunks <= maxLen while preserving balanced basic tags across splits.
 */
export function splitMessage(html: string, maxLen: number = TELEGRAM_MAX_MESSAGE_LENGTH): string[] {
  if (maxLen < 64) {
    throw new Error('maxLen must be at least 64');
  }
  if (html.length <= maxLen) {
    return [html];
  }

  const chunks: string[] = [];
  let remaining = html;
  let openStack: string[] = [];

  while (remaining.length > 0) {
    const prefix = openingTagsFor(openStack);
    // Reserve headroom for closing tags if we have to split mid-tag
    const reserve = 64 + openStack.length * 14;
    const budget = Math.max(16, maxLen - prefix.length - reserve);

    if (prefix.length + remaining.length <= maxLen) {
      chunks.push(prefix + remaining);
      break;
    }

    let cut = findSafeSplitIndex(remaining, budget);
    let piece = remaining.slice(0, cut);
    let nextStack = [...openStack];
    updateOpenTags(piece, nextStack);
    let suffix = closingTagsFor(nextStack);

    // Ensure prefix + piece + suffix fits strictly within maxLen
    while (prefix.length + piece.length + suffix.length > maxLen && cut > 1) {
      cut = Math.max(1, cut - Math.max(1, prefix.length + piece.length + suffix.length - maxLen));
      cut = adjustOutOfTagAndEntity(remaining, cut);
      piece = remaining.slice(0, cut);
      nextStack = [...openStack];
      updateOpenTags(piece, nextStack);
      suffix = closingTagsFor(nextStack);
    }

    chunks.push(prefix + piece.trimEnd() + suffix);
    remaining = remaining.slice(cut).replace(/^\n+/, '');
    openStack = nextStack;
  }

  return chunks.filter((c) => c.length > 0);
}

export async function replyHtml(
  ctx: Context,
  html: string,
  options: { replyMarkup?: InlineKeyboardMarkup } = {},
): Promise<void> {
  const chunks = splitMessage(html);
  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i]!;
    const isLast = i === chunks.length - 1;
    await ctx.reply(chunk, {
      parse_mode: 'HTML',
      reply_markup: isLast ? options.replyMarkup : undefined,
      link_preview_options: { is_disabled: true },
    });
  }
}

export async function editHtml(
  ctx: Context,
  html: string,
  options: { replyMarkup?: InlineKeyboardMarkup } = {},
): Promise<void> {
  const truncated =
    html.length <= TELEGRAM_MAX_MESSAGE_LENGTH
      ? html
      : `${splitMessage(html, TELEGRAM_MAX_MESSAGE_LENGTH - 20)[0] ?? ''}\n…`;
  try {
    await ctx.editMessageText(truncated, {
      parse_mode: 'HTML',
      reply_markup: options.replyMarkup,
      link_preview_options: { is_disabled: true },
    });
  } catch (err) {
    if (err instanceof GrammyError && err.error_code === 400 && /not modified/i.test(err.description)) {
      return;
    }
    throw err;
  }
}

export function formatDateTime(ms: number, tz: string = 'UTC'): string {
  try {
    const fmt = new Intl.DateTimeFormat('en-GB', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    });
    const parts = fmt.formatToParts(new Date(ms));
    const get = (type: string): string => parts.find((p) => p.type === type)?.value ?? '00';
    return `${get('year')}-${get('month')}-${get('day')} ${get('hour')}:${get('minute')} ${tz}`;
  } catch {
    return new Date(ms).toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
  }
}

export function formatShortTime(ms: number, tz: string = 'UTC'): string {
  try {
    const fmt = new Intl.DateTimeFormat('en-GB', {
      timeZone: tz,
      month: 'short',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    });
    return fmt.format(new Date(ms));
  } catch {
    return new Date(ms).toISOString().slice(5, 16).replace('T', ' ');
  }
}

export function formatLocalDate(ms: number, tz: string = 'UTC'): string {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  return fmt.format(new Date(ms));
}

export function formatLocalTimeHm(ms: number, tz: string = 'UTC'): {
  date: string;
  hour: number;
  minute: number;
  minutesSinceMidnight: number;
} {
  const fmt = new Intl.DateTimeFormat('en-GB', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  const parts = fmt.formatToParts(new Date(ms));
  const get = (type: string): string => parts.find((p) => p.type === type)?.value ?? '00';
  const hour = Number(get('hour')) % 24;
  const minute = Number(get('minute'));
  return {
    date: `${get('year')}-${get('month')}-${get('day')}`,
    hour,
    minute,
    minutesSinceMidnight: hour * 60 + minute,
  };
}

export function formatRelativeAge(ageMs: number): string {
  const sec = Math.max(0, Math.floor(ageMs / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min} min`;
  const hr = Math.floor(min / 60);
  if (hr < 48) return `${hr}h ${min % 60}m`;
  const days = Math.floor(hr / 24);
  return `${days}d ${hr % 24}h`;
}

export function formatDurationSec(totalSec: number): string {
  const s = Math.max(0, Math.floor(totalSec));
  const d = Math.floor(s / 86_400);
  const h = Math.floor((s % 86_400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rem = s % 60;
  if (d > 0) return `${d}d ${h}h ${m}m`;
  if (h > 0) return `${h}h ${m}m ${rem}s`;
  if (m > 0) return `${m}m ${rem}s`;
  return `${rem}s`;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function formatUserLabel(user: {
  telegram_id: number;
  username?: string | null;
  first_name?: string | null;
}): string {
  const parts: string[] = [];
  if (user.first_name) parts.push(escapeHtml(user.first_name));
  if (user.username) parts.push(`@${escapeHtml(user.username)}`);
  parts.push(code(String(user.telegram_id)));
  return parts.join(' ');
}
