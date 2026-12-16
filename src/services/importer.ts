import crypto from 'node:crypto';
import { parse } from 'csv-parse/sync';
import { code, escapeHtml, pre } from '../bot/format/html.js';
import { alignTable } from '../bot/format/market.js';

export const MAX_IMPORT_BYTES = 1_048_576; // 1 MB
export const MAX_IMPORT_ROWS = 100_000;

export const ALLOWED_MIME_TYPES = new Set([
  'text/csv',
  'text/tab-separated-values',
  'text/plain',
]);

export const ALLOWED_EXTENSIONS = new Set(['.csv', '.tsv', '.txt']);

const MISSING_TOKENS = new Set(['', 'null', 'na', 'n/a', 'nan', 'none', '-']);
const TRUE_TOKENS = new Set(['true', 'yes']);
const FALSE_TOKENS = new Set(['false', 'no']);

export type ImportErrorCode = 'TOO_LARGE' | 'UNSUPPORTED_TYPE' | 'BINARY' | 'EMPTY' | 'PARSE_ERROR';

export class CsvImportError extends Error {
  constructor(
    public readonly code: ImportErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'CsvImportError';
  }
}

export type InferredColumnType = 'number' | 'date' | 'boolean' | 'text';

export interface TopValue {
  value: string;
  count: number;
}

export interface NumericStats {
  min: number;
  max: number;
  mean: number;
  median: number;
  sum: number;
  stdDev: number;
  outlierCount: number;
  convention: 'us' | 'eu';
  isPercent: boolean;
}

export interface DateStats {
  min: string;
  max: string;
  formatHint: string;
}

export interface BooleanStats {
  trueCount: number;
  falseCount: number;
}

export interface ColumnStats {
  name: string;
  type: InferredColumnType;
  count: number;
  missing: number;
  missingPct: number;
  distinct: number;
  topValues: TopValue[];
  numeric?: NumericStats;
  date?: DateStats;
  boolean?: BooleanStats;
}

export interface CsvAnalysisSummary {
  filename: string;
  delimiter: string;
  hasHeader: boolean;
  rows: number;
  columns: number;
  truncated: boolean;
  duplicateRows: number;
  columnStats: ColumnStats[];
  insights: string[];
}

export function isAllowedImportFile(filename?: string, mimeType?: string): boolean {
  if (mimeType && ALLOWED_MIME_TYPES.has(mimeType.toLowerCase().split(';')[0]?.trim() ?? '')) {
    return true;
  }
  if (filename) {
    const lower = filename.toLowerCase();
    for (const ext of ALLOWED_EXTENSIONS) {
      if (lower.endsWith(ext)) return true;
    }
  }
  return false;
}

export function decodeCsvBuffer(buf: Buffer): string {
  if (buf.length === 0) {
    throw new CsvImportError('EMPTY', 'The uploaded file is empty.');
  }
  if (buf.length > MAX_IMPORT_BYTES) {
    throw new CsvImportError(
      'TOO_LARGE',
      `File exceeds the 1 MB limit (${(buf.length / (1024 * 1024)).toFixed(2)} MB).`,
    );
  }

  // Binary detection: check first 8 KB for NUL bytes or excessive control characters
  const sampleLen = Math.min(buf.length, 8192);
  let controlCount = 0;
  for (let i = 0; i < sampleLen; i++) {
    const b = buf[i]!;
    if (b === 0x00) {
      throw new CsvImportError(
        'BINARY',
        'This appears to be a binary file, not a plain-text CSV/TSV file.',
      );
    }
    if (b < 0x09 || (b > 0x0d && b < 0x20)) {
      controlCount++;
    }
  }
  if (controlCount / sampleLen > 0.15) {
    throw new CsvImportError(
      'BINARY',
      'This file contains binary/control bytes and cannot be parsed as CSV.',
    );
  }

  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {
    throw new CsvImportError(
      'BINARY',
      'Could not decode file as valid UTF-8 text. Please export as UTF-8 CSV.',
    );
  }

  // Strip UTF-8 BOM if present
  if (text.charCodeAt(0) === 0xfeff) {
    text = text.slice(1);
  }
  return text;
}

function countDelimiterOutsideQuotes(line: string, delimiter: string): number {
  let count = 0;
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (!inQuotes && ch === delimiter) {
      count++;
    }
  }
  return count;
}

