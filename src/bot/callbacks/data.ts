import { z } from 'zod';

const posIntStr = z
  .string()
  .regex(/^\d+$/)
  .transform((v) => Number(v))
  .refine((n) => Number.isSafeInteger(n) && n > 0);

const nonNegIntStr = z
  .string()
  .regex(/^\d+$/)
  .transform((v) => Number(v))
  .refine((n) => Number.isSafeInteger(n) && n >= 0);

const tokenStr = z.string().regex(/^[A-Za-z0-9_-]{4,24}$/);

export type CallbackAction =
  | { kind: 'nav'; target: 'prices' | 'watch' | 'help' }
  | { kind: 'req:access' }
  | { kind: 'req:approve'; telegramId: number }
  | { kind: 'req:deny'; telegramId: number }
  | { kind: 'w:refresh' }
  | { kind: 'a:del'; alertId: number }
  | { kind: 'a:snooze'; alertId: number }
  | { kind: 'r:csv'; range: 'today' | '7d' }
  | { kind: 's:toggle'; field: 'digest' | 'notif' }
  | { kind: 'u:page'; page: number }
  | { kind: 'bc:confirm'; token: string }
  | { kind: 'bc:cancel'; token: string }
  | { kind: 'imp:csv'; key: string }
  | { kind: 'imp:cols'; key: string }
  | { kind: 'imp:top'; key: string; colIdx: number }
  | { kind: 'imp:save'; key: string }
  | { kind: 'noop' };

export function parseCallbackData(raw: string): CallbackAction | null {
  if (!raw || raw.length > 64) return null;
  const parts = raw.split(':');
  const [p0, p1, p2] = parts;

  if (raw === 'noop') return { kind: 'noop' };
  if (raw === 'req:access') return { kind: 'req:access' };
  if (raw === 'w:refresh') return { kind: 'w:refresh' };

  if (p0 === 'nav' && parts.length === 2) {
    const t = z.enum(['prices', 'watch', 'help']).safeParse(p1);
    return t.success ? { kind: 'nav', target: t.data } : null;
  }

  if (p0 === 'req' && (p1 === 'approve' || p1 === 'deny') && parts.length === 3) {
    const id = posIntStr.safeParse(p2);
    return id.success ? { kind: `req:${p1}`, telegramId: id.data } : null;
  }

  if (p0 === 'a' && (p1 === 'del' || p1 === 'snooze') && parts.length === 3) {
    const id = posIntStr.safeParse(p2);
    return id.success ? { kind: `a:${p1}`, alertId: id.data } : null;
  }

  if (p0 === 'r' && p1 === 'csv' && parts.length === 3) {
    const range = z.enum(['today', '7d']).safeParse(p2);
    return range.success ? { kind: 'r:csv', range: range.data } : null;
  }

  if (p0 === 's' && p1 === 'toggle' && parts.length === 3) {
    const field = z.enum(['digest', 'notif']).safeParse(p2);
    return field.success ? { kind: 's:toggle', field: field.data } : null;
  }

  if (p0 === 'u' && p1 === 'page' && parts.length === 3) {
    const page = posIntStr.safeParse(p2);
    return page.success ? { kind: 'u:page', page: page.data } : null;
  }

  if (p0 === 'bc' && (p1 === 'confirm' || p1 === 'cancel') && parts.length === 3) {
    const tok = tokenStr.safeParse(p2);
    return tok.success ? { kind: `bc:${p1}`, token: tok.data } : null;
  }

  if (p0 === 'imp' && (p1 === 'csv' || p1 === 'cols' || p1 === 'save') && parts.length === 3) {
    const key = tokenStr.safeParse(p2);
    return key.success ? { kind: `imp:${p1}`, key: key.data } : null;
  }

  if (p0 === 'imp' && p1 === 'top' && parts.length === 4) {
    const key = tokenStr.safeParse(p2);
    const colIdx = nonNegIntStr.safeParse(parts[3]);
    return key.success && colIdx.success
      ? { kind: 'imp:top', key: key.data, colIdx: colIdx.data }
      : null;
  }

  return null;
}

export function isAdminCallback(action: CallbackAction): boolean {
  return (
    action.kind === 'req:approve' ||
    action.kind === 'req:deny' ||
    action.kind === 'u:page' ||
    action.kind === 'bc:confirm' ||
    action.kind === 'bc:cancel'
  );
}
