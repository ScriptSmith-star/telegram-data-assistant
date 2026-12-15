import { Cron } from 'croner';
import { type Api } from 'grammy';
import { type BotContainer } from '../bot/context.js';
import { runAlertEval } from './alertEval.js';
import { runCleanupJob } from './cleanup.js';
import { runDigestJob } from './digestJob.js';
import { runOutboxWorker } from './outboxWorker.js';
import { runPricePoll } from './pricePoll.js';

export type JobName = 'pricePoll' | 'digest' | 'outbox' | 'cleanup';

export interface RunAllSummary {
  pollSymbols: number;
  pollFresh: number;
  alertsTriggered: number;
  movesEnqueued: number;
  digestsEnqueued: number;
  outboxSent: number;
  outboxRetried: number;
  outboxDead: number;
}

export class JobScheduler {
  private readonly running = new Set<JobName>();
  private readonly inflight = new Set<Promise<unknown>>();
  private readonly crons: Cron[] = [];
  private stopped = false;

  constructor(
    private readonly container: BotContainer,
    private readonly api: Api,
  ) {}

  private async withMutex<T>(name: JobName, fn: () => Promise<T>): Promise<T | undefined> {
    if (this.running.has(name)) {
      this.container.logger.debug({ job: name }, 'Skipping overlapping job run');
      return undefined;
    }
    this.running.add(name);
    const p = (async () => {
      try {
        return await fn();
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.container.events.error('job.error', `Scheduled job "${name}" failed: ${msg}`, {
          data: {
            job: name,
            stack: err instanceof Error ? err.stack : undefined,
          },
        });
        return undefined;
      } finally {
        this.running.delete(name);
      }
    })();

    this.inflight.add(p);
    try {
      return await p;
    } finally {
      this.inflight.delete(p);
    }
  }

  async runPollAndAlerts() {
    return this.withMutex('pricePoll', async () => {
      const poll = await runPricePoll(this.container);
      const evalRes = await runAlertEval(this.container, poll.quotes);
      return { poll, evalRes };
    });
  }

  async runDigest() {
    return this.withMutex('digest', () => runDigestJob(this.container));
  }

  async runOutbox() {
    return this.withMutex('outbox', () => runOutboxWorker(this.container, this.api));
  }

  async runCleanup() {
    return this.withMutex('cleanup', () => runCleanupJob(this.container));
  }

  async runAllOnce(): Promise<RunAllSummary> {
    const pollRes = await this.runPollAndAlerts();
    const digestRes = await this.runDigest();
    const outboxRes = await this.runOutbox();
    return {
      pollSymbols: pollRes?.poll.symbols.length ?? 0,
      pollFresh: pollRes?.poll.fetched ?? 0,
      alertsTriggered: pollRes?.evalRes.alerts.triggered ?? 0,
      movesEnqueued: pollRes?.evalRes.moves.enqueued ?? 0,
      digestsEnqueued: digestRes?.enqueued ?? 0,
      outboxSent: outboxRes?.sent ?? 0,
      outboxRetried: outboxRes?.retried ?? 0,
      outboxDead: outboxRes?.dead ?? 0,
    };
  }

  start(): void {
    this.stopped = false;
    const pollSec = this.container.config.pollIntervalSec;

    // Price poll + alert evaluation every POLL_INTERVAL_SEC seconds
    const pollCron = new Cron('* * * * * *', { interval: pollSec, protect: true }, () => {
      if (!this.stopped) void this.runPollAndAlerts();
    });

    // Digest check every minute
    const digestCron = new Cron('0 * * * * *', { protect: true }, () => {
      if (!this.stopped) void this.runDigest();
    });

    // Outbox worker every 2 seconds
    const outboxCron = new Cron('*/2 * * * * *', { protect: true }, () => {
      if (!this.stopped) void this.runOutbox();
    });

    // Daily retention cleanup at 03:15 UTC
    const cleanupCron = new Cron('0 15 3 * * *', { timezone: 'UTC', protect: true }, () => {
      if (!this.stopped) void this.runCleanup();
    });

    this.crons.push(pollCron, digestCron, outboxCron, cleanupCron);
  }

  async stop(timeoutMs = 10_000): Promise<void> {
    this.stopped = true;
    for (const c of this.crons) {
      c.stop();
    }
    this.crons.length = 0;

    if (this.inflight.size === 0) return;
    await Promise.race([
      Promise.allSettled(Array.from(this.inflight)),
      new Promise<void>((resolve) => {
        const t = setTimeout(resolve, timeoutMs);
        t.unref?.();
      }),
    ]);
  }
}