export function detectDelimiter(text: string): string {
  const candidates = [',', ';', '\t', '|'];
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0)
    .slice(0, 20);

  if (lines.length === 0) return ',';

  let bestDelim = ',';
  let bestScore = -1;

  for (const d of candidates) {
    const counts = lines.map((l) => countDelimiterOutsideQuotes(l, d));
    const nonZero = counts.filter((c) => c > 0);
    if (nonZero.length === 0) continue;

    // Mode frequency
    const freq = new Map<number, number>();
    for (const c of nonZero) {
      freq.set(c, (freq.get(c) ?? 0) + 1);
    }
    let modeCount = 0;
    let modeVal = 0;
    for (const [val, f] of freq.entries()) {
      if (f > modeCount || (f === modeCount && val > modeVal)) {
        modeCount = f;
        modeVal = val;
      }
    }
    const consistency = modeCount / lines.length;
    const score = consistency * 100 + Math.min(modeVal, 50) * 0.5;
    if (score > bestScore) {
      bestScore = score;
      bestDelim = d;
    }
  }

  return bestDelim;
}

function isMissing(val: string): boolean {
  return MISSING_TOKENS.has(val.trim().toLowerCase());
}

function stripNumberDecorators(raw: string): { cleaned: string; isPercent: boolean } {
  let s = raw.trim();
  const isPercent = s.endsWith('%');
  if (isPercent) s = s.slice(0, -1).trim();
  s = s.replace(/^(?:[$€£¥₹]|USD|EUR|GBP|CHF|CAD|AUD)\s*/i, '');
  s = s.replace(/\s*(?:[$€£¥₹]|USD|EUR|GBP|CHF|CAD|AUD)$/i, '');
  // Support accounting negatives like (123.45)
  if (s.startsWith('(') && s.endsWith(')')) {
    s = '-' + s.slice(1, -1).trim();
  }
  s = s.replace(/\s+/g, '');
  return { cleaned: s, isPercent };
}

function parseNumberWithConvention(raw: string, convention: 'us' | 'eu'): { value: number; isPercent: boolean } | null {
  const { cleaned, isPercent } = stripNumberDecorators(raw);
  if (!cleaned || !/^[+-]?[\d.,]+$/.test(cleaned)) return null;

  let normalized: string;
  if (convention === 'us') {
    if (cleaned.includes(',')) {
      const [intPart = '', fracPart] = cleaned.split('.');
      if ((cleaned.match(/\./g) ?? []).length > 1) return null;
      const groups = intPart.replace(/^[+-]/, '').split(',');
      if (groups.length < 2 || !groups.slice(1).every((g) => g.length === 3)) return null;
      normalized = intPart.replaceAll(',', '') + (fracPart !== undefined ? `.${fracPart}` : '');
    } else {
      if ((cleaned.match(/\./g) ?? []).length > 1) return null;
      normalized = cleaned;
    }
  } else {
    // European: '.' thousands, ',' decimal
    if (cleaned.includes('.')) {
      const [intPart = '', fracPart] = cleaned.split(',');
      if ((cleaned.match(/,/g) ?? []).length > 1) return null;
      const groups = intPart.replace(/^[+-]/, '').split('.');
      if (groups.length < 2 || !groups.slice(1).every((g) => g.length === 3)) return null;
      normalized = intPart.replaceAll('.', '') + (fracPart !== undefined ? `.${fracPart}` : '');
    } else if (cleaned.includes(',')) {
      if ((cleaned.match(/,/g) ?? []).length > 1) return null;
      normalized = cleaned.replace(',', '.');
    } else {
      normalized = cleaned;
    }
  }

  const num = Number(normalized);
  if (!Number.isFinite(num)) return null;
  return { value: num, isPercent };
}

function detectColumnNumberConvention(values: string[]): 'us' | 'eu' {
  let usScore = 0;
  let euScore = 0;
  for (const raw of values.slice(0, 500)) {
    const { cleaned } = stripNumberDecorators(raw);
    if (!/^[+-]?[\d.,]+$/.test(cleaned)) continue;
    const hasDot = cleaned.includes('.');
    const hasComma = cleaned.includes(',');
    if (hasDot && hasComma) {
      if (cleaned.lastIndexOf('.') > cleaned.lastIndexOf(',')) usScore += 3;
      else euScore += 3;
    } else if (hasComma) {
      const parts = cleaned.split(',');
      const last = parts[parts.length - 1] ?? '';
      if (parts.length === 2 && last.length <= 2) euScore += 2;
      else if (parts.slice(1).every((p) => p.length === 3)) usScore += 1;
    } else if (hasDot) {
      const parts = cleaned.split('.');
      const last = parts[parts.length - 1] ?? '';
      if (parts.length === 2 && last.length <= 2) usScore += 1;
      else if (parts.length >= 2 && parts.slice(1).every((p) => p.length === 3)) euScore += 1;
    }
  }
  return euScore > usScore ? 'eu' : 'us';
}

