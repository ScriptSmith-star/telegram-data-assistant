import crypto from 'node:crypto';
import { InlineKeyboard } from 'grammy';
import { messages } from '../bot/messages.js';
import { type Clock } from '../clock.js';
import { type AppConfig } from '../config.js';
import { type Repos } from '../db/repos/index.js';
import {
  type AccessRequestRow,
  type InviteRole,
  type InviteRow,
  type UserRole,
  type UserRow,
} from '../db/types.js';
import { type EventsService } from './events.js';
import { type OutboxService } from './notifications.js';

const INVITE_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';

function generateInviteCode(): string {
  const bytes = crypto.randomBytes(8);
  let out = '';
  for (let i = 0; i < 8; i++) {
    if (i === 4) out += '-';
    out += INVITE_ALPHABET[(bytes[i] ?? 0) % INVITE_ALPHABET.length];
  }
  return out;
}

export type ServiceResult<T = void> =
  | ({ ok: true } & (T extends void ? object : { data: T }))
  | { ok: false; reason: string; message: string };

export function isAdminRole(role: UserRole): boolean {
  return role === 'owner' || role === 'admin';
}

export function canManageTarget(actor: UserRow, target: UserRow): { allowed: boolean; message?: string } {
  if (target.role === 'owner') {
    return { allowed: false, message: 'The bot owner cannot be modified or removed.' };
  }
  if (actor.telegram_id === target.telegram_id) {
    return { allowed: false, message: 'You cannot perform this action on your own account.' };
  }
  if (actor.role === 'owner') {
    return { allowed: true };
  }
  if (actor.role === 'admin') {
    if (target.role === 'admin') {
      return { allowed: false, message: 'Admins cannot modify other admins.' };
    }
    return { allowed: true };
  }
  return { allowed: false, message: 'Insufficient permissions.' };
}

export class AccessService {
  constructor(
    private readonly repos: Repos,
    private readonly events: EventsService,
    private readonly outbox: OutboxService,
    private readonly config: AppConfig,
    private readonly clock: Clock,
  ) {}

  ensureOwner(profile?: { username?: string | null; firstName?: string | null }): UserRow {
    return this.repos.users.upsertOwner(
      this.config.ownerTelegramId,
      this.config.defaultTz,
      this.clock.nowMs(),
      profile,
    );
  }

  createInvite(actor: UserRow, role: InviteRole, hours: number): ServiceResult<InviteRow> {
    if (!isAdminRole(actor.role)) {
      return { ok: false, reason: 'forbidden', message: 'Admin permissions required.' };
    }
    if (role === 'admin' && actor.role !== 'owner') {
      return { ok: false, reason: 'forbidden', message: 'Only the owner can create admin invites.' };
    }
    if (!Number.isFinite(hours) || hours < 1 || hours > 24 * 30) {
      return { ok: false, reason: 'invalid', message: 'Expiry hours must be between 1 and 720.' };
    }

    const nowMs = this.clock.nowMs();
    const expiresAt = nowMs + Math.round(hours * 3600_000);
    const code = generateInviteCode();
    const invite = this.repos.invites.create({
      code,
      role,
      createdBy: actor.telegram_id,
      expiresAt,
      nowMs,
    });

    this.events.audit('invite', actor.telegram_id, null, `Created ${role} invite expiring in ${hours}h`, {
      role,
      hours,
      expiresAt,
    });
    return { ok: true, data: invite };
  }

