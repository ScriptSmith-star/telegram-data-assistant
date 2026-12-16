import { type BotConfig, type Context, GrammyError, InputFile, type Transformer } from 'grammy';
import { type InlineKeyboardMarkup, type Update } from 'grammy/types';

type BotInfo = NonNullable<BotConfig<Context>['botInfo']>;

export interface CapturedApiCall {
  method: string;
  payload: Record<string, unknown>;
  result: unknown;
}

export interface CapturedMessage {
  messageId: number;
  chatId: number;
  text: string;
  replyMarkup?: InlineKeyboardMarkup;
  edited?: boolean;
}

export interface CapturedDocument {
  messageId: number;
  chatId: number;
  filename: string;
  content: Buffer;
  caption?: string;
}

export type TransportInterceptor = (
  method: string,
  payload: Record<string, unknown>,
) => void | Promise<void>;

export const FAKE_BOT_INFO: BotInfo = {
  id: 999_000_000,
  is_bot: true,
  first_name: 'Telegram Data Assistant',
  username: 'data_assistant_bot',
  can_join_groups: false,
  can_read_all_group_messages: false,
  supports_guest_queries: false,
  supports_inline_queries: false,
  needs_inline_query_location: false,
  can_connect_to_business: false,
  has_main_web_app: false,
  has_topics_enabled: false,
  allows_users_to_create_topics: false,
  has_topic_sidebar: false,
  can_manage_bots: false,
  supports_join_request_queries: false,
};

async function readInputFileBytes(input: unknown): Promise<{ filename: string; content: Buffer }> {
  if (input instanceof InputFile) {
    const filename = input.filename ?? 'file.bin';
    const raw = await input.toRaw();
    if (raw instanceof Uint8Array) {
      return { filename, content: Buffer.from(raw) };
    }
    const chunks: Buffer[] = [];
    if (Symbol.asyncIterator in raw) {
      for await (const chunk of raw) {
        chunks.push(Buffer.from(chunk));
      }
    } else {
      for (const chunk of raw) {
        chunks.push(Buffer.from(chunk));
      }
    }
    return { filename, content: Buffer.concat(chunks) };
  }
  return { filename: 'file.bin', content: Buffer.alloc(0) };
}

export function makeGrammyError(
  method: string,
  errorCode: number,
  description: string,
  parameters: { retry_after?: number } = {},
): GrammyError {
  return new GrammyError(
    `Call to '${method}' failed! (${errorCode}: ${description})`,
    { ok: false, error_code: errorCode, description, parameters },
    method,
    {},
  );
}

function asStr(v: unknown, fallback = ''): string {
  return typeof v === 'string' ? v : fallback;
}

export class MockTelegramTransport {
  public readonly calls: CapturedApiCall[] = [];
  public readonly messages: CapturedMessage[] = [];
  public readonly documents: CapturedDocument[] = [];
  public readonly callbacks: Array<{ callbackQueryId: string; text?: string; showAlert?: boolean }> = [];
  public readonly files = new Map<string, { filename: string; content: Buffer }>();
  public interceptor?: TransportInterceptor;

  private nextMessageId = 1;
  private nextUpdateId = 1;
  private nextFileSeq = 1;
  private onEvent?: (call: CapturedApiCall, doc?: CapturedDocument) => void;

  constructor(options: { initialUpdateId?: number; onEvent?: (call: CapturedApiCall, doc?: CapturedDocument) => void } = {}) {
    if (options.initialUpdateId && options.initialUpdateId > 0) {
      this.nextUpdateId = options.initialUpdateId + 1;
    }
    this.onEvent = options.onEvent;
  }

  setOnEvent(fn: (call: CapturedApiCall, doc?: CapturedDocument) => void): void {
    this.onEvent = fn;
  }

  clear(): void {
    this.calls.length = 0;
    this.messages.length = 0;
    this.documents.length = 0;
    this.callbacks.length = 0;
  }

  lastMessageFor(chatId?: number): CapturedMessage | undefined {
    for (let i = this.messages.length - 1; i >= 0; i--) {
      const m = this.messages[i]!;
      if (chatId === undefined || m.chatId === chatId) return m;
    }
    return undefined;
  }