function isValidYmd(year: number, month: number, day: number): boolean {
  if (year < 1800 || year > 2200 || month < 1 || month > 12 || day < 1 || day > 31) return false;
  const d = new Date(Date.UTC(year, month - 1, day));
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day;
}

function formatYmd(year: number, month: number, day: number): string {
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

type DateOrder = 'ISO' | 'DMY' | 'MDY';

function resolveDateColumn(values: string[]): { dates: string[]; formatHint: string } | null {
  const sample = values.slice(0, 500);
  let isoMatches = 0;
  let slashMatches = 0;
  let sawFirstGt12 = false;
  let sawSecondGt12 = false;

  const isoRe = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[T\s]\d{1,2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;
  const dmyMdyRe = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})(?:\s+\d{1,2}:\d{2}(?::\d{2})?)?$/;

  for (const raw of sample) {
    const s = raw.trim();
    const im = isoRe.exec(s);
    if (im) {
      const y = Number(im[1]);
      const m = Number(im[2]);
      const d = Number(im[3]);
      if (isValidYmd(y, m, d)) isoMatches++;
      continue;
    }
    const sm = dmyMdyRe.exec(s);
    if (sm) {
      const a = Number(sm[1]);
      const b = Number(sm[2]);
      slashMatches++;
      if (a > 12) sawFirstGt12 = true;
      if (b > 12) sawSecondGt12 = true;
    }
  }

  if (sample.length === 0) return null;
  if ((isoMatches + slashMatches) / sample.length < 0.9) return null;
  if (sawFirstGt12 && sawSecondGt12) return null; // conflicting ambiguous formats

  let order: DateOrder;
  let formatHint: string;
  if (isoMatches >= slashMatches) {
    order = 'ISO';
    formatHint = 'YYYY-MM-DD';
  } else if (sawSecondGt12) {
    order = 'MDY';
    formatHint = 'MM/DD/YYYY';
  } else if (sawFirstGt12) {
    order = 'DMY';
    formatHint = 'DD/MM/YYYY';
  } else {
    order = 'DMY';
    formatHint = 'DD/MM/YYYY (assumed)';
  }

  const dates: string[] = [];
  for (const raw of values) {
    const s = raw.trim();
    const im = isoRe.exec(s);
    if (im) {
      const y = Number(im[1]);
      const m = Number(im[2]);
      const d = Number(im[3]);
      if (isValidYmd(y, m, d)) {
        dates.push(formatYmd(y, m, d));
        continue;
      }
    }
    const sm = dmyMdyRe.exec(s);
    if (sm && order !== 'ISO') {
      const a = Number(sm[1]);
      const b = Number(sm[2]);
      const y = Number(sm[3]);
      const [day, month] = order === 'DMY' ? [a, b] : [b, a];
      if (isValidYmd(y, month, day)) {
        dates.push(formatYmd(y, month, day));
      }
    }
  }

  if (dates.length / values.length < 0.9) return null;
  return { dates, formatHint };
}

function looksScalarData(cell: string): boolean {
  const s = cell.trim();
  if (!s) return false;
  if (TRUE_TOKENS.has(s.toLowerCase()) || FALSE_TOKENS.has(s.toLowerCase())) return true;
  if (parseNumberWithConvention(s, 'us') !== null) return true;
  if (/^\d{4}[-/]\d{1,2}[-/]\d{1,2}/.test(s)) return true;
  if (/^\d{1,2}[-/.]\d{1,2}[-/.]\d{4}/.test(s)) return true;
  return false;
}