  redeemInvite(
    rawCode: string,
    applicant: { telegramId: number; username?: string | null; firstName?: string | null },
  ): ServiceResult<UserRow> {
    const code = rawCode.trim().toUpperCase();
    if (!code) {
      return { ok: false, reason: 'invalid', message: 'Please provide an invite code.' };
    }

    const nowMs = this.clock.nowMs();
    const tx = this.repos.db.transaction((): ServiceResult<UserRow> => {
      const existing = this.repos.users.findById(applicant.telegramId);
      if (existing) {
        if (existing.status === 'active') {
          return { ok: false, reason: 'already_active', message: 'You already have active access.' };
        }
        if (existing.status === 'blocked') {
          return { ok: false, reason: 'blocked', message: 'Access revoked.' };
        }
      }

      // If user does not exist yet, check invite validity BEFORE inserting user so FK invites.used_by succeeds.
      const invite = this.repos.invites.findByCode(code);
      if (!invite || invite.used_at !== null || invite.expires_at <= nowMs) {
        return { ok: false, reason: 'invalid', message: 'Invalid, expired, or already-used invite code.' };
      }

      let user: UserRow;
      if (existing) {
        this.repos.users.updateRole(applicant.telegramId, invite.role);
        this.repos.users.updateStatus(applicant.telegramId, 'active');
        this.repos.users.updateProfile(
          applicant.telegramId,
          applicant.username ?? null,
          applicant.firstName ?? null,
        );
        user = this.repos.users.findById(applicant.telegramId)!;
      } else {
        user = this.repos.users.create({
          telegramId: applicant.telegramId,
          username: applicant.username ?? null,
          firstName: applicant.firstName ?? null,
          role: invite.role,
          status: 'active',
          tz: this.config.defaultTz,
          nowMs,
        });
      }

      const claimed = this.repos.invites.markUsedIfValid(code, applicant.telegramId, nowMs);
      if (!claimed) {
        throw new Error('INVITE_RACE');
      }

      // Mark any pending access request as approved too.
      this.repos.accessRequests.decideIfPending(
        applicant.telegramId,
        'approved',
        invite.created_by ?? this.config.ownerTelegramId,
        nowMs,
      );

      return { ok: true, data: user };
    });

    try {
      const result = tx();
      if (result.ok) {
        this.events.info('auth.invite_redeemed', `User ${applicant.telegramId} joined via invite`, {
          userId: applicant.telegramId,
          data: { role: result.data.role },
        });
      }
      return result;
    } catch (err) {
      if (err instanceof Error && err.message === 'INVITE_RACE') {
        return { ok: false, reason: 'invalid', message: 'Invalid, expired, or already-used invite code.' };
      }
      throw err;
    }
  }

  requestAccess(applicant: {
    telegramId: number;
    username?: string | null;
    firstName?: string | null;
  }): { status: 'created' | 'pending' | 'approved' | 'denied'; row?: AccessRequestRow } {
    const existingUser = this.repos.users.findById(applicant.telegramId);
    if (existingUser?.status === 'active') return { status: 'approved' };
    if (existingUser?.status === 'blocked') return { status: 'denied' };

    const nowMs = this.clock.nowMs();
    this.ensureOwner();

    const { created, row } = this.repos.accessRequests.createIfNotExists({
      telegramId: applicant.telegramId,
      username: applicant.username ?? null,
      firstName: applicant.firstName ?? null,
      nowMs,
    });

    if (!created) {
      if (row.status === 'pending') return { status: 'pending', row };
      if (row.status === 'approved') return { status: 'approved', row };
      return { status: 'denied', row };
    }

    const admins = this.repos.users.listAdmins();
    const keyboard = new InlineKeyboard()
      .text('✅ Approve', `req:approve:${applicant.telegramId}`)
      .text('❌ Deny', `req:deny:${applicant.telegramId}`);

    for (const admin of admins) {
      const dedupeKey =
        admin.telegram_id === this.config.ownerTelegramId
          ? `access_request:${applicant.telegramId}`
          : `access_request:${applicant.telegramId}:${admin.telegram_id}`;
      this.outbox.enqueue({
        userId: admin.telegram_id,
        kind: 'admin',
        dedupeKey,
        payload: {
          text: messages.requestAdminNotification(row, admin.tz),
          replyMarkup: keyboard,
          summary: `Access request from ${applicant.telegramId}`,
        },
      });
    }

    this.events.info('auth.access_requested', `Access requested by ${applicant.telegramId}`, {
      userId: applicant.telegramId,
      data: { username: applicant.username ?? null, firstName: applicant.firstName ?? null },
    });
    return { status: 'created', row };
  }