  messagesFor(chatId: number): CapturedMessage[] {
    return this.messages.filter((m) => m.chatId === chatId);
  }

  registerFile(filename: string, content: Buffer | string): string {
    const fileId = `mock-file-${this.nextFileSeq++}`;
    const buf = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
    this.files.set(fileId, { filename, content: buf });
    return fileId;
  }

  readonly downloadFile = async (filePath: string): Promise<Buffer> => {
    const entry = this.files.get(filePath);
    if (!entry) {
      throw new Error(`Mock file not found: ${filePath}`);
    }
    return entry.content;
  };

  readonly transformer: Transformer = async (_prev, method, payload) => {
    const data = (payload ?? {}) as Record<string, unknown>;
    if (this.interceptor) {
      await this.interceptor(method, data);
    }

    let result: unknown = true;
    let doc: CapturedDocument | undefined;

    switch (method) {
      case 'getMe': {
        result = FAKE_BOT_INFO;
        break;
      }
      case 'sendMessage': {
        const messageId = this.nextMessageId++;
        const chatId = Number(data.chat_id);
        const text = asStr(data.text);
        const replyMarkup = data.reply_markup as InlineKeyboardMarkup | undefined;
        const msg: CapturedMessage = { messageId, chatId, text, replyMarkup };
        this.messages.push(msg);
        result = {
          message_id: messageId,
          date: Math.floor(Date.now() / 1000),
          chat: { id: chatId, type: 'private' },
          from: FAKE_BOT_INFO,
          text,
        };
        break;
      }
      case 'editMessageText': {
        const messageId = Number(data.message_id ?? 0);
        const chatId = Number(data.chat_id ?? 0);
        const text = asStr(data.text);
        const replyMarkup = data.reply_markup as InlineKeyboardMarkup | undefined;
        const msg: CapturedMessage = { messageId, chatId, text, replyMarkup, edited: true };
        this.messages.push(msg);
        result = {
          message_id: messageId,
          date: Math.floor(Date.now() / 1000),
          chat: { id: chatId, type: 'private' },
          from: FAKE_BOT_INFO,
          text,
        };
        break;
      }
      case 'editMessageReplyMarkup': {
        result = true;
        break;
      }
      case 'sendDocument': {
        const messageId = this.nextMessageId++;
        const chatId = Number(data.chat_id);
        const caption = typeof data.caption === 'string' ? data.caption : undefined;
        const parsed = await readInputFileBytes(data.document);
        doc = { messageId, chatId, filename: parsed.filename, content: parsed.content, caption };
        this.documents.push(doc);
        result = {
          message_id: messageId,
          date: Math.floor(Date.now() / 1000),
          chat: { id: chatId, type: 'private' },
          from: FAKE_BOT_INFO,
          document: {
            file_id: `sent-${messageId}`,
            file_unique_id: `sent-u-${messageId}`,
            file_name: parsed.filename,
            file_size: parsed.content.length,
          },
          caption,
        };
        break;
      }
      case 'answerCallbackQuery': {
        this.callbacks.push({
          callbackQueryId: asStr(data.callback_query_id),
          text: typeof data.text === 'string' ? data.text : undefined,
          showAlert: Boolean(data.show_alert),
        });
        result = true;
        break;
      }
      case 'sendChatAction':
      case 'setMyCommands':
      case 'deleteMyCommands':
      case 'setWebhook':
      case 'deleteWebhook': {
        result = true;
        break;
      }
      case 'getFile': {
        const fileId = asStr(data.file_id);
        const entry = this.files.get(fileId);
        if (!entry) {
          throw makeGrammyError('getFile', 400, 'Bad Request: invalid file_id');
        }
        result = {
          file_id: fileId,
          file_unique_id: `u-${fileId}`,
          file_size: entry.content.length,
          file_path: fileId,
        };
        break;
      }
      default: {
        result = true;
      }
    }

    const captured: CapturedApiCall = { method, payload: data, result };
    this.calls.push(captured);
    this.onEvent?.(captured, doc);

    // eslint-disable-next-line @typescript-eslint/no-unsafe-return
    return { ok: true, result } as Awaited<ReturnType<Transformer>>;
  };