function detectHeader(rows: string[][]): boolean {
  if (rows.length < 2) return false;
  const first = rows[0]!;
  const rest = rows.slice(1, Math.min(rows.length, 21));

  // If any non-empty cell in row 0 looks like a number, date, or boolean, assume headerless.
  const nonEmptyFirst = first.filter((c) => c.trim().length > 0);
  if (nonEmptyFirst.length === 0) return false;
  if (nonEmptyFirst.some((c) => looksScalarData(c))) return false;

  // If row 0 has duplicate non-empty names, less likely to be a header
  const uniqueFirst = new Set(nonEmptyFirst.map((c) => c.trim().toLowerCase()));
  if (uniqueFirst.size < nonEmptyFirst.length) return false;

  // If at least one cell in subsequent rows looks scalar (number/date/bool), strong header signal
  for (const r of rest) {
    if (r.some((c) => looksScalarData(c))) return true;
  }

  // All-text CSV: if every row-0 cell is a short label-like token and values repeat below, assume header
  const shortLabels = nonEmptyFirst.every((c) => c.trim().length <= 40 && !c.includes('@'));
  return shortLabels;
}

function sanitizeHeaders(raw: string[] | null, colCount: number): string[] {
  const seen = new Map<string, number>();
  const out: string[] = [];
  for (let i = 0; i < colCount; i++) {
    let base = (raw?.[i] ?? '').trim().replace(/\s+/g, ' ');
    if (!base) base = `col_${i + 1}`;
    const key = base.toLowerCase();
    const count = seen.get(key) ?? 0;
    seen.set(key, count + 1);
    out.push(count === 0 ? base : `${base}_${count + 1}`);
  }
  return out;
}

function computeTopValues(values: string[], limit = 10): { distinct: number; topValues: TopValue[] } {
  const freq = new Map<string, number>();
  for (const v of values) {
    freq.set(v, (freq.get(v) ?? 0) + 1);
  }
  const sorted = Array.from(freq.entries())
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, limit)
    .map(([value, count]) => ({ value, count }));
  return { distinct: freq.size, topValues: sorted };
}

function computeNumericStats(
  nums: number[],
  convention: 'us' | 'eu',
  isPercent: boolean,
): NumericStats {
  const sorted = [...nums].sort((a, b) => a - b);
  const n = sorted.length;
  const min = sorted[0] ?? 0;
  const max = sorted[n - 1] ?? 0;
  let sum = 0;
  for (const x of sorted) sum += x;
  const mean = n > 0 ? sum / n : 0;
  const mid = Math.floor(n / 2);
  const median =
    n === 0 ? 0 : n % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;

  let sqDiffSum = 0;
  for (const x of sorted) {
    const d = x - mean;
    sqDiffSum += d * d;
  }
  const stdDev = n > 1 ? Math.sqrt(sqDiffSum / (n - 1)) : 0;

  let outlierCount = 0;
  if (stdDev > 0 && n >= 4) {
    const cutoff = 3 * stdDev;
    for (const x of sorted) {
      if (Math.abs(x - mean) > cutoff) outlierCount++;
    }
  }

  return { min, max, mean, median, sum, stdDev, outlierCount, convention, isPercent };
}

