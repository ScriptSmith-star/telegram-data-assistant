import { type BotContainer } from '../bot/context.js';

const DAY_MS = 24 * 3600_000;

export interface CleanupResult {
  eventsDeleted: number;
  snapshotsDeleted: number;
  updatesDeleted: number;
  notificationsDeleted: number;
}

export async function runCleanupJob(container: BotContainer): Promise<CleanupResult> {
  const nowMs = container.clock.nowMs();
  const eventsDeleted = container.repos.events.deleteOlderThan(nowMs - 30 * DAY_MS);
  const snapshotsDeleted = container.repos.prices.deleteOlderThan(nowMs - 14 * DAY_MS);
  const updatesDeleted = container.repos.updates.deleteOlderThan(nowMs - 2 * DAY_MS);
  const notificationsDeleted = container.repos.notifications.deleteSentOlderThan(nowMs - 30 * DAY_MS);

  container.events.info(
    'job.cleanup',
    `Retention cleanup: events=${eventsDeleted}, snapshots=${snapshotsDeleted}, updates=${updatesDeleted}, notifications=${notificationsDeleted}`,
    {
      data: { eventsDeleted, snapshotsDeleted, updatesDeleted, notificationsDeleted },
    },
  );

  return { eventsDeleted, snapshotsDeleted, updatesDeleted, notificationsDeleted };
}
