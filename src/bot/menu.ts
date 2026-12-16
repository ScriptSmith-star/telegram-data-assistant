import { type Api } from 'grammy';
import { type BotCommand } from 'grammy/types';
import { type UserRole } from '../db/types.js';
import { type AppLogger } from '../logger.js';

export const PUBLIC_COMMANDS: BotCommand[] = [
  { command: 'start', description: 'Start or request access' },
  { command: 'help', description: 'Show available commands' },
];

export const USER_COMMANDS: BotCommand[] = [
  { command: 'start', description: 'Welcome and quick actions' },
  { command: 'price', description: 'Get latest asset price' },
  { command: 'convert', description: 'Convert between crypto and fiat' },
  { command: 'watch', description: 'Manage your watchlist' },
  { command: 'alert', description: 'Create or delete a price alert' },
  { command: 'alerts', description: 'List your price alerts' },
  { command: 'report', description: 'Watchlist report and CSV export' },
  { command: 'digest', description: 'Configure or preview daily digest' },
  { command: 'tz', description: 'Set your IANA timezone' },
  { command: 'import', description: 'Analyze a CSV/TSV file' },
  { command: 'history', description: 'Recent notifications and imports' },
  { command: 'settings', description: 'View and toggle preferences' },
  { command: 'status', description: 'Bot and provider status' },
  { command: 'help', description: 'Show command reference' },
];

export const ADMIN_COMMANDS: BotCommand[] = [
  { command: 'users', description: 'List authorized users' },
  { command: 'adduser', description: 'Add a user by Telegram ID' },
  { command: 'removeuser', description: 'Remove a user by Telegram ID' },
  { command: 'block', description: 'Block a user' },
  { command: 'unblock', description: 'Unblock a user' },
  { command: 'requests', description: 'Review pending access requests' },
  { command: 'invite', description: 'Create single-use invite code' },
  { command: 'broadcast', description: 'Send message to active users' },
  { command: 'logs', description: 'Inspect recent event logs' },
  { command: 'errors', description: 'Inspect recent error events' },
  { command: 'error', description: 'Inspect a single error by ID' },
  { command: 'stats', description: 'View operational statistics' },
];

export const OWNER_COMMANDS: BotCommand[] = [
  { command: 'promote', description: 'Promote a user to admin' },
  { command: 'demote', description: 'Demote an admin to user' },
];

export const DEMO_ADMIN_COMMANDS: BotCommand[] = [
  { command: 'simulate', description: 'Override mock price or failure' },
];

export function commandsForRole(role: UserRole, includeSimulate: boolean): BotCommand[] {
  if (role === 'user') return USER_COMMANDS;
  const list = [...USER_COMMANDS, ...ADMIN_COMMANDS];
  if (role === 'owner') list.push(...OWNER_COMMANDS);
  if (includeSimulate) list.push(...DEMO_ADMIN_COMMANDS);
  return list;
}

export async function syncDefaultCommands(api: Api, logger: AppLogger): Promise<void> {
  try {
    await api.setMyCommands(PUBLIC_COMMANDS, { scope: { type: 'default' } });
  } catch (err) {
    logger.warn({ err }, 'Failed to sync default bot commands');
  }
}

export async function syncUserCommands(
  api: Api,
  telegramId: number,
  role: UserRole,
  includeSimulate: boolean,
  logger: AppLogger,
): Promise<void> {
  try {
    await api.setMyCommands(commandsForRole(role, includeSimulate), {
      scope: { type: 'chat', chat_id: telegramId },
    });
  } catch (err) {
    logger.debug({ err, telegramId, role }, 'Could not sync chat-scoped commands (user may not have started chat yet)');
  }
}

export async function clearUserCommands(
  api: Api,
  telegramId: number,
  logger: AppLogger,
): Promise<void> {
  try {
    await api.deleteMyCommands({ scope: { type: 'chat', chat_id: telegramId } });
  } catch (err) {
    logger.debug({ err, telegramId }, 'Could not clear chat-scoped commands');
  }
}