  approveRequest(actor: UserRow, telegramId: number): ServiceResult<{ user: UserRow; alreadyDecided: boolean }> {
    if (!isAdminRole(actor.role)) {
      return { ok: false, reason: 'forbidden', message: 'Admin permissions required.' };
    }
    const nowMs = this.clock.nowMs();

    const tx = this.repos.db.transaction(
      (): ServiceResult<{ user: UserRow; alreadyDecided: boolean }> => {
        const req = this.repos.accessRequests.findById(telegramId);
        if (!req) {
          return { ok: false, reason: 'not_found', message: `No access request found for ${telegramId}.` };
        }
        const existing = this.repos.users.findById(telegramId);
        if (existing?.status === 'blocked') {
          return { ok: false, reason: 'blocked', message: `User ${telegramId} is blocked. Unblock them first.` };
        }

        const changed = this.repos.accessRequests.decideIfPending(
          telegramId,
          'approved',
          actor.telegram_id,
          nowMs,
        );
        if (!changed) {
          if (existing?.status === 'active') {
            return { ok: true, data: { user: existing, alreadyDecided: true } };
          }
          return { ok: false, reason: 'already_decided', message: `Request was already ${req.status}.` };
        }

        const user = existing
          ? (() => {
              this.repos.users.updateStatus(telegramId, 'active');
              this.repos.users.updateProfile(telegramId, req.username, req.first_name);
              return this.repos.users.findById(telegramId)!;
            })()
          : this.repos.users.create({
              telegramId,
              username: req.username,
              firstName: req.first_name,
              role: 'user',
              status: 'active',
              tz: this.config.defaultTz,
              nowMs,
            });

        return { ok: true, data: { user, alreadyDecided: false } };
      },
    );

    const res = tx();
    if (res.ok && !res.data.alreadyDecided) {
      this.events.audit('approve', actor.telegram_id, telegramId, `Approved access request for ${telegramId}`);
      this.outbox.enqueue({
        userId: telegramId,
        kind: 'system',
        dedupeKey: `access_approved:${telegramId}`,
        payload: {
          text: messages.requestApprovedUser,
          summary: 'Access request approved',
        },
      });
    }
    return res;
  }

  denyRequest(actor: UserRow, telegramId: number): ServiceResult<{ alreadyDecided: boolean }> {
    if (!isAdminRole(actor.role)) {
      return { ok: false, reason: 'forbidden', message: 'Admin permissions required.' };
    }
    const req = this.repos.accessRequests.findById(telegramId);
    if (!req) {
      return { ok: false, reason: 'not_found', message: `No access request found for ${telegramId}.` };
    }
    const changed = this.repos.accessRequests.decideIfPending(
      telegramId,
      'denied',
      actor.telegram_id,
      this.clock.nowMs(),
    );
    if (!changed) {
      return { ok: true, data: { alreadyDecided: true } };
    }
    this.events.audit('deny', actor.telegram_id, telegramId, `Denied access request for ${telegramId}`);
    return { ok: true, data: { alreadyDecided: false } };
  }

  addUser(actor: UserRow, telegramId: number, role: InviteRole): ServiceResult<UserRow> {
    if (!isAdminRole(actor.role)) {
      return { ok: false, reason: 'forbidden', message: 'Admin permissions required.' };
    }
    if (role === 'admin' && actor.role !== 'owner') {
      return { ok: false, reason: 'forbidden', message: 'Only the owner can add users with admin role.' };
    }
    const existing = this.repos.users.findById(telegramId);
    if (existing) {
      if (existing.status === 'active') {
        return { ok: false, reason: 'exists', message: `User ${telegramId} already exists (${existing.role}).` };
      }
      const check = canManageTarget(actor, existing);
      if (!check.allowed) {
        return { ok: false, reason: 'forbidden', message: check.message ?? 'Not allowed.' };
      }
      this.repos.users.updateRole(telegramId, role);
      this.repos.users.updateStatus(telegramId, 'active');
      const updated = this.repos.users.findById(telegramId)!;
      this.events.audit('adduser', actor.telegram_id, telegramId, `Reactivated user ${telegramId} as ${role}`, { role });
      return { ok: true, data: updated };
    }

    const user = this.repos.users.create({
      telegramId,
      role,
      status: 'active',
      tz: this.config.defaultTz,
      nowMs: this.clock.nowMs(),
    });
    this.events.audit('adduser', actor.telegram_id, telegramId, `Added user ${telegramId} as ${role}`, { role });
    return { ok: true, data: user };
  }

