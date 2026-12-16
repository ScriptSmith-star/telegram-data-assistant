import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { type InlineKeyboardMarkup } from 'grammy/types';
import { createBot } from './bot/createBot.js';
import { formatBytes } from './bot/format/html.js';
import { type CapturedApiCall, type CapturedDocument, MockTelegramTransport } from './bot/transport.js';
import { FakeClock } from './clock.js';
import { loadConfig } from './config.js';
import { openDatabase } from './db/index.js';
import { runMigrations } from './db/migrate.js';
import { buildHealthPayload } from './http/health.js';
import { JobScheduler } from './jobs/scheduler.js';
import { createLogger } from './logger.js';

interface StoredButton {
  index: number;
  text: string;
  callbackData?: string;
}

interface StoredKeyboard {
  messageId: number;
  buttons: StoredButton[];
}

function makeAnsi(useColor: boolean) {
  const wrap = (code: string) => (s: string) => (useColor ? `\x1b[${code}m${s}\x1b[0m` : s);
  return {
    bold: wrap('1'),
    dim: wrap('2'),
    italic: wrap('3'),
    cyan: wrap('36'),
    green: wrap('32'),
    yellow: wrap('33'),
    magenta: wrap('35'),
  };
}

function unescapeHtml(s: string): string {
  return s
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&#39;', "'")
    .replaceAll('&amp;', '&');
}

function renderHtmlForTerminal(html: string, useColor: boolean): string {
  const c = makeAnsi(useColor);
  let text = html;
  text = text.replace(/<b>([\s\S]*?)<\/b>/gi, (_, inner: string) => c.bold(inner));
  text = text.replace(/<strong>([\s\S]*?)<\/strong>/gi, (_, inner: string) => c.bold(inner));
  text = text.replace(/<i>([\s\S]*?)<\/i>/gi, (_, inner: string) => c.italic(inner));
  text = text.replace(/<em>([\s\S]*?)<\/em>/gi, (_, inner: string) => c.italic(inner));
  text = text.replace(/<pre>([\s\S]*?)<\/pre>/gi, (_, inner: string) => {
    const lines = unescapeHtml(inner)
      .split('\n')
      .map((l) => `  │ ${l}`)
      .join('\n');
    return c.cyan(lines);
  });
  text = text.replace(/<code>([\s\S]*?)<\/code>/gi, (_, inner: string) => c.cyan(inner));
  text = text.replace(/<\/?[a-zA-Z][^>]*>/g, '');
  return unescapeHtml(text);
}

function extractButtons(markup?: InlineKeyboardMarkup): { rows: StoredButton[][]; flat: StoredButton[] } {
  const rows: StoredButton[][] = [];
  const flat: StoredButton[] = [];
  if (!markup?.inline_keyboard) return { rows, flat };
  let idx = 1;
  for (const row of markup.inline_keyboard) {
    const outRow: StoredButton[] = [];
    for (const btn of row) {
      const cb = 'callback_data' in btn ? btn.callback_data : undefined;
      const item: StoredButton = { index: idx++, text: btn.text, callbackData: cb };
      outRow.push(item);
      flat.push(item);
    }
    if (outRow.length > 0) rows.push(outRow);
  }
  return { rows, flat };
}

function parseTimeOffsetMs(raw: string): number | null {
  const compact = raw.trim().replace(/^\+/, '').replace(/\s+/g, '');
  if (!compact) return null;
  const regex = /(\d+(?:\.\d+)?)(sec|min|day|hr|s|m|h|d)/gi;
  let total = 0;
  let matched = 0;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(compact)) !== null) {
    matched += match[0].length;
    const val = Number(match[1]);
    const unit = (match[2] ?? '').toLowerCase();
    if (!Number.isFinite(val) || val < 0) return null;
    if (unit.startsWith('s')) total += val * 1000;
    else if (unit.startsWith('m')) total += val * 60_000;
    else if (unit.startsWith('h')) total += val * 3600_000;
    else if (unit.startsWith('d')) total += val * 86_400_000;
  }
  if (matched === 0 || matched !== compact.length) {
    return null;
  }
  return Math.round(total);
}

