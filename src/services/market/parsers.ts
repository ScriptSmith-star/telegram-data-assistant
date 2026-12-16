import { type AlertDirection, type AlertMode } from '../../db/types.js';
import { getAsset, normalizeSymbol, suggestSymbols } from './assets.js';

export const MAX_AMOUNT = 1e12;

export type ParseResult<T> =
  | { ok: true; value: T }
  | { ok: false; message: string; suggestions?: string[] };

export interface ParsedConvert {
  amount: number;
  from: string;
  to: string;
}

export interface ParsedAlert {
  symbol: string;
  direction: AlertDirection;
  threshold: number;
  mode: AlertMode;
}

/**
 * Parses a positive user-supplied number such as:
 * "100", "0.5", "1,000.50", "1 000", "1 000.25", "$50,000"
 */
export function parsePositiveNumber(raw: string): number | null {
  let cleaned = raw.trim().replace(/^[$€£¥]/, '').replace(/\s+/g, '');
  if (!cleaned) return null;

  // Reject clearly non-numeric chars (allow digits, dot, comma, leading +/-)
  if (!/^[+-]?[\d.,]+$/.test(cleaned)) return null;

  const hasComma = cleaned.includes(',');
  const hasDot = cleaned.includes('.');

  if (hasComma && hasDot) {
    // Whichever appears last is the decimal separator
    const lastComma = cleaned.lastIndexOf(',');
    const lastDot = cleaned.lastIndexOf('.');
    if (lastDot > lastComma) {
      // 1,234.56
      cleaned = cleaned.replaceAll(',', '');
    } else {
      // 1.234,56
      cleaned = cleaned.replaceAll('.', '').replace(',', '.');
    }
  } else if (hasComma) {
    const parts = cleaned.split(',');
    const lastPart = parts[parts.length - 1] ?? '';
    if (parts.length === 2 && lastPart.length !== 3) {
      // 0,5 or 12,50 -> decimal comma
      cleaned = cleaned.replace(',', '.');
    } else if (parts.slice(1).every((p) => p.length === 3)) {
      // 1,000 or 1,000,000 -> thousands separator
      cleaned = cleaned.replaceAll(',', '');
    } else {
      return null;
    }
  } else if (hasDot) {
    const dotCount = (cleaned.match(/\./g) ?? []).length;
    if (dotCount > 1) return null;
  }

  const num = Number(cleaned);
  if (!Number.isFinite(num) || num <= 0 || num > MAX_AMOUNT) return null;
  return num;
}

/**
 * Parses `/convert` arguments:
 * - "100 usd eur"
 * - "100 USD to EUR"
 * - "1,000.50 usd eur"
 * - "1 000 usd eur"
 * - "0.5 BTC -> EUR"
 */
export function parseConvertInput(raw: string): ParseResult<ParsedConvert> {
  const trimmed = raw.trim();
  if (!trimmed) {
    return {
      ok: false,
      message: 'Usage: /convert <amount> <FROM> <TO>\nExample: /convert 0.5 BTC EUR',
    };
  }

  // Match leading numeric expression (digits, commas, dots, optional spaces between digit groups)
  // followed by FROM, optional connector (to|in|->|=>|into), followed by TO.
  const match =
    /^([+-]?[$€£¥]?\d[\d\s.,]*)\s+([A-Za-z0-9]{1,12})(?:\s+(?:to|in|into|->|=>|=)\s+|\s+)([A-Za-z0-9]{1,12})$/i.exec(
      trimmed,
    );

  if (!match) {
    return {
      ok: false,
      message:
        'Could not parse conversion input.\nUsage: /convert <amount> <FROM> <TO>\nExamples: /convert 100 USD EUR · /convert 0.5 BTC to EUR · /convert 1,000.50 usd eur',
    };
  }

  const [, amountRaw = '', fromRaw = '', toRaw = ''] = match;
  const amount = parsePositiveNumber(amountRaw);
  if (amount === null) {
    return {
      ok: false,
      message: `Amount must be a finite number greater than 0 and at most 1,000,000,000,000 (1e12).`,
    };
  }

  const from = normalizeSymbol(fromRaw);
  const to = normalizeSymbol(toRaw);

  if (!getAsset(from)) {
    const suggestions = suggestSymbols(fromRaw);
    const hint = suggestions.length > 0 ? ` Did you mean: ${suggestions.join(', ')}?` : '';
    return { ok: false, message: `Unknown symbol "${fromRaw}".${hint}`, suggestions };
  }
  if (!getAsset(to)) {
    const suggestions = suggestSymbols(toRaw);
    const hint = suggestions.length > 0 ? ` Did you mean: ${suggestions.join(', ')}?` : '';
    return { ok: false, message: `Unknown symbol "${toRaw}".${hint}`, suggestions };
  }

  return { ok: true, value: { amount, from, to } };
}

/**
 * Parses `/alert` arguments:
 * - "BTC > 70000"
 * - "BTC>70000"
 * - "eur below 0.9 repeat"
 * - "ETH above 3,500"
 */
export function parseAlertInput(raw: string): ParseResult<ParsedAlert> {
  const trimmed = raw.trim();
  if (!trimmed) {
    return {
      ok: false,
      message:
        'Usage: /alert <SYMBOL> <above|below|>|<> <value> [repeat]\nExamples: /alert BTC > 70000 · /alert EUR below 0.9 repeat',
    };
  }

  // Normalize compact operators like "BTC>70000" or "BTC>=70000"
  const normalized = trimmed.replace(/\s*(>=|<=|>|<)\s*/g, ' $1 ');
  const match =
    /^([A-Za-z0-9]{1,12})\s+(above|below|>=|<=|>|<)\s+([+-]?[$€£¥]?\d[\d\s.,]*?)(?:\s+(repeat|once))?$/i.exec(
      normalized,
    );

  if (!match) {
    return {
      ok: false,
      message:
        'Invalid alert syntax.\nUsage: /alert <SYMBOL> <above|below|>|<> <value> [repeat]\nExample: /alert BTC > 70000',
    };
  }

  const [, symRaw = '', opRaw = '', valueRaw = '', modeRaw = 'once'] = match;
  const symbol = normalizeSymbol(symRaw);
  if (!getAsset(symbol)) {
    const suggestions = suggestSymbols(symRaw);
    const hint = suggestions.length > 0 ? ` Did you mean: ${suggestions.join(', ')}?` : '';
    return { ok: false, message: `Unknown symbol "${symRaw}".${hint}`, suggestions };
  }

  const opLower = opRaw.toLowerCase();
  const direction: AlertDirection =
    opLower === 'above' || opLower === '>' || opLower === '>=' ? 'above' : 'below';

  const threshold = parsePositiveNumber(valueRaw);
  if (threshold === null) {
    return {
      ok: false,
      message: 'Threshold must be a finite positive number (≤ 1e12).',
    };
  }

  const mode: AlertMode = modeRaw.toLowerCase() === 'repeat' ? 'repeat' : 'once';
  return { ok: true, value: { symbol, direction, threshold, mode } };
}
