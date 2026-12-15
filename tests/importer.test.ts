import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createBot } from '../src/bot/createBot.js';
import { MockTelegramTransport } from '../src/bot/transport.js';
import { parseConfig } from '../src/config.js';
import {
  CsvImportError,
  MAX_IMPORT_BYTES,
  analyzeCsvBuffer,
  analyzeCsvText,
  formatImportSummaryHtml,
  renderSummaryCsv,
} from '../src/services/importer.js';
import { createTempDb, type TempDbContext } from './helpers.js';

describe('CSV importer', () => {
  const contexts: TempDbContext[] = [];

  function setup() {
    const dbCtx = createTempDb();
    contexts.push(dbCtx);
    const transport = new MockTelegramTransport();
    const config = parseConfig({ OWNER_TELEGRAM_ID: '10', LOG_LEVEL: 'silent' });
    const { bot, container } = createBot({ db: dbCtx.db, config, clock: dbCtx.clock, transport });
    return { ...dbCtx, transport, bot, container };
  }

  afterEach(() => {
    while (contexts.length > 0) contexts.pop()?.cleanup();
  });

  it('analyzes bundled samples/sales.csv with duplicates, missing values, and outliers', () => {
    const buf = fs.readFileSync(path.resolve(process.cwd(), 'samples/sales.csv'));
    const summary = analyzeCsvBuffer(buf, 'sales.csv');

    expect(summary.rows).toBe(50);
    expect(summary.columns).toBe(10);
    expect(summary.delimiter).toBe(',');
    expect(summary.hasHeader).toBe(true);
    expect(summary.duplicateRows).toBe(2);

    const amount = summary.columnStats.find((c) => c.name === 'amount')!;
    expect(amount.type).toBe('number');
    expect(amount.numeric?.min).toBe(76);
    expect(amount.numeric?.max).toBe(21000);
    expect(amount.numeric?.outlierCount).toBe(2);

    const email = summary.columnStats.find((c) => c.name === 'customer_email')!;
    expect(email.missing).toBe(6);

    const date = summary.columnStats.find((c) => c.name === 'order_date')!;
    expect(date.type).toBe('date');
    expect(date.date?.min).toBe('2026-10-01');
    expect(date.date?.max).toBe('2026-11-16');

    const paid = summary.columnStats.find((c) => c.name === 'paid')!;
    expect(paid.type).toBe('boolean');

    expect(summary.insights.some((i) => i.includes('outlier'))).toBe(true);
    expect(summary.insights.some((i) => i.includes('missing'))).toBe(true);
    expect(summary.insights.some((i) => i.includes('duplicate'))).toBe(true);

    const csvOut = renderSummaryCsv(summary).toString('utf8');
    expect(csvOut).toContain('column,type,count,missing');
    expect(csvOut).toContain('amount,number');
  });

  it('handles UTF-8 BOM, semicolon delimiter, European decimals, and DMY dates', () => {
    const raw = '\uFEFFdatum;betrag;rabatt;aktiv\n25/01/2026;1.234,50 €;10,5%;yes\n02/02/2026;89,90 €;0%;no\n';
    const summary = analyzeCsvBuffer(Buffer.from(raw, 'utf8'), 'eu.csv');
    expect(summary.delimiter).toBe(';');
    expect(summary.hasHeader).toBe(true);

    const datum = summary.columnStats[0]!;
    expect(datum.name).toBe('datum');
    expect(datum.type).toBe('date');
    expect(datum.date?.formatHint).toBe('DD/MM/YYYY');
    expect(datum.date?.min).toBe('2026-01-25');
    expect(datum.date?.max).toBe('2026-02-02');

    const betrag = summary.columnStats[1]!;
    expect(betrag.type).toBe('number');
    expect(betrag.numeric?.convention).toBe('eu');
    expect(betrag.numeric?.sum).toBeCloseTo(1324.4, 2);

    const rabatt = summary.columnStats[2]!;
    expect(rabatt.type).toBe('number');
    expect(rabatt.numeric?.isPercent).toBe(true);
  });

  it('resolves MDY dates, tab/pipe delimiters, and headerless CSVs', () => {
    const tsv = '01/25/2026\t100\n02/14/2026\t250\n';
    const s = analyzeCsvText(tsv, 'noheader.tsv');
    expect(s.delimiter).toBe('\t');
    expect(s.hasHeader).toBe(false);
    expect(s.columnStats[0]?.name).toBe('col_1');
    expect(s.columnStats[0]?.type).toBe('date');
    expect(s.columnStats[0]?.date?.formatHint).toBe('MM/DD/YYYY');

    const pipe = 'a|b\nx|1\ny|2\n';
    expect(analyzeCsvText(pipe).delimiter).toBe('|');
  });

  it('rejects binary, oversized, and empty files', () => {
    expect(() => analyzeCsvBuffer(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]))).toThrow(
      CsvImportError,
    );
    expect(() => analyzeCsvBuffer(Buffer.alloc(0))).toThrow(CsvImportError);
    expect(() => analyzeCsvBuffer(Buffer.alloc(MAX_IMPORT_BYTES + 1, 0x41))).toThrow(CsvImportError);
  });

  it('escapes hostile HTML in CSV column names, filenames, and values', () => {
    const csv = '<b>col</b>,val\n<script>x</script>,1 & 2\n';
    const summary = analyzeCsvText(csv, '<evil>.csv');
    const html = formatImportSummaryHtml(summary);
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('<evil>');
    expect(html).toContain('&lt;evil&gt;.csv');
    expect(html).toContain('&lt;script&gt;x&lt;/script&gt;');

    // Neutralizes CSV formula injection in exported summary CSV
    const formulaCsv = '=note,val\n+SUM(1;2),-42\n+SUM(1;2),10\n';
    const formulaOut = renderSummaryCsv(analyzeCsvText(formulaCsv, 'f.csv')).toString('utf8');
    expect(formulaOut).not.toMatch(/\n=note/);
    expect(formulaOut).not.toContain(',+SUM');
    expect(formulaOut).toContain("\n'=note,");
    expect(formulaOut).toContain(",'+SUM(1;2),");
    // Numeric negative values stay intact
    expect(formulaOut).toContain(',-42,');
  });

  it('handles document upload, pasted /import, callbacks, and binary file error ref end-to-end', async () => {
    const { bot, transport, repos } = setup();

    // Pasted CSV
    await bot.handleUpdate(
      transport.makeTextUpdate({ userId: 10, text: '/import\nitem,price\nApple,1.5\nBanana,2.5' }),
    );
    expect(transport.lastMessageFor(10)?.text).toContain('2 rows × 2 columns');

    // Document upload
    const salesBuf = fs.readFileSync(path.resolve(process.cwd(), 'samples/sales.csv'));
    await bot.handleUpdate(
      transport.makeDocumentUpdate({
        userId: 10,
        filename: 'sales.csv',
        content: salesBuf,
        mimeType: 'text/csv',
      }),
    );
    const msg = transport.lastMessageFor(10)!;
    const kb = msg.replyMarkup!.inline_keyboard;
    const csvCb = (kb[0]![0] as { callback_data: string }).callback_data;
    const colsCb = (kb[0]![1] as { callback_data: string }).callback_data;
    const saveCb = (kb[1]![0] as { callback_data: string }).callback_data;

    // Download summary CSV
    await bot.handleUpdate(transport.makeCallbackUpdate({ userId: 10, data: csvCb }));
    expect(transport.documents).toHaveLength(1);
    expect(transport.documents[0]?.filename).toBe('sales-summary.csv');

    // Show top values -> pick region (index 2)
    await bot.handleUpdate(transport.makeCallbackUpdate({ userId: 10, data: colsCb }));
    const key = colsCb.split(':')[2]!;
    await bot.handleUpdate(transport.makeCallbackUpdate({ userId: 10, data: `imp:top:${key}:2` }));
    expect(transport.lastMessageFor(10)?.text).toContain('EMEA');

    // Save to history (idempotent)
    await bot.handleUpdate(transport.makeCallbackUpdate({ userId: 10, data: saveCb }));
    await bot.handleUpdate(transport.makeCallbackUpdate({ userId: 10, data: saveCb }));
    expect(repos.imports.listRecentForUser(10)).toHaveLength(1);

    // Binary file upload with .csv extension -> friendly error with ref id & error event
    await bot.handleUpdate(
      transport.makeDocumentUpdate({
        userId: 10,
        filename: 'broken.csv',
        content: Buffer.from([0x00, 0x01, 0x02, 0xff]),
        mimeType: 'text/csv',
      }),
    );
    expect(transport.lastMessageFor(10)?.text).toMatch(/ref <code>ERR-[A-Z0-9]{6}<\/code>/);
    expect(repos.events.recentErrors()).toHaveLength(1);

    // Oversized file -> rejected cleanly
    await bot.handleUpdate(
      transport.makeDocumentUpdate({
        userId: 10,
        filename: 'huge.csv',
        content: 'a,b\n1,2\n',
        fileSizeOverride: MAX_IMPORT_BYTES + 100,
        mimeType: 'text/csv',
      }),
    );
    expect(transport.lastMessageFor(10)?.text).toContain('too large');
  });
});
