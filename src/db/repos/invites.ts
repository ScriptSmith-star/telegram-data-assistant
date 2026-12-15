import { type AppDatabase } from '../index.js';
import { type InviteRole, type InviteRow } from '../types.js';

export class InvitesRepo {
  constructor(private readonly db: AppDatabase) {}

  create(input: {
    code: string;
    role: InviteRole;
    createdBy: number;
    expiresAt: number;
    nowMs: number;
  }): InviteRow {
    this.db
      .prepare(
        `INSERT INTO invites (code, role, created_by, expires_at, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(input.code, input.role, input.createdBy, input.expiresAt, input.nowMs);
    return this.findByCode(input.code)!;
  }

  findByCode(code: string): InviteRow | undefined {
    return this.db
      .prepare('SELECT * FROM invites WHERE code = ?')
      .get(code) as InviteRow | undefined;
  }

  markUsedIfValid(code: string, usedBy: number, nowMs: number): InviteRow | undefined {
    const res = this.db
      .prepare(
        `UPDATE invites
         SET used_by = ?, used_at = ?
         WHERE code = ? AND used_at IS NULL AND expires_at > ?`,
      )
      .run(usedBy, nowMs, code, nowMs);
    if (res.changes === 0) return undefined;
    return this.findByCode(code);
  }
}