  allocateUpdateId(): number {
    return this.nextUpdateId++;
  }

  allocateMessageId(): number {
    return this.nextMessageId++;
  }

  makeTextUpdate(params: {
    userId: number;
    text: string;
    firstName?: string;
    username?: string;
    chatId?: number;
    updateId?: number;
    dateSec?: number;
  }): Update {
    const updateId = params.updateId ?? this.allocateUpdateId();
    const messageId = this.allocateMessageId();
    const chatId = params.chatId ?? params.userId;
    const text = params.text;

    const entities: Array<{ type: 'bot_command'; offset: number; length: number }> = [];
    const cmdMatch = /^(\/[A-Za-z0-9_]+(?:@[A-Za-z0-9_]+)?)/.exec(text);
    if (cmdMatch && cmdMatch[1]) {
      entities.push({ type: 'bot_command', offset: 0, length: cmdMatch[1].length });
    }

    return {
      update_id: updateId,
      message: {
        message_id: messageId,
        date: params.dateSec ?? Math.floor(Date.now() / 1000),
        chat: { id: chatId, type: 'private', first_name: params.firstName ?? `User${params.userId}` },
        from: {
          id: params.userId,
          is_bot: false,
          first_name: params.firstName ?? `User${params.userId}`,
          username: params.username,
        },
        text,
        entities: entities.length > 0 ? entities : undefined,
      },
    };
  }

  makeDocumentUpdate(params: {
    userId: number;
    filename: string;
    content: Buffer | string;
    mimeType?: string;
    fileSizeOverride?: number;
    caption?: string;
    firstName?: string;
    username?: string;
    updateId?: number;
    dateSec?: number;
  }): Update {
    const fileId = this.registerFile(params.filename, params.content);
    const size =
      params.fileSizeOverride ??
      (Buffer.isBuffer(params.content) ? params.content.length : Buffer.byteLength(params.content));
    const updateId = params.updateId ?? this.allocateUpdateId();
    const messageId = this.allocateMessageId();

    return {
      update_id: updateId,
      message: {
        message_id: messageId,
        date: params.dateSec ?? Math.floor(Date.now() / 1000),
        chat: { id: params.userId, type: 'private', first_name: params.firstName ?? `User${params.userId}` },
        from: {
          id: params.userId,
          is_bot: false,
          first_name: params.firstName ?? `User${params.userId}`,
          username: params.username,
        },
        document: {
          file_id: fileId,
          file_unique_id: `u-${fileId}`,
          file_name: params.filename,
          mime_type: params.mimeType,
          file_size: size,
        },
        caption: params.caption,
      },
    };
  }

  makeCallbackUpdate(params: {
    userId: number;
    data: string;
    messageId?: number;
    firstName?: string;
    username?: string;
    updateId?: number;
    dateSec?: number;
  }): Update {
    const updateId = params.updateId ?? this.allocateUpdateId();
    const targetMsg =
      params.messageId !== undefined
        ? [...this.messages].reverse().find((m) => m.messageId === params.messageId && m.chatId === params.userId)
        : this.lastMessageFor(params.userId);
    const messageId = params.messageId ?? targetMsg?.messageId ?? 1;
    return {
      update_id: updateId,
      callback_query: {
        id: `cbq-${updateId}`,
        from: {
          id: params.userId,
          is_bot: false,
          first_name: params.firstName ?? `User${params.userId}`,
          username: params.username,
        },
        chat_instance: `ci-${params.userId}`,
        data: params.data,
        message: {
          message_id: messageId,
          date: params.dateSec ?? Math.floor(Date.now() / 1000),
          chat: { id: params.userId, type: 'private', first_name: params.firstName ?? `User${params.userId}` },
          from: FAKE_BOT_INFO,
          text: targetMsg?.text ?? '',
        },
      },
    };
  }
}