export function analyzeCsvText(text: string, filename = 'data.csv'): CsvAnalysisSummary {
  const trimmed = text.trim();
  if (!trimmed) {
    throw new CsvImportError('EMPTY', 'No CSV data found.');
  }

  const delimiter = detectDelimiter(trimmed);
  let records: string[][];
  try {
    records = parse(trimmed, {
      delimiter,
      bom: true,
      skip_empty_lines: true,
      relax_column_count: true,
      relax_quotes: true,
      trim: true,
      to: MAX_IMPORT_ROWS + 2,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Malformed CSV syntax';
    throw new CsvImportError('PARSE_ERROR', `Failed to parse CSV: ${msg}`);
  }

  if (records.length === 0) {
    throw new CsvImportError('EMPTY', 'No rows found in CSV.');
  }

  const hasHeader = detectHeader(records);
  const headerRow = hasHeader ? records[0]! : null;
  let dataRows = hasHeader ? records.slice(1) : records;

  if (dataRows.length === 0) {
    throw new CsvImportError('EMPTY', 'CSV contains only a header row and no data rows.');
  }

  let truncated = false;
  if (dataRows.length > MAX_IMPORT_ROWS) {
    dataRows = dataRows.slice(0, MAX_IMPORT_ROWS);
    truncated = true;
  }

  let colCount = headerRow?.length ?? 0;
  for (const r of dataRows) {
    if (r.length > colCount) colCount = r.length;
  }
  if (colCount === 0) {
    throw new CsvImportError('EMPTY', 'CSV has 0 columns.');
  }

  const headers = sanitizeHeaders(headerRow, colCount);
  const totalRows = dataRows.length;

  // Duplicate rows
  const seenRows = new Set<string>();
  let duplicateRows = 0;
  for (const r of dataRows) {
    const padded = new Array<string>(colCount);
    for (let c = 0; c < colCount; c++) {
      padded[c] = (r[c] ?? '').trim();
    }
    const key = JSON.stringify(padded);
    if (seenRows.has(key)) duplicateRows++;
    else seenRows.add(key);
  }

  const columnStats: ColumnStats[] = [];

  for (let c = 0; c < colCount; c++) {
    const name = headers[c]!;
    const nonMissing: string[] = [];
    let missing = 0;

    for (const r of dataRows) {
      const val = (r[c] ?? '').trim();
      if (isMissing(val)) missing++;
      else nonMissing.push(val);
    }

    const count = nonMissing.length;
    const missingPct = totalRows > 0 ? (missing / totalRows) * 100 : 0;
    const { distinct, topValues } = computeTopValues(nonMissing, 10);

    if (count === 0) {
      columnStats.push({ name, type: 'text', count: 0, missing, missingPct, distinct: 0, topValues: [] });
      continue;
    }

    // 1. Boolean check
    let trueCount = 0;
    let falseCount = 0;
    for (const v of nonMissing) {
      const low = v.toLowerCase();
      if (TRUE_TOKENS.has(low)) trueCount++;
      else if (FALSE_TOKENS.has(low)) falseCount++;
    }
    if ((trueCount + falseCount) / count >= 0.95) {
      columnStats.push({
        name,
        type: 'boolean',
        count,
        missing,
        missingPct,
        distinct,
        topValues,
        boolean: { trueCount, falseCount },
      });
      continue;
    }

    // 2. Date check (before number? Only if not pure numbers; our date regex requires separators)
    const dateResolved = resolveDateColumn(nonMissing);
    if (dateResolved && dateResolved.dates.length > 0) {
      const sortedDates = [...dateResolved.dates].sort();
      columnStats.push({
        name,
        type: 'date',
        count,
        missing,
        missingPct,
        distinct,
        topValues,
        date: {
          min: sortedDates[0]!,
          max: sortedDates[sortedDates.length - 1]!,
          formatHint: dateResolved.formatHint,
        },
      });
      continue;
    }

    // 3. Number check
    const convention = detectColumnNumberConvention(nonMissing);
    const parsedNums: number[] = [];
    let percentHits = 0;
    for (const v of nonMissing) {
      const p = parseNumberWithConvention(v, convention);
      if (p) {
        parsedNums.push(p.value);
        if (p.isPercent) percentHits++;
      }
    }
    if (parsedNums.length / count >= 0.9) {
      columnStats.push({
        name,
        type: 'number',
        count,
        missing,
        missingPct,
        distinct,
        topValues,
        numeric: computeNumericStats(parsedNums, convention, percentHits / parsedNums.length >= 0.5),
      });
      continue;
    }

    // 4. Text fallback
    columnStats.push({ name, type: 'text', count, missing, missingPct, distinct, topValues });
  }

  // Generate plain-English insights
  const insights: string[] = [];
  if (truncated) {
    insights.push(`Input exceeded ${MAX_IMPORT_ROWS.toLocaleString('en-US')} rows; analyzed the first ${MAX_IMPORT_ROWS.toLocaleString('en-US')} rows.`);
  }
  for (const col of columnStats) {
    if (col.numeric && col.numeric.outlierCount > 0) {
      insights.push(
        `Column '${col.name}' has ${col.numeric.outlierCount} outlier${col.numeric.outlierCount === 1 ? '' : 's'} (> 3σ).`,
      );
    }
  }
  for (const col of columnStats) {
    if (col.missingPct >= 5) {
      insights.push(`${col.missingPct.toFixed(1)}% of rows are missing '${col.name}' (${col.missing}).`);
    }
  }
  if (duplicateRows > 0) {
    const dupPct = ((duplicateRows / totalRows) * 100).toFixed(1);
    insights.push(`${duplicateRows} duplicate row${duplicateRows === 1 ? '' : 's'} detected (${dupPct}%).`);
  }
  for (const col of columnStats) {
    if (col.distinct === 1 && col.count >= 3 && col.topValues[0]) {
      insights.push(`Column '${col.name}' has a single constant value ('${col.topValues[0].value.slice(0, 30)}').`);
    }
  }
  if (insights.length === 0) {
    insights.push('Dataset looks clean — no duplicate rows, high missing rates, or extreme (> 3σ) outliers detected.');
  }

  return {
    filename,
    delimiter,
    hasHeader,
    rows: totalRows,
    columns: colCount,
    truncated,
    duplicateRows,
    columnStats,
    insights,
  };
}

export function analyzeCsvBuffer(buf: Buffer, filename = 'data.csv'): CsvAnalysisSummary {
  const text = decodeCsvBuffer(buf);
  return analyzeCsvText(text, filename);
}

function fmtStatNum(n: number, isPercent = false): string {
  const abs = Math.abs(n);
  const str =
    abs >= 1000
      ? n.toLocaleString('en-US', { maximumFractionDigits: 2 })
      : abs >= 1
        ? n.toFixed(2).replace(/\.?0+$/, '')
        : n.toPrecision(4).replace(/\.?0+$/, '');
  return isPercent ? `${str}%` : str;
}

function delimiterLabel(d: string): string {
  if (d === '\t') return 'tab';
  if (d === ',') return 'comma';
  if (d === ';') return 'semicolon';
  if (d === '|') return 'pipe';
  return d;
}

export function formatImportSummaryHtml(summary: CsvAnalysisSummary): string {
  const lines: string[] = [
    `📄 <b>CSV Summary:</b> ${code(summary.filename)}`,
    '',
    `• Shape: <b>${summary.rows.toLocaleString('en-US')} rows × ${summary.columns} columns</b>${summary.truncated ? ' (capped at 100k)' : ''}`,
    `• Format: ${escapeHtml(delimiterLabel(summary.delimiter))}-separated · ${summary.hasHeader ? 'header detected' : 'no header (generated col_N)'}`,
    `• Duplicate rows: <b>${summary.duplicateRows.toLocaleString('en-US')}</b>`,
  ];

  // Missing values (top 5)
  const withMissing = summary.columnStats
    .filter((c) => c.missing > 0)
    .sort((a, b) => b.missing - a.missing)
    .slice(0, 5);
  if (withMissing.length > 0) {
    lines.push(
      '',
      '<b>Missing values (top 5)</b>',
      ...withMissing.map(
        (c) => `• ${code(c.name)}: ${c.missing} (${c.missingPct.toFixed(1)}%)`,
      ),
    );
  } else {
    lines.push('• Missing values: <b>0</b>');
  }

  // Numeric columns
  const numericCols = summary.columnStats.filter((c) => c.type === 'number' && c.numeric);
  if (numericCols.length > 0) {
    const numRows = numericCols.slice(0, 12).map((c) => {
      const s = c.numeric!;
      return [
        c.name.slice(0, 14),
        String(c.count),
        fmtStatNum(s.min, s.isPercent),
        fmtStatNum(s.max, s.isPercent),
        fmtStatNum(s.mean, s.isPercent),
        fmtStatNum(s.median, s.isPercent),
        fmtStatNum(s.sum, s.isPercent),
      ];
    });
    lines.push(
      '',
      '<b>Numeric columns</b>',
      pre(
        alignTable(
          ['Col', 'N', 'Min', 'Max', 'Mean', 'Med', 'Sum'],
          numRows,
          ['left', 'right', 'right', 'right', 'right', 'right', 'right'],
        ),
      ),
    );
    if (numericCols.length > 12) {
      lines.push(`<i>…and ${numericCols.length - 12} more numeric columns (see CSV export).</i>`);
    }
  }

  // Date columns
  const dateCols = summary.columnStats.filter((c) => c.type === 'date' && c.date);
  if (dateCols.length > 0) {
    lines.push(
      '',
      '<b>Date columns</b>',
      ...dateCols.map(
        (c) =>
          `• ${code(c.name)}: ${escapeHtml(c.date!.min)} → ${escapeHtml(c.date!.max)} <i>(${escapeHtml(c.date!.formatHint)})</i>`,
      ),
    );
  }

  // Boolean columns
  const boolCols = summary.columnStats.filter((c) => c.type === 'boolean' && c.boolean);
  if (boolCols.length > 0) {
    lines.push(
      '',
      '<b>Boolean columns</b>',
      ...boolCols.map(
        (c) =>
          `• ${code(c.name)}: true=${c.boolean!.trueCount}, false=${c.boolean!.falseCount}`,
      ),
    );
  }

  // Text columns
  const textCols = summary.columnStats.filter((c) => c.type === 'text');
  if (textCols.length > 0) {
    lines.push('', '<b>Text columns</b>');
    for (const c of textCols.slice(0, 10)) {
      const top3 = c.topValues
        .slice(0, 3)
        .map((tv) => `${escapeHtml(tv.value.slice(0, 24))} (${tv.count})`)
        .join(', ');
      lines.push(
        `• ${code(c.name)}: ${c.distinct} distinct${top3 ? ` — top: ${top3}` : ''}`,
      );
    }
    if (textCols.length > 10) {
      lines.push(`<i>…and ${textCols.length - 10} more text columns (see CSV export).</i>`);
    }
  }

  // Insights
  lines.push(
    '',
    '💡 <b>Insights</b>',
    ...summary.insights.slice(0, 8).map((ins) => `• ${escapeHtml(ins)}`),
  );

  return lines.join('\n');
}

function csvCell(val: string | number | null | undefined): string {
  if (val === null || val === undefined) return '';
  let s = String(val);
  // Neutralize spreadsheet formula injection on non-numeric text values (CWE-1236)
  if (typeof val === 'string' && s.length > 0 && /^[=+\-@\t\r]/.test(s) && Number.isNaN(Number(s))) {
    s = `'${s}`;
  }
  if (/[",\r\n]/.test(s)) {
    return `"${s.replaceAll('"', '""')}"`;
  }
  return s;
}

export function renderSummaryCsv(summary: CsvAnalysisSummary): Buffer {
  const header =
    'column,type,count,missing,missing_pct,distinct,min,max,mean,median,sum,std_dev,outliers,top_value,top_value_count';
  const rows = summary.columnStats.map((c) => {
    const top = c.topValues[0];
    return [
      csvCell(c.name),
      csvCell(c.type),
      csvCell(c.count),
      csvCell(c.missing),
      csvCell(c.missingPct.toFixed(2)),
      csvCell(c.distinct),
      csvCell(c.numeric ? c.numeric.min : c.date ? c.date.min : ''),
      csvCell(c.numeric ? c.numeric.max : c.date ? c.date.max : ''),
      csvCell(c.numeric ? Number(c.numeric.mean.toFixed(6)) : ''),
      csvCell(c.numeric ? Number(c.numeric.median.toFixed(6)) : ''),
      csvCell(c.numeric ? Number(c.numeric.sum.toFixed(6)) : ''),
      csvCell(c.numeric ? Number(c.numeric.stdDev.toFixed(6)) : ''),
      csvCell(c.numeric ? c.numeric.outlierCount : ''),
      csvCell(top?.value ?? ''),
      csvCell(top?.count ?? ''),
    ].join(',');
  });
  return Buffer.from([header, ...rows].join('\n') + '\n', 'utf8');
}

export interface ImportSession {
  key: string;
  userId: number;
  summary: CsvAnalysisSummary;
  createdAtMs: number;
  savedImportId?: number;
}

export class ImportSessionStore {
  private readonly entries = new Map<string, ImportSession>();

  constructor(
    private readonly maxEntries = 100,
    private readonly ttlMs = 2 * 3600_000,
  ) {}

  put(userId: number, summary: CsvAnalysisSummary, nowMs: number): ImportSession {
    this.prune(nowMs);
    while (this.entries.size >= this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      this.entries.delete(oldestKey);
    }
    const key = crypto.randomBytes(6).toString('base64url');
    const session: ImportSession = { key, userId, summary, createdAtMs: nowMs };
    this.entries.set(key, session);
    return session;
  }

  get(key: string, userId: number, nowMs: number): ImportSession | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (nowMs - entry.createdAtMs > this.ttlMs) {
      this.entries.delete(key);
      return undefined;
    }
    if (entry.userId !== userId) return undefined;
    return entry;
  }

  private prune(nowMs: number): void {
    for (const [k, v] of this.entries.entries()) {
      if (nowMs - v.createdAtMs > this.ttlMs) {
        this.entries.delete(k);
      }
    }
  }
}
