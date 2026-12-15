import { type AssetInfo, type AssetKind } from '../../services/market/assets.js';
import { type Quote } from '../../services/market/types.js';
import { formatRelativeAge } from './html.js';

const SPARK_BLOCKS = ['▁', '▂', '▃', '▄', '▅', '▆', '▇', '█'] as const;

export function formatWithCommas(numStr: string): string {
  const [intPart = '0', fracPart] = numStr.split('.');
  const formattedInt = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return fracPart !== undefined ? `${formattedInt}.${fracPart}` : formattedInt;
}

export function formatDecimalTrimmed(value: number, maxDecimals: number, minDecimals = 0): string {
  if (!Number.isFinite(value)) return '—';
  const fixed = value.toFixed(Math.min(12, Math.max(0, maxDecimals)));
  const [intPart = '0', fracPart] = fixed.split('.');
  if (!fracPart) return formatWithCommas(intPart);
  let end = fracPart.length;
  while (end > minDecimals && fracPart[end - 1] === '0') {
    end--;
  }
  const trimmed = fracPart.slice(0, end);
  return trimmed.length > 0 ? `${formatWithCommas(intPart)}.${trimmed}` : formatWithCommas(intPart);
}

/**
 * Adaptive decimal formatting:
 * - BTC / large crypto >= 10: 2 dp
 * - mid crypto [1, 10): 3 dp
 * - small values [0.001, 1): 4 dp (up to 6 sig digits)
 * - tiny values < 0.001: up to 8 sig digits (no scientific notation)
 * - fiat < 100: 4 dp (e.g. EUR 0.9200)
 * - fiat [100, 10000): 2 dp (e.g. JPY 152.00)
 * - fiat >= 10000: 0 dp (e.g. IRR 600,000)
 */
export function formatPrice(value: number, kind: AssetKind): string {
  if (!Number.isFinite(value)) return '—';
  const abs = Math.abs(value);
  if (abs === 0) return kind === 'fiat' ? '0.0000' : '0.00';

  if (abs < 0.001) {
    const exp = Math.floor(Math.log10(abs));
    const decimals = Math.min(12, Math.max(4, -exp + 7));
    return formatDecimalTrimmed(value, decimals, 4);
  }

  if (kind === 'fiat') {
    if (abs >= 10_000) return formatDecimalTrimmed(value, 0, 0);
    if (abs >= 100) return formatDecimalTrimmed(value, 2, 2);
    return formatDecimalTrimmed(value, 4, 4);
  }

  // crypto
  if (abs >= 10) return formatDecimalTrimmed(value, 2, 2);
  if (abs >= 1) return formatDecimalTrimmed(value, 3, 2);
  return formatDecimalTrimmed(value, 6, 4);
}

export function formatAssetValue(value: number, asset: AssetInfo): string {
  if (asset.symbol === 'USD') return `$${formatDecimalTrimmed(value, 2, 2)}`;
  if (asset.kind === 'crypto') return `${formatPrice(value, 'crypto')} USD`;
  return `${formatPrice(value, 'fiat')} ${asset.symbol}`;
}

export function formatConvertedAmount(value: number, asset: AssetInfo): string {
  if (asset.kind === 'crypto') {
    const abs = Math.abs(value);
    if (abs >= 100) return formatDecimalTrimmed(value, 4, 2);
    if (abs >= 1) return formatDecimalTrimmed(value, 6, 2);
    if (abs >= 0.0001) return formatDecimalTrimmed(value, 8, 2);
    return formatDecimalTrimmed(value, 10, 4);
  }
  if (asset.symbol === 'IRR' || asset.symbol === 'JPY') {
    return formatDecimalTrimmed(value, 2, 0);
  }
  return formatDecimalTrimmed(value, 2, 2);
}

export function formatChangePct(pct: number | null, options: { emoji?: boolean } = {}): string {
  const withEmoji = options.emoji ?? true;
  if (pct === null || !Number.isFinite(pct)) return withEmoji ? '⚪ —' : '—';
  const absStr = Math.abs(pct).toFixed(2);
  if (pct > 0.005) {
    return withEmoji ? `🟢 ▲ +${absStr}%` : `▲ +${absStr}%`;
  }
  if (pct < -0.005) {
    return withEmoji ? `🔴 ▼ -${absStr}%` : `▼ -${absStr}%`;
  }
  return withEmoji ? '⚪ ─ 0.00%' : '─ 0.00%';
}

export function formatQuoteLabels(quote: Quote): string[] {
  const labels: string[] = [];
  if (quote.isDemo || quote.source === 'demo') {
    labels.push('(demo data)');
  }
  if (quote.stale) {
    const age = formatRelativeAge(quote.staleAgeMs ?? 0);
    labels.push(`⚠️ stale — data is ${age} old`);
  }
  return labels;
}

export function alignTable(
  headers: string[],
  rows: string[][],
  align: Array<'left' | 'right'> = [],
): string {
  const widths = headers.map((h, i) => {
    let w = h.length;
    for (const r of rows) {
      w = Math.max(w, (r[i] ?? '').length);
    }
    return w;
  });

  const pad = (val: string, idx: number): string => {
    const w = widths[idx] ?? 0;
    return align[idx] === 'right' ? val.padStart(w, ' ') : val.padEnd(w, ' ');
  };

  const headerLine = headers.map(pad).join('  ');
  const sepLine = widths.map((w) => '─'.repeat(w)).join('  ');
  const bodyLines = rows.map((r) => headers.map((_, i) => pad(r[i] ?? '', i)).join('  '));

  return [headerLine, sepLine, ...bodyLines].join('\n');
}

export function buildSparkline(values: number[], width = 10): string {
  if (values.length === 0) return '─';
  if (values.length === 1) return '▄';

  const sampled: number[] = [];
  if (values.length <= width) {
    sampled.push(...values);
  } else {
    for (let i = 0; i < width; i++) {
      const start = Math.floor((i * values.length) / width);
      const end = Math.max(start + 1, Math.floor(((i + 1) * values.length) / width));
      let sum = 0;
      let count = 0;
      for (let j = start; j < end; j++) {
        const v = values[j];
        if (v !== undefined) {
          sum += v;
          count++;
        }
      }
      sampled.push(count > 0 ? sum / count : (values[start] ?? 0));
    }
  }

  let min = Infinity;
  let max = -Infinity;
  for (const v of sampled) {
    if (v < min) min = v;
    if (v > max) max = v;
  }

  if (max === min) {
    return '▄'.repeat(sampled.length);
  }

  return sampled
    .map((v) => {
      const ratio = (v - min) / (max - min);
      const idx = Math.min(SPARK_BLOCKS.length - 1, Math.max(0, Math.round(ratio * (SPARK_BLOCKS.length - 1))));
      return SPARK_BLOCKS[idx];
    })
    .join('');
}