function inferMimeType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.csv') return 'text/csv';
  if (ext === '.tsv') return 'text/tab-separated-values';
  if (ext === '.txt') return 'text/plain';
  if (ext === '.json') return 'application/json';
  if (ext === '.png') return 'image/png';
  if (ext === '.pdf') return 'application/pdf';
  return 'application/octet-stream';
}

function parseCliArgs(args: string[]): { dbPath: string; checkCsv?: string } {
  let dbPath = ':memory:';
  let checkCsv: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--db' && args[i + 1]) {
      dbPath = args[i + 1]!;
      i++;
    } else if (arg?.startsWith('--db=')) {
      dbPath = arg.slice('--db='.length);
    } else if (arg === '--check-csv' && args[i + 1]) {
      checkCsv = args[i + 1]!;
      i++;
    } else if (arg?.startsWith('--check-csv=')) {
      checkCsv = arg.slice('--check-csv='.length);
    }
  }
  return { dbPath, checkCsv };
}

export async function runSimulator(args: string[] = process.argv.slice(2)): Promise<void> {
  const envLower = process.env.NODE_ENV?.trim().toLowerCase();
  if (envLower === 'production' || envLower === 'staging') {
    throw new Error(`Offline simulator is disabled when NODE_ENV=${envLower}.`);
  }

  const { dbPath, checkCsv } = parseCliArgs(args);
  const baseConfig = loadConfig();
  const config = {
    ...baseConfig,
    databasePath: dbPath,
    provider: 'mock' as const,
    demoMode: true,
    logLevel: (process.env.LOG_LEVEL as typeof baseConfig.logLevel | undefined) ?? 'silent',
  };

  if (checkCsv !== undefined) {
    const resolved = path.resolve(process.cwd(), checkCsv);
    const db = openDatabase(dbPath);
    const clock = new FakeClock(new Date());
    const logger = createLogger({ level: 'silent', pretty: false });
    try {
      runMigrations(db, undefined, clock.nowMs());
      const transport = new MockTelegramTransport();
      const { bot, container } = createBot({ db, config, clock, logger, transport });
      const ownerId = config.ownerTelegramId;
      if (!fs.existsSync(resolved)) {
        console.log(JSON.stringify({ ok: false, error: `File not found: ${resolved}` }));
        process.exitCode = 2;
        return;
      }
      const buf = fs.readFileSync(resolved);
      const filename = path.basename(resolved);
      await bot.handleUpdate(
        transport.makeDocumentUpdate({
          userId: ownerId,
          filename,
          content: buf,
          mimeType: inferMimeType(filename),
          firstName: 'Owner',
          dateSec: Math.floor(clock.nowMs() / 1000),
        }),
      );
      const reply = transport.lastMessageFor(ownerId);
      const replyText = reply?.text ?? '';
      const buttons = extractButtons(reply?.replyMarkup).flat;
      const saveBtn = buttons.find((b) => b.callbackData?.startsWith('imp:save:'));
      const sessionKey = saveBtn?.callbackData?.split(':')[2];
      const session = sessionKey ? container.importStore.get(sessionKey, ownerId, clock.nowMs()) : undefined;
      const errors = container.repos.events.recentErrors();
      const errMatch = /ERR-[A-Z0-9]{6}/.exec(replyText);
      const numericSums: Record<string, number> = {};
      if (session) {
        for (const col of session.summary.columnStats) {
          if (col.numeric) {
            numericSums[col.name] = Math.round(col.numeric.sum * 100) / 100;
          }
        }
      }
      const result = {
        ok: Boolean(session) && errors.length === 0,
        filename,
        processed_records: session?.summary.rows ?? 0,
        columns_count: session?.summary.columns ?? 0,
        duplicate_rows: session?.summary.duplicateRows ?? 0,
        truncated: session?.summary.truncated ?? false,
        numeric_sums: numericSums,
        error_events: errors.length,
        error_ref: errMatch?.[0] ?? null,
        reply_has_stack: replyText.includes('    at ') || replyText.includes('Error:'),
        reply_has_raw_email: /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/.test(
          replyText.replace(/\*+@[A-Za-z0-9*.-]+/g, ''),
        ),
      };
      console.log(JSON.stringify(result));
      if (!result.ok) process.exitCode = 1;
      return;
    } finally {
      if (db.open) db.close();
    }
  }

  const useColor = Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;
  const c = makeAnsi(useColor);
  const logger = createLogger({ level: config.logLevel, pretty: false });
  const clock = new FakeClock(new Date());

  const db = openDatabase(dbPath);
  runMigrations(db, undefined, clock.nowMs());

  const existingMaxUpdate = (
    db.prepare('SELECT MAX(update_id) AS m FROM processed_updates').get() as { m: number | null }
  ).m ?? 0;

  let actingUserId = config.ownerTelegramId;
  const userNames = new Map<number, string>([[config.ownerTelegramId, 'Owner']]);
  const lastKeyboardByChat = new Map<number, StoredKeyboard>();

  const labelForChat = (chatId: number): string => {
    const name = userNames.get(chatId) ?? `User${chatId}`;
    return chatId === actingUserId ? `You (${name} · ${chatId})` : `${name} (${chatId})`;
  };

  const printBubble = (call: CapturedApiCall, doc?: CapturedDocument): void => {
    const p = call.payload;

    if (call.method === 'sendMessage' || call.method === 'editMessageText') {
      const chatId = Number(p.chat_id ?? actingUserId);
      const resultObj = call.result as { message_id?: number } | undefined;
      const messageId = Number(p.message_id ?? resultObj?.message_id ?? 0);
      const text = typeof p.text === 'string' ? p.text : '';
      const markup = p.reply_markup as InlineKeyboardMarkup | undefined;
      const isEdit = call.method === 'editMessageText';
      const header = c.green(
        `┌─ Bot → ${labelForChat(chatId)}${isEdit ? ' (edited)' : ''}`,
      );
      console.log('');
      console.log(header);
      const rendered = renderHtmlForTerminal(text, useColor);
      for (const line of rendered.split('\n')) {
        console.log(`${c.green('│')} ${line}`);
      }

      const { rows, flat } = extractButtons(markup);
      if (rows.length > 0) {
        console.log(c.green('│'));
        for (const row of rows) {
          const line = row.map((b) => c.yellow(`[${b.index}: ${b.text}]`)).join(' ');
          console.log(`${c.green('│')} ${line}`);
        }
        lastKeyboardByChat.set(chatId, { messageId, buttons: flat });
      } else if (isEdit) {
        const prev = lastKeyboardByChat.get(chatId);
        if (prev && prev.messageId === messageId) {
          lastKeyboardByChat.delete(chatId);
        }
      }
      console.log(c.green('└────────────────────────────────────────────'));
      return;
    }

    if (call.method === 'editMessageReplyMarkup') {
      const chatId = Number(p.chat_id ?? actingUserId);
      const messageId = Number(p.message_id ?? 0);
      const markup = p.reply_markup as InlineKeyboardMarkup | undefined;
      const { rows, flat } = extractButtons(markup);
      if (flat.length > 0) {
        lastKeyboardByChat.set(chatId, { messageId, buttons: flat });
        const line = rows
          .map((r) => r.map((b) => c.yellow(`[${b.index}: ${b.text}]`)).join(' '))
          .join(' / ');
        console.log(c.dim(`  ↳ (buttons updated) ${line}`));
      }
      return;
    }

    if (call.method === 'sendDocument' && doc) {
      const header = c.magenta(
        `📎 Bot → ${labelForChat(doc.chatId)}: ${doc.filename} (${formatBytes(doc.content.length)})`,
      );
      console.log('');
      console.log(header);
      if (doc.caption) {
        console.log(c.dim(`   ${doc.caption}`));
      }
      return;
    }

    if (call.method === 'answerCallbackQuery') {
      const text = typeof p.text === 'string' ? p.text : '';
      const alert = Boolean(p.show_alert);
      if (text) {
        console.log(c.dim(`  ↳ ${alert ? '[alert] ' : ''}${text}`));
      }
    }
  };

  const transport = new MockTelegramTransport({
    initialUpdateId: existingMaxUpdate,
    onEvent: printBubble,
  });

  const { bot, container } = createBot({
    db,
    config,
    clock,
    logger,
    transport,
  });

  const scheduler = new JobScheduler(container, bot.api);
  container.onSimulatePriceChange = async () => {
    await scheduler.runPollAndAlerts();
    await scheduler.runOutbox();
  };

  const printSimHelp = (): void => {
    console.log('');
    console.log(c.bold('Simulator Commands'));
    console.log('  /as <id> [name]    Switch acting Telegram user (default: owner)');
    console.log('  /click <n>         Press the nth inline button of the last bot message');
    console.log('  /file <path>       Upload a local file as a Telegram document');
    console.log('  /time +<N><s|m|h|d> Advance injected clock and run jobs (e.g. /time +2h)');
    console.log('  /jobs              Run pricePoll, alertEval, digest, and outbox once');
    console.log('  /health            Print /health JSON payload');
    console.log('  /whoami            Show current acting user and simulated clock');
    console.log('  /simhelp           Show this simulator help');
    console.log('  /quit              Exit simulator');
    console.log('');
  };

  console.log(c.bold('═══════════════════════════════════════════════════════════'));
  console.log(c.bold('  Telegram Data Assistant — Offline Simulator REPL'));
  console.log(c.bold('═══════════════════════════════════════════════════════════'));
  console.log(
    `  Owner ID: ${c.cyan(String(config.ownerTelegramId))} | DB: ${c.cyan(dbPath)} | Provider: ${c.cyan('mock (demo data)')}`,
  );
  console.log(`  Clock (UTC): ${c.cyan(clock.now().toISOString())}`);
  if (baseConfig.provider === 'live') {
    console.log(c.yellow('  Note: PROVIDER=live was overridden to mock for offline simulator mode.'));
  }
  console.log('  Type a bot command (e.g. /start, /help) or /simhelp for REPL commands.');
  console.log('');

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    terminal: Boolean(process.stdin.isTTY),
  });

  const promptStr = (): string => {
    const name = userNames.get(actingUserId) ?? `User${actingUserId}`;
    return `\n${c.bold(`[${name}:${actingUserId}]`)} > `;
  };

  if (process.stdin.isTTY) {
    rl.setPrompt(promptStr());
    rl.prompt();
  }

  try {
    for await (const rawLine of rl) {
      const line = rawLine.trim();
      if (!line) {
        if (process.stdin.isTTY) rl.prompt();
        continue;
      }

      if (line === '/quit' || line === '/exit') {
        console.log('Bye!');
        break;
      }

      if (line === '/simhelp') {
        printSimHelp();
      } else if (line === '/whoami') {
        console.log(
          `Acting as ${labelForChat(actingUserId)} | Clock: ${clock.now().toISOString()}`,
        );
      } else if (line === '/health') {
        console.log(JSON.stringify(buildHealthPayload(container), null, 2));
      } else if (line.startsWith('/as ')) {
        const parts = line.slice(4).trim().split(/\s+/).filter(Boolean);
        const idRaw = parts[0];
        if (!idRaw || !/^\d+$/.test(idRaw)) {
          console.log('Usage: /as <numeric_telegram_id> [name]');
        } else {
          actingUserId = Number(idRaw);
          if (parts.length > 1) {
            userNames.set(actingUserId, parts.slice(1).join(' '));
          } else if (!userNames.has(actingUserId)) {
            userNames.set(actingUserId, `User${actingUserId}`);
          }
          console.log(c.cyan(`Switched acting user to ${labelForChat(actingUserId)}`));
        }
      } else if (line.startsWith('/click')) {
        const arg = line.slice(6).trim();
        const n = Number(arg);
        const kb = lastKeyboardByChat.get(actingUserId);
        if (!kb || kb.buttons.length === 0) {
          console.log('No inline buttons found on the last bot message for this user.');
        } else if (!Number.isInteger(n) || n < 1 || n > kb.buttons.length) {
          console.log(`Please pick a button number between 1 and ${kb.buttons.length}.`);
        } else {
          const btn = kb.buttons[n - 1]!;
          if (!btn.callbackData) {
            console.log(`Button "${btn.text}" has no callback_data.`);
          } else {
            console.log(c.dim(`  (clicking [${n}: ${btn.text}] -> ${btn.callbackData})`));
            await bot.handleUpdate(
              transport.makeCallbackUpdate({
                userId: actingUserId,
                data: btn.callbackData,
                messageId: kb.messageId,
                firstName: userNames.get(actingUserId) ?? `User${actingUserId}`,
                dateSec: Math.floor(clock.nowMs() / 1000),
              }),
            );
            await scheduler.runOutbox();
          }
        }
      } else if (line.startsWith('/file ')) {
        const target = line.slice(6).trim().replace(/^["']|["']$/g, '');
        const resolved = path.resolve(process.cwd(), target);
        if (!fs.existsSync(resolved)) {
          console.log(`File not found: ${resolved}`);
        } else {
          const buf = fs.readFileSync(resolved);
          const filename = path.basename(resolved);
          console.log(c.dim(`  (uploading ${filename}, ${formatBytes(buf.length)})`));
          await bot.handleUpdate(
            transport.makeDocumentUpdate({
              userId: actingUserId,
              filename,
              content: buf,
              mimeType: inferMimeType(filename),
              firstName: userNames.get(actingUserId) ?? `User${actingUserId}`,
              dateSec: Math.floor(clock.nowMs() / 1000),
            }),
          );
          await scheduler.runOutbox();
        }
      } else if (line.startsWith('/time ')) {
        const arg = line.slice(6).trim();
        const deltaMs = parseTimeOffsetMs(arg);
        if (deltaMs === null || deltaMs <= 0) {
          console.log('Usage: /time +<N><s|m|h|d>  (e.g. /time +2h, /time +15m, /time +1d)');
        } else {
          clock.advanceMs(deltaMs);
          console.log(c.cyan(`Clock advanced to ${clock.now().toISOString()}`));
          const res = await scheduler.runAllOnce();
          console.log(
            c.dim(
              `  jobs: polled=${res.pollFresh}/${res.pollSymbols} alerts=${res.alertsTriggered} moves=${res.movesEnqueued} digests=${res.digestsEnqueued} sent=${res.outboxSent} retried=${res.outboxRetried} dead=${res.outboxDead}`,
            ),
          );
        }
      } else if (line === '/jobs') {
        const res = await scheduler.runAllOnce();
        console.log(
          c.dim(
            `  jobs: polled=${res.pollFresh}/${res.pollSymbols} alerts=${res.alertsTriggered} moves=${res.movesEnqueued} digests=${res.digestsEnqueued} sent=${res.outboxSent} retried=${res.outboxRetried} dead=${res.outboxDead}`,
          ),
        );
      } else {
        // Support literal \n in single-line REPL for pasted `/import\ncol1,col2\n...`
        const text = line.startsWith('/import\\n') ? line.replaceAll('\\n', '\n') : line;
        await bot.handleUpdate(
          transport.makeTextUpdate({
            userId: actingUserId,
            text,
            firstName: userNames.get(actingUserId) ?? `User${actingUserId}`,
            username: (userNames.get(actingUserId) ?? `user${actingUserId}`)
              .toLowerCase()
              .replace(/[^a-z0-9_]/g, ''),
            dateSec: Math.floor(clock.nowMs() / 1000),
          }),
        );
        await scheduler.runOutbox();
      }

      if (process.stdin.isTTY) {
        rl.setPrompt(promptStr());
        rl.prompt();
      }
    }
  } finally {
    rl.close();
    await scheduler.stop(2_000);
    if (db.open) db.close();
  }
}

const isEntrypoint =
  process.argv[1] !== undefined &&
  (process.argv[1].endsWith('/simulate.ts') || process.argv[1].endsWith('/simulate.js'));

if (isEntrypoint) {
  runSimulator().catch((err: unknown) => {
    console.error('Simulator failed:', err);
    process.exit(1);
  });
}
