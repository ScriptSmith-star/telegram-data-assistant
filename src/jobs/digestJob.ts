import { type BotContainer } from '../bot/context.js';
import { type DigestRunSummary } from '../services/digest.js';

export async function runDigestJob(container: BotContainer): Promise<DigestRunSummary> {
  const summary = await container.digest.enqueueDueDigests();
  if (summary.enqueued > 0 || summary.skippedWindow > 0) {
    container.events.info(
      'job.digest',
      `Digest check: ${summary.enqueued} enqueued, ${summary.skippedWindow} skipped (of ${summary.checked})`,
      { data: { ...summary } },
    );
  }
  return summary;
}