  removeUser(actor: UserRow, telegramId: number): ServiceResult {
    const target = this.repos.users.findById(telegramId);
    if (!target) {
      return { ok: false, reason: 'not_found', message: `User ${telegramId} not found.` };
    }
    const check = canManageTarget(actor, target);
    if (!check.allowed) {
      return { ok: false, reason: 'forbidden', message: check.message ?? 'Not allowed.' };
    }
    this.repos.users.delete(telegramId);
    this.events.audit('removeuser', actor.telegram_id, telegramId, `Removed user ${telegramId}`);
    return { ok: true };
  }

  blockUser(actor: UserRow, telegramId: number): ServiceResult {
    const target = this.repos.users.findById(telegramId);
    if (!target) {
      return { ok: false, reason: 'not_found', message: `User ${telegramId} not found.` };
    }
    const check = canManageTarget(actor, target);
    if (!check.allowed) {
      return { ok: false, reason: 'forbidden', message: check.message ?? 'Not allowed.' };
    }
    if (target.status === 'blocked') {
      return { ok: false, reason: 'noop', message: `User ${telegramId} is already blocked.` };
    }
    this.repos.users.updateStatus(telegramId, 'blocked');
    this.events.audit('block', actor.telegram_id, telegramId, `Blocked user ${telegramId}`);
    return { ok: true };
  }

  unblockUser(actor: UserRow, telegramId: number): ServiceResult<UserRow> {
    const target = this.repos.users.findById(telegramId);
    if (!target) {
      return { ok: false, reason: 'not_found', message: `User ${telegramId} not found.` };
    }
    const check = canManageTarget(actor, target);
    if (!check.allowed) {
      return { ok: false, reason: 'forbidden', message: check.message ?? 'Not allowed.' };
    }
    if (target.status !== 'blocked') {
      return { ok: false, reason: 'noop', message: `User ${telegramId} is not blocked.` };
    }
    this.repos.users.updateStatus(telegramId, 'active');
    const updated = this.repos.users.findById(telegramId)!;
    this.events.audit('unblock', actor.telegram_id, telegramId, `Unblocked user ${telegramId}`);
    return { ok: true, data: updated };
  }

  promoteUser(actor: UserRow, telegramId: number): ServiceResult<UserRow> {
    if (actor.role !== 'owner') {
      return { ok: false, reason: 'forbidden', message: 'Only the owner can promote users.' };
    }
    const target = this.repos.users.findById(telegramId);
    if (!target) {
      return { ok: false, reason: 'not_found', message: `User ${telegramId} not found.` };
    }
    if (target.role === 'owner') {
      return { ok: false, reason: 'forbidden', message: 'User is already the owner.' };
    }
    if (target.role === 'admin') {
      return { ok: false, reason: 'noop', message: `User ${telegramId} is already an admin.` };
    }
    this.repos.users.updateRole(telegramId, 'admin');
    const updated = this.repos.users.findById(telegramId)!;
    this.events.audit('promote', actor.telegram_id, telegramId, `Promoted user ${telegramId} to admin`);
    return { ok: true, data: updated };
  }

  demoteUser(actor: UserRow, telegramId: number): ServiceResult<UserRow> {
    if (actor.role !== 'owner') {
      return { ok: false, reason: 'forbidden', message: 'Only the owner can demote admins.' };
    }
    const target = this.repos.users.findById(telegramId);
    if (!target) {
      return { ok: false, reason: 'not_found', message: `User ${telegramId} not found.` };
    }
    if (target.role === 'owner') {
      return { ok: false, reason: 'forbidden', message: 'The bot owner cannot be demoted.' };
    }
    if (target.role === 'user') {
      return { ok: false, reason: 'noop', message: `User ${telegramId} is already a regular user.` };
    }
    this.repos.users.updateRole(telegramId, 'user');
    const updated = this.repos.users.findById(telegramId)!;
    this.events.audit('demote', actor.telegram_id, telegramId, `Demoted admin ${telegramId} to user`);
    return { ok: true, data: updated };
  }
}
