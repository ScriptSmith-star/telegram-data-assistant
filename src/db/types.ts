export type UserRole = 'owner' | 'admin' | 'user';
export type InviteRole = 'admin' | 'user';
export type UserStatus = 'active' | 'blocked' | 'pending';
export type AccessRequestStatus = 'pending' | 'approved' | 'denied';
export type AlertDirection = 'above' | 'below';
export type AlertMode = 'once' | 'repeat';
export type AlertState = 'armed' | 'triggered' | 'disabled';
export type NotificationKind = 'alert' | 'digest' | 'move' | 'admin' | 'system';
export type NotificationStatus = 'pending' | 'sent' | 'failed' | 'dead';
export type EventLevel = 'debug' | 'info' | 'warn' | 'error';

export interface UserRow {
  telegram_id: number;
  username: string | null;
  first_name: string | null;
  role: UserRole;
  status: UserStatus;
  tz: string;
  digest_enabled: number;
  digest_time: string;
  notifications_enabled: number;
  created_at: number;
  last_seen_at: number;
}

export interface InviteRow {
  code: string;
  role: InviteRole;
  created_by: number | null;
  expires_at: number;
  used_by: number | null;
  used_at: number | null;
  created_at: number;
}

export interface AccessRequestRow {
  telegram_id: number;
  username: string | null;
  first_name: string | null;
  requested_at: number;
  status: AccessRequestStatus;
  decided_by: number | null;
  decided_at: number | null;
}

export interface WatchlistRow {
  user_id: number;
  symbol: string;
  created_at: number;
}

export interface AlertRow {
  id: number;
  user_id: number;
  symbol: string;
  direction: AlertDirection;
  threshold: number;
  mode: AlertMode;
  state: AlertState;
  trigger_seq: number;
  last_triggered_at: number | null;
  false_checks: number;
  snoozed_until: number | null;
  created_at: number;
}

export interface PriceSnapshotRow {
  id: number;
  symbol: string;
  price: number;
  quote: string;
  source: string;
  ts: number;
}

export interface NotificationRow {
  id: number;
  user_id: number;
  kind: NotificationKind;
  dedupe_key: string;
  payload: string;
  status: NotificationStatus;
  attempts: number;
  next_attempt_at: number;
  claimed_at: number | null;
  claim_token: string | null;
  telegram_message_id: number | null;
  sent_at: number | null;
  last_error: string | null;
  created_at: number;
}

export interface EventRow {
  id: number;
  ts: number;
  level: EventLevel;
  type: string;
  user_id: number | null;
  chat_id: number | null;
  command: string | null;
  message: string;
  data: string | null;
  error_id: string | null;
}

export interface ImportRow {
  id: number;
  user_id: number;
  filename: string;
  rows: number;
  columns: number;
  summary: string;
  created_at: number;
}

export interface KvRow {
  key: string;
  value: string;
}
