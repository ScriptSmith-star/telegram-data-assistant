import crypto from 'node:crypto';
import { type Clock } from '../clock.js';
import { type EventsRepo } from '../db/repos/events.js';
import { type EventLevel, type EventRow } from '../db/types.js';
import { type AppLogger } from '../logger.js';
import { redactText, redactUnknown } from '../redact.js';

const ERROR_ID_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';

export function generateErrorId(): string {
  const bytes = crypto.randomBytes(6);
  let out = 'ERR-';
  for (let i = 0; i < 6; i++) {
    out += ERROR_ID_ALPHABET[(bytes[i] ?? 0) % ERROR_ID_ALPHABET.length];
  }
  return out;
}

export function errorSignature(err: unknown): string {
  let basis: string;
  if (err instanceof Error) {
    const firstFrame = err.stack?.split('\n')[1]?.trim() ?? '';
    basis = `${err.name}:${err.message}:${firstFrame}`;
  } else {
    basis = String(err);
  }
  return crypto.createHash('sha256').update(basis).digest('hex').slice(0, 12);
}

export interface RecordEventParams {
  level: EventLevel;
  type: string;
  message: string;
  userId?: number | null;
  chatId?: number | null;
  command?: string | null;
  data?: Record<string, unknown> | null;
  errorId?: string | null;
}

export class EventsService {
  constructor(
    private readonly repo: EventsRepo,
    private readonly logger: AppLogger,
    private readonly clock: Clock,
  ) {}

  record(params: RecordEventParams): number {
    const ts = this.clock.nowMs();
    const safeMessage = redactText(params.message);
    const safeData =
      params.data !== undefined && params.data !== null
        ? (redactUnknown(params.data) as Record<string, unknown>)
        : params.data;
    const logPayload = {
      eventType: params.type,
      userId: params.userId ?? undefined,
      chatId: params.chatId ?? undefined,
      command: params.command ?? undefined,
      errorId: params.errorId ?? undefined,
      ...(safeData ? { data: safeData } : {}),
    };
    this.logger[params.level](logPayload, safeMessage);

    try {
      return this.repo.insert({
        ts,
        level: params.level,
        type: params.type,
        userId: params.userId,
        chatId: params.chatId,
        command: params.command,
        message: safeMessage,
        data: safeData,
        errorId: params.errorId,
      });
    } catch (dbErr) {
      this.logger.error({ err: dbErr, eventType: params.type }, 'Failed to persist event to SQLite');
      return -1;
    }
  }

  debug(type: string, message: string, extra?: Omit<RecordEventParams, 'level' | 'type' | 'message'>): number {
    return this.record({ level: 'debug', type, message, ...extra });
  }

  info(type: string, message: string, extra?: Omit<RecordEventParams, 'level' | 'type' | 'message'>): number {
    return this.record({ level: 'info', type, message, ...extra });
  }

  warn(type: string, message: string, extra?: Omit<RecordEventParams, 'level' | 'type' | 'message'>): number {
    return this.record({ level: 'warn', type, message, ...extra });
  }

  error(
    type: string,
    message: string,
    extra?: Omit<RecordEventParams, 'level' | 'type' | 'message'>,
  ): { id: number; errorId: string } {
    const errorId = extra?.errorId ?? generateErrorId();
    const id = this.record({ level: 'error', type, message, ...extra, errorId });
    return { id, errorId };
  }

  audit(
    action: string,
    actorId: number,
    targetId: number | null,
    message: string,
    data?: Record<string, unknown>,
  ): number {
    return this.info(`admin.${action}`, message, {
      userId: actorId,
      data: { actorId, targetId, ...data },
    });
  }

  query(filters: { limit?: number; level?: EventLevel; type?: string; userId?: number }): EventRow[] {
    return this.repo.query(filters);
  }

  recentErrors(limit = 10): EventRow[] {
    return this.repo.recentErrors(limit);
  }

  findByErrorId(errorId: string): EventRow | undefined {
    return this.repo.findByErrorId(errorId.trim().toUpperCase());
  }

  countByTypeSince(type: string, sinceMs: number): number {
    return this.repo.countByTypeSince(type, sinceMs);
  }
}
