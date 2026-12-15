import { type AppDatabase } from '../index.js';
import { type UserRole, type UserRow, type UserStatus } from '../types.js';

export interface CreateUserInput {
  telegramId: number;
  username?: string | null;
  firstName?: string | null;
  role: UserRole;
  status: UserStatus;
  tz: string;
  nowMs: number;
}

export class UsersRepo {
  constructor(private readonly db: AppDatabase) {}

  findById(telegramId: number): UserRow | undefined {
    return this.db
      .prepare('SELECT * FROM users WHERE telegram_id = ?')
      .get(telegramId) as UserRow | undefined;
  }

  create(input: CreateUserInput): UserRow {
    this.db
      .prepare(
        `INSERT INTO users (
          telegram_id, username, first_name, role, status, tz,
          digest_enabled, digest_time, notifications_enabled, created_at, last_seen_at
        ) VALUES (?, ?, ?, ?, ?, ?, 0, '09:00', 1, ?, ?)`,
      )
      .run(
        input.telegramId,
        input.username ?? null,
        input.firstName ?? null,
        input.role,
        input.status,
        input.tz,
        input.nowMs,
        input.nowMs,
      );
    const created = this.findById(input.telegramId);
    if (!created) throw new Error(`Failed to read back created user ${input.telegramId}`);
    return created;
  }

  upsertOwner(
    telegramId: number,
    tz: string,
    nowMs: number,
    profile?: { username?: string | null; firstName?: string | null },
  ): UserRow {
    const existing = this.findById(telegramId);
    if (!existing) {
      return this.create({
        telegramId,
        username: profile?.username ?? null,
        firstName: profile?.firstName ?? 'Owner',
        role: 'owner',
        status: 'active',
        tz,
        nowMs,
      });
    }
    if (existing.role !== 'owner' || existing.status !== 'active') {
      this.db
        .prepare("UPDATE users SET role = 'owner', status = 'active' WHERE telegram_id = ?")
        .run(telegramId);
      return this.findById(telegramId)!;
    }
    return existing;
  }

  touch(
    telegramId: number,
    nowMs: number,
    profile?: { username?: string | null; firstName?: string | null },
  ): void {
    if (profile) {
      this.db
        .prepare(
          `UPDATE users
           SET last_seen_at = ?,
               username = COALESCE(?, username),
               first_name = COALESCE(?, first_name)
           WHERE telegram_id = ?`,
        )
        .run(nowMs, profile.username ?? null, profile.firstName ?? null, telegramId);
    } else {
      this.db
        .prepare('UPDATE users SET last_seen_at = ? WHERE telegram_id = ?')
        .run(nowMs, telegramId);
    }
  }

  updateRole(telegramId: number, role: UserRole): boolean {
    const res = this.db
      .prepare('UPDATE users SET role = ? WHERE telegram_id = ?')
      .run(role, telegramId);
    return res.changes > 0;
  }

  updateStatus(telegramId: number, status: UserStatus): boolean {
    const res = this.db
      .prepare('UPDATE users SET status = ? WHERE telegram_id = ?')
      .run(status, telegramId);
    return res.changes > 0;
  }

  updateProfile(telegramId: number, username: string | null, firstName: string | null): void {
    this.db
      .prepare(
        `UPDATE users
         SET username = COALESCE(?, username), first_name = COALESCE(?, first_name)
         WHERE telegram_id = ?`,
      )
      .run(username, firstName, telegramId);
  }

  updateTz(telegramId: number, tz: string): boolean {
    const res = this.db
      .prepare('UPDATE users SET tz = ? WHERE telegram_id = ?')
      .run(tz, telegramId);
    return res.changes > 0;
  }

  updateDigestEnabled(telegramId: number, enabled: boolean): boolean {
    const res = this.db
      .prepare('UPDATE users SET digest_enabled = ? WHERE telegram_id = ?')
      .run(enabled ? 1 : 0, telegramId);
    return res.changes > 0;
  }

  updateDigestTime(telegramId: number, time: string): boolean {
    const res = this.db
      .prepare('UPDATE users SET digest_time = ? WHERE telegram_id = ?')
      .run(time, telegramId);
    return res.changes > 0;
  }

  updateNotificationsEnabled(telegramId: number, enabled: boolean): boolean {
    const res = this.db
      .prepare('UPDATE users SET notifications_enabled = ? WHERE telegram_id = ?')
      .run(enabled ? 1 : 0, telegramId);
    return res.changes > 0;
  }

  delete(telegramId: number): boolean {
    const res = this.db.prepare('DELETE FROM users WHERE telegram_id = ?').run(telegramId);
    return res.changes > 0;
  }

  listPaginated(limit: number, offset: number): { rows: UserRow[]; total: number } {
    const totalRow = this.db.prepare('SELECT COUNT(*) AS cnt FROM users').get() as { cnt: number };
    const rows = this.db
      .prepare(
        `SELECT * FROM users
         ORDER BY CASE role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END, created_at ASC
         LIMIT ? OFFSET ?`,
      )
      .all(limit, offset) as UserRow[];
    return { rows, total: totalRow.cnt };
  }

  listActive(): UserRow[] {
    return this.db
      .prepare("SELECT * FROM users WHERE status = 'active' ORDER BY created_at ASC")
      .all() as UserRow[];
  }

  listAdmins(): UserRow[] {
    return this.db
      .prepare(
        "SELECT * FROM users WHERE status = 'active' AND role IN ('owner', 'admin') ORDER BY created_at ASC",
      )
      .all() as UserRow[];
  }

  listWithDigestEnabled(): UserRow[] {
    return this.db
      .prepare("SELECT * FROM users WHERE status = 'active' AND digest_enabled = 1")
      .all() as UserRow[];
  }

  countByStatus(): Record<UserStatus, number> & { total: number } {
    const rows = this.db
      .prepare('SELECT status, COUNT(*) AS cnt FROM users GROUP BY status')
      .all() as Array<{ status: UserStatus; cnt: number }>;
    const counts = { active: 0, blocked: 0, pending: 0, total: 0 };
    for (const r of rows) {
      counts[r.status] = r.cnt;
      counts.total += r.cnt;
    }
    return counts;
  }
}
