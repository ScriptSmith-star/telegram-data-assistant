import { type Bot, InlineKeyboard } from 'grammy';
import {
  CsvImportError,
  type ImportSession,
  MAX_IMPORT_BYTES,
  analyzeCsvBuffer,
  analyzeCsvText,
  formatImportSummaryHtml,
  isAllowedImportFile,
} from '../../services/importer.js';
import { type BotContext } from '../context.js';
import { code, escapeHtml, replyHtml } from '../format/html.js';

export function buildImportKeyboard(session: ImportSession): InlineKeyboard {
  const kb = new InlineKeyboard()
    .text('📥 Download summary CSV', `imp:csv:${session.key}`)
    .text('🔝 Show top values', `imp:cols:${session.key}`)
    .row();
  if (session.savedImportId !== undefined) {
    kb.text(`✅ Saved (#${session.savedImportId})`, 'noop');
  } else {
    kb.text('💾 Save to history', `imp:save:${session.key}`);
  }
  return kb;
}

async function handleImportFailure(ctx: BotContext, err: unknown, filename: string): Promise<void> {
  const userId = ctx.dbUser?.telegram_id ?? ctx.from?.id ?? null;
  if (err instanceof CsvImportError) {
    if (err.code === 'BINARY' || err.code === 'PARSE_ERROR') {
      const { errorId } = ctx.container.events.error(
        'import.error',
        `Import failed for ${filename}: ${err.message}`,
        { userId, chatId: ctx.chat?.id ?? null, command: 'import', data: { code: err.code, filename } },
      );
      await replyHtml(
        ctx,
        `❌ ${escapeHtml(err.message)} (ref ${code(errorId)})\nSend a valid UTF-8 <code>.csv</code>, <code>.tsv</code>, or <code>.txt</code> file.`,
      );
      return;
    }
    ctx.container.events.info('import.rejected', `Rejected import ${filename}: ${err.code}`, {
      userId,
      data: { code: err.code, filename },
    });
    await replyHtml(ctx, `⚠️ ${escapeHtml(err.message)}`);
    return;
  }

  if (err instanceof Error && err.message.startsWith('FILE_TOO_LARGE:')) {
    await replyHtml(ctx, '⚠️ File exceeds the 1 MB maximum size limit.');
    return;
  }

  throw err;
}

async function presentAnalysis(
  ctx: BotContext,
  run: () => ReturnType<typeof analyzeCsvText>,
  filename: string,
): Promise<void> {
  const user = ctx.dbUser!;
  try {
    const summary = run();
    const session = ctx.container.importStore.put(
      user.telegram_id,
      summary,
      ctx.container.clock.nowMs(),
    );
    ctx.container.events.info(
      'import.analyzed',
      `Analyzed ${filename} (${summary.rows}x${summary.columns})`,
      {
        userId: user.telegram_id,
        data: {
          filename,
          rows: summary.rows,
          columns: summary.columns,
          delimiter: summary.delimiter,
          duplicateRows: summary.duplicateRows,
        },
      },
    );
    await replyHtml(ctx, formatImportSummaryHtml(summary), {
      replyMarkup: buildImportKeyboard(session),
    });
  } catch (err) {
    await handleImportFailure(ctx, err, filename);
  }
}

export function registerImportCommands(bot: Bot<BotContext>): void {
  bot.command('import', async (ctx) => {
    const fullText = ctx.message?.text ?? '';
    const firstNewline = fullText.indexOf('\n');

    if (firstNewline !== -1) {
      const pasted = fullText.slice(firstNewline + 1).trim();
      const nonEmptyLines = pasted.split(/\r?\n/).filter((l) => l.trim().length > 0);
      if (nonEmptyLines.length >= 2) {
        if (Buffer.byteLength(pasted, 'utf8') > MAX_IMPORT_BYTES) {
          await replyHtml(ctx, '⚠️ Pasted CSV exceeds the 1 MB limit.');
          return;
        }
        await presentAnalysis(ctx, () => analyzeCsvText(pasted, 'pasted.csv'), 'pasted.csv');
        return;
      }
      await replyHtml(
        ctx,
        '⚠️ Pasted CSV must contain at least 2 lines (e.g. a header row and at least one data row).',
      );
      return;
    }

    await replyHtml(
      ctx,
      [
        '📄 <b>CSV / TSV Data Import</b>',
        '',
        'Get instant column types, summary statistics, missing values, duplicates, outlier detection, and a downloadable summary CSV.',
        '',
        '<b>Option 1 — Upload a file</b>',
        'Send a <code>.csv</code>, <code>.tsv</code>, or <code>.txt</code> document (UTF-8, ≤ 1 MB) directly to this chat.',
        '',
        '<b>Option 2 — Paste CSV text</b>',
        'Send a message starting with <code>/import</code> on the first line:',
        '<pre>/import\nproduct,qty,amount\nWidget,3,$120.50\nGadget,1,$45.00</pre>',
        '',
        '<i>Try the bundled sample file: </i><code>samples/sales.csv</code><i> (only summary stats are stored when you tap Save — raw files are never persisted).</i>',
      ].join('\n'),
    );
  });

  bot.on('message:document', async (ctx) => {
    if (!ctx.dbUser) return;
    const doc = ctx.message.document;
    const filename = doc.file_name ?? 'upload.csv';

    if (!isAllowedImportFile(doc.file_name, doc.mime_type)) {
      const { errorId } = ctx.container.events.error(
        'import.error',
        `Unsupported document type uploaded: ${filename} (${doc.mime_type ?? 'unknown'})`,
        {
          userId: ctx.dbUser.telegram_id,
          chatId: ctx.chat.id,
          data: { filename, mimeType: doc.mime_type ?? null },
        },
      );
      await replyHtml(
        ctx,
        `❌ Unsupported file type ${code(filename)} (ref ${code(errorId)}).\nPlease send a <code>.csv</code>, <code>.tsv</code>, or <code>.txt</code> file (≤ 1 MB).`,
      );
      return;
    }

    if (doc.file_size !== undefined && doc.file_size > MAX_IMPORT_BYTES) {
      await replyHtml(
        ctx,
        `⚠️ ${code(filename)} is too large (${(doc.file_size / (1024 * 1024)).toFixed(2)} MB). Maximum allowed size is 1 MB.`,
      );
      return;
    }

    try {
      await ctx.api.sendChatAction(ctx.chat.id, 'typing');
    } catch {
      // ignore
    }

    const downloader = ctx.container.downloadFile;
    if (!downloader) {
      throw new Error('File downloader is not configured');
    }

    try {
      const buf = await downloader(ctx.api, doc.file_id);
      await presentAnalysis(ctx, () => analyzeCsvBuffer(buf, filename), filename);
    } catch (err) {
      await handleImportFailure(ctx, err, filename);
    }
  });
}
