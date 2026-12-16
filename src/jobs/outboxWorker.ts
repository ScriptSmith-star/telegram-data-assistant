import { type Api } from 'grammy';
import { type BotContainer } from '../bot/context.js';
import { type ProcessBatchResult } from '../services/notifications.js';

export async function runOutboxWorker(container: BotContainer, api: Api): Promise<ProcessBatchResult> {
  const res = await container.outbox.processBatch(api);
  if (res.sent > 0 || res.retried > 0 || res.dead > 0) {
    container.events.debug(
      'job.outbox',
      `Outbox batch: ${res.sent} sent, ${res.retried} retried, ${res.dead} dead, ${res.skipped} skipped`,
      { data: { ...res } },
    );
  }
  return res;
}
