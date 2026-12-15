import { type AppDatabase } from '../index.js';
import { AccessRequestsRepo } from './accessRequests.js';
import { AlertsRepo } from './alerts.js';
import { EventsRepo } from './events.js';
import { ImportsRepo } from './imports.js';
import { InvitesRepo } from './invites.js';
import { KvRepo } from './kv.js';
import { NotificationsRepo } from './notifications.js';
import { PricesRepo } from './prices.js';
import { UpdatesRepo } from './updates.js';
import { UsersRepo } from './users.js';
import { WatchlistRepo } from './watchlist.js';

export interface Repos {
  db: AppDatabase;
  users: UsersRepo;
  invites: InvitesRepo;
  accessRequests: AccessRequestsRepo;
  watchlist: WatchlistRepo;
  alerts: AlertsRepo;
  prices: PricesRepo;
  notifications: NotificationsRepo;
  events: EventsRepo;
  updates: UpdatesRepo;
  imports: ImportsRepo;
  kv: KvRepo;
}

export function createRepos(db: AppDatabase): Repos {
  return {
    db,
    users: new UsersRepo(db),
    invites: new InvitesRepo(db),
    accessRequests: new AccessRequestsRepo(db),
    watchlist: new WatchlistRepo(db),
    alerts: new AlertsRepo(db),
    prices: new PricesRepo(db),
    notifications: new NotificationsRepo(db),
    events: new EventsRepo(db),
    updates: new UpdatesRepo(db),
    imports: new ImportsRepo(db),
    kv: new KvRepo(db),
  };
}
