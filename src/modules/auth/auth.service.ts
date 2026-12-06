import { randomBytes } from "crypto";
import { prisma } from "@/lib/prisma";
import { hashPassword, comparePassword, hashToken } from "@/lib/password";
import { signAccessToken, signRefreshToken, verifyRefreshToken } from "@/lib/jwt";
import { ConflictError, UnauthorizedError, ForbiddenError } from "@/lib/errors";
import { sendMail, resetPasswordEmailTemplate } from "@/lib/mailer";
import { env } from "@/config/env";
import { slugify } from "@/lib/slugify";
import { logger } from "@/lib/logger";
import type { ChangePasswordInput, ForgotPasswordInput, LoginInput, RegisterInput, ResetPasswordInput } from "./auth.schema";
import type { GoogleProfile } from "@/lib/google-oauth";
import type { Prisma } from "@prisma/client";

const RESET_TOKEN_TTL_MS = 60 * 60 * 1000; // 1 hour

async function issueTokenPair(userId: string, workspaceId: string, role: string, isSuperAdmin = false) {
  const accessToken = signAccessToken({ userId, workspaceId, role, isSuperAdmin });
  const refreshToken = signRefreshToken(userId);

  await prisma.refreshToken.create({
    data: {
      userId,
      tokenHash: hashToken(refreshToken),
      expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
    },
  });

  return { accessToken, refreshToken };
}

const DEFAULT_INTEGRATION_TYPES = [
  "WHATSAPP", "TELEGRAM", "INSTAGRAM", "MESSENGER", "EMAIL", "CALENDLY", "GOOGLE_CALENDAR", "HUBSPOT", "GOOGLE_SHEETS",
] as const;
const DEFAULT_SOCIAL_PLATFORMS = ["INSTAGRAM", "FACEBOOK", "TIKTOK", "LINKEDIN"] as const;

/**
 * Manual super_admin approval is OFF. While it is off, anyone whose account is
 * still PENDING (signed up before approval was switched off) or REJECTED is
 * activated the next time they log in, instead of being stuck on "awaiting
 * approval". To bring approval back: set this to true (and see the
 * "APPROVAL FLOW" comments in register() and loginWithGoogle()).
 */
const APPROVAL_REQUIRED = false;

async function provisionWorkspace(
  tx: Prisma.TransactionClient,
  data: { accountId: string; userId: string; name: string; niche?: string | null }
) {
  const workspace = await tx.workspace.create({
    data: { accountId: data.accountId, name: data.name, slug: slugify(data.name), industry: data.niche ?? undefined },
  });
  const membership = await tx.membership.create({
    data: { userId: data.userId, workspaceId: workspace.id, role: "OWNER", status: "ACTIVE", joinedAt: new Date() },
  });
  await tx.integration.createMany({
    data: DEFAULT_INTEGRATION_TYPES.map((type) => ({ workspaceId: workspace.id, type, status: "NOT_CONNECTED" as const })),
  });
  await tx.socialAccount.createMany({
    data: DEFAULT_SOCIAL_PLATFORMS.map((platform) => ({ workspaceId: workspace.id, platform, status: "NOT_CONNECTED" as const })),
  });
  return { workspace, membership };
}

/** Activates a PENDING/REJECTED account and makes sure the user has a workspace. */
async function activatePendingAccount(
  userId: string,
  account: { id: string; businessName: string; niche?: string | null },
  existingMembership?: { workspaceId: string; role: string }
) {
  return prisma.$transaction(async (tx: Prisma.TransactionClient) => {
    await tx.account.update({
      where: { id: account.id },
      data: { status: "ACTIVE", rejectionReason: null, approvedAt: new Date() },
    });
    if (existingMembership) return { workspaceId: existingMembership.workspaceId, role: existingMembership.role };
    const { workspace, membership } = await provisionWorkspace(tx, {
      accountId: account.id,
      userId,
      name: account.businessName,
      niche: account.niche,
    });
    return { workspaceId: workspace.id, role: membership.role as string };
  });
}

/**
 * Same provisioning the super_admin approval step does (see
 * admin.service.approveAccount): creates the Workspace, makes the user its
 * OWNER and seeds the default integration rows. Used while manual approval is
 * switched off, so new signups get a workspace immediately.
 * To bring manual approval back, see the "APPROVAL FLOW" comments in register()
 * and loginWithGoogle().
 */
async function createActiveAccountWithWorkspace(data: {
  businessName: string;
  ownerEmail: string;
  niche?: string | null;
  phone?: string | null;
  user: { name: string; email: string; passwordHash?: string; googleId?: string; avatarUrl?: string | null };
}) {
  return prisma.$transaction(async (tx: Prisma.TransactionClient) => {
    const account = await tx.account.create({
      data: {
        businessName: data.businessName,
        ownerEmail: data.ownerEmail,
        niche: data.niche ?? undefined,
        phone: data.phone ?? undefined,
        status: "ACTIVE",
        approvedAt: new Date(),
        users: { create: data.user },
      },
      include: { users: true },
    });
    const user = account.users[0];

    const { workspace, membership } = await provisionWorkspace(tx, {
      accountId: account.id,
      userId: user.id,
      name: data.businessName,
      niche: data.niche,
    });

    return { account, user, workspace, membership };
  });
}

export async function register(input: RegisterInput) {
  const existing = await prisma.user.findUnique({ where: { email: input.email }, include: { account: true } });

  if (existing) {
    // Super admins and anyone without an Account at all (shouldn't normally
    // happen) fall back to the old hard block — nothing to "re-appeal".
    // Same for PENDING/ACTIVE/SUSPENDED: those are live applications or
    // accounts, not something a fresh signup should be able to touch.
    if (existing.isSuperAdmin || !existing.account || existing.account.status !== "REJECTED") {
      throw new ConflictError("An account with this email already exists");
    }

    // A REJECTED application re-submitting is a re-appeal, not a duplicate
    // signup — reuse the same User/Account rows, refresh their details, and
    // send it back into the PENDING queue instead of blocking them forever.
    const passwordHash = await hashPassword(input.password);
    const account = await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      await tx.user.update({
        where: { id: existing.id },
        data: { name: input.name, passwordHash },
      });
      return tx.account.update({
        where: { id: existing.account!.id },
        data: {
          businessName: input.businessName,
          niche: input.niche,
          phone: input.phone,
          status: "PENDING",
          rejectionReason: null,
          approvedById: null,
          approvedAt: null,
        },
      });
    });

    return {
      status: "pending" as const,
      message: "Thanks! Your account is under review — we'll email you once it's approved.",
      accountId: account.id,
    };
  }

  // ── APPROVAL FLOW (switched off for now) ───────────────────────────────
  // To bring manual approval back: delete the "open signup" block below and
  // uncomment this one. Accounts then start PENDING until a super_admin
  // approves them (admin.service.approveAccount creates the workspace).
  //
  // const passwordHash = await hashPassword(input.password);
  // const account = await prisma.account.create({
  //   data: {
  //     businessName: input.businessName,
  //     ownerEmail: input.email,
  //     niche: input.niche,
  //     phone: input.phone,
  //     status: "PENDING",
  //     users: {
  //       create: { name: input.name, email: input.email, passwordHash },
  //     },
  //   },
  // });
  // return {
  //   status: "pending" as const,
  //   message: "Thanks! Your account is under review — we'll email you once it's approved.",
  //   accountId: account.id,
  // };

  // ── Open signup: ACTIVE immediately, workspace + OWNER membership created,
  // and the person is logged in straight away. ──
  const passwordHash = await hashPassword(input.password);
  const { user, workspace, membership, account } = await createActiveAccountWithWorkspace({
    businessName: input.businessName,
    ownerEmail: input.email,
    niche: input.niche,
    phone: input.phone,
    user: { name: input.name, email: input.email, passwordHash },
  });
  const tokens = await issueTokenPair(user.id, workspace.id, membership.role);

  return {
    status: "active" as const,
    message: "Your account is ready.",
    accountId: account.id,
    user: sanitizeUser(user),
    ...tokens,
  };
}

export async function login(input: LoginInput) {
  const user = await prisma.user.findUnique({
    where: { email: input.email },
    include: {
      account: true,
      memberships: { where: { status: "ACTIVE" }, orderBy: { joinedAt: "asc" }, take: 1 },
    },
  });
  if (!user) throw new UnauthorizedError("Invalid email or password");
  if (!user.passwordHash) {
    throw new UnauthorizedError("This account uses Google sign-in. Continue with Google instead.");
  }

  const valid = await comparePassword(input.password, user.passwordHash);
  if (!valid) throw new UnauthorizedError("Invalid email or password");

  // Credentials are confirmed correct at this point — from here on it's
  // safe to give a specific, honest reason for why login is blocked,
  // since we're no longer at risk of confirming account existence to
  // someone who doesn't already have the right password.
  if (user.isSuperAdmin) {
    const tokens = await issueTokenPair(user.id, "", "SUPER_ADMIN", true);
    return { user: sanitizeUser(user), ...tokens };
  }

  // Approval is off: activate old PENDING/REJECTED accounts and let them in.
  if (!APPROVAL_REQUIRED && user.account && (user.account.status === "PENDING" || user.account.status === "REJECTED")) {
    const active = await activatePendingAccount(user.id, user.account, user.memberships[0]);
    const tokens = await issueTokenPair(user.id, active.workspaceId, active.role);
    return { user: sanitizeUser(user), ...tokens };
  }

  if (!user.account || user.account.status === "PENDING") {
    throw new ForbiddenError("Your account is still awaiting approval. We'll email you once it's reviewed.");
  }
  if (user.account.status === "REJECTED") {
    // Same fix as the register() and loginWithGoogle() paths — a rejected
    // application shouldn't be a permanent dead end. There's no new form
    // data to update here, so just send the existing details back into the
    // PENDING review queue.
    await prisma.account.update({
      where: { id: user.account.id },
      data: { status: "PENDING", rejectionReason: null, approvedById: null, approvedAt: null },
    });
    return { pending: true as const };
  }
  if (user.account.status === "SUSPENDED") {
    throw new ForbiddenError("Your account has been suspended. Contact support for help.");
  }

  const membership = user.memberships[0];
  if (!membership) throw new UnauthorizedError("This account has no active workspace");

  await prisma.membership.update({ where: { id: membership.id }, data: { lastActiveAt: new Date() } });

  const tokens = await issueTokenPair(user.id, membership.workspaceId, membership.role);
  return { user: sanitizeUser(user), ...tokens };
}

export async function refresh(refreshTokenRaw: string) {
  let payload: { userId: string };
  try {
    payload = verifyRefreshToken(refreshTokenRaw);
  } catch {
    throw new UnauthorizedError("Invalid or expired refresh token");
  }

  const tokenHash = hashToken(refreshTokenRaw);
  const stored = await prisma.refreshToken.findUnique({ where: { tokenHash } });
  if (!stored || stored.revokedAt || stored.expiresAt < new Date()) {
    throw new UnauthorizedError("Refresh token is no longer valid");
  }

  const user = await prisma.user.findUnique({ where: { id: payload.userId }, include: { account: true } });
  if (!user) throw new UnauthorizedError("Account no longer exists");

  // Rotate: revoke the used token, issue a new pair.
  await prisma.refreshToken.update({ where: { id: stored.id }, data: { revokedAt: new Date() } });

  if (user.isSuperAdmin) {
    return issueTokenPair(user.id, "", "SUPER_ADMIN", true);
  }

  if (!user.account || user.account.status !== "ACTIVE") {
    throw new ForbiddenError("Your account no longer has access.");
  }

  const membership = await prisma.membership.findFirst({
    where: { userId: payload.userId, status: "ACTIVE" },
    orderBy: { joinedAt: "asc" },
  });
  if (!membership) throw new UnauthorizedError("No active workspace for this user");

  return issueTokenPair(payload.userId, membership.workspaceId, membership.role);
}

export async function loginWithGoogle(profile: GoogleProfile) {
  // 1) Already linked to this Google account — sign them in directly.
  let user = await prisma.user.findUnique({
    where: { googleId: profile.googleId },
    include: { account: true, memberships: { where: { status: "ACTIVE" }, orderBy: { joinedAt: "asc" }, take: 1 } },
  });

  // 2) An email/password account with the same email exists — link Google to it
  //    instead of creating a duplicate account for the same person.
  if (!user) {
    const existingByEmail = await prisma.user.findUnique({
      where: { email: profile.email },
      include: { account: true, memberships: { where: { status: "ACTIVE" }, orderBy: { joinedAt: "asc" }, take: 1 } },
    });
    if (existingByEmail) {
      user = await prisma.user.update({
        where: { id: existingByEmail.id },
        data: { googleId: profile.googleId, avatarUrl: existingByEmail.avatarUrl ?? profile.avatarUrl },
        include: { account: true, memberships: { where: { status: "ACTIVE" }, orderBy: { joinedAt: "asc" }, take: 1 } },
      });
    }
  }

  // 3) Brand new person. Manual approval is switched off, so they get an
  //    ACTIVE account + workspace right away (same as email signup).
  //    To bring approval back, delete the block below and uncomment the
  //    PENDING version underneath it.
  if (!user) {
    const created = await createActiveAccountWithWorkspace({
      businessName: `${profile.name}'s Business`,
      ownerEmail: profile.email,
      user: { name: profile.name, email: profile.email, googleId: profile.googleId, avatarUrl: profile.avatarUrl },
    });
    const tokens = await issueTokenPair(created.user.id, created.workspace.id, created.membership.role);
    return { pending: false as const, user: sanitizeUser(created.user), ...tokens };
  }

  // if (!user) {
  //   await prisma.account.create({
  //     data: {
  //       businessName: `${profile.name}'s Business`,
  //       ownerEmail: profile.email,
  //       status: "PENDING",
  //       users: {
  //         create: { name: profile.name, email: profile.email, googleId: profile.googleId, avatarUrl: profile.avatarUrl },
  //       },
  //     },
  //   });
  //   return { pending: true as const };
  // }

  if (user.isSuperAdmin) {
    const tokens = await issueTokenPair(user.id, "", "SUPER_ADMIN", true);
    return { pending: false as const, user: sanitizeUser(user), ...tokens };
  }

  // Approval is off: activate old PENDING/REJECTED accounts and let them in.
  if (!APPROVAL_REQUIRED && user.account && (user.account.status === "PENDING" || user.account.status === "REJECTED")) {
    const active = await activatePendingAccount(user.id, user.account, user.memberships[0]);
    const tokens = await issueTokenPair(user.id, active.workspaceId, active.role);
    return { pending: false as const, user: sanitizeUser(user), ...tokens };
  }

  if (!user.account || user.account.status === "PENDING") {
    return { pending: true as const };
  }
  if (user.account.status === "REJECTED") {
    // Same fix as the email/password path: a rejected application shouldn't
    // be a permanent dead end. There's no new form data to update here, so
    // just send the existing details back into the PENDING review queue.
    await prisma.account.update({
      where: { id: user.account.id },
      data: { status: "PENDING", rejectionReason: null, approvedById: null, approvedAt: null },
    });
    return { pending: true as const };
  }
  if (user.account.status === "SUSPENDED") {
    throw new ForbiddenError("Your account has been suspended. Contact support for help.");
  }

  const membership = user.memberships[0];
  if (!membership) throw new UnauthorizedError("This account has no active workspace");

  await prisma.membership.update({ where: { id: membership.id }, data: { lastActiveAt: new Date() } });

  const tokens = await issueTokenPair(user.id, membership.workspaceId, membership.role);
  return { pending: false as const, user: sanitizeUser(user), ...tokens };
}

export async function logout(refreshTokenRaw: string) {
  const tokenHash = hashToken(refreshTokenRaw);
  await prisma.refreshToken.updateMany({ where: { tokenHash }, data: { revokedAt: new Date() } });
}

export async function me(userId: string, workspaceId: string) {
  const user = await prisma.user.findUniqueOrThrow({ where: { id: userId } });

  if (user.isSuperAdmin) {
    return { user: sanitizeUser(user), workspace: null, role: "SUPER_ADMIN" as const, isSuperAdmin: true };
  }

  const membership = await prisma.membership.findUniqueOrThrow({
    where: { userId_workspaceId: { userId, workspaceId } },
    include: { workspace: true },
  });
  return { user: sanitizeUser(user), workspace: membership.workspace, role: membership.role, isSuperAdmin: false };
}

export async function updateProfile(userId: string, input: { name?: string; avatarUrl?: string | null }) {
  const user = await prisma.user.update({
    where: { id: userId },
    data: {
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.avatarUrl !== undefined ? { avatarUrl: input.avatarUrl } : {}),
    },
  });
  return sanitizeUser(user);
}

export async function changePassword(userId: string, input: ChangePasswordInput) {
  const user = await prisma.user.findUniqueOrThrow({
    where: { id: userId },
    include: { memberships: { where: { status: "ACTIVE" }, orderBy: { joinedAt: "asc" }, take: 1 } },
  });

  if (!user.passwordHash) {
    throw new UnauthorizedError("This account uses Google sign-in and has no password to change.");
  }

  const valid = await comparePassword(input.currentPassword, user.passwordHash);
  if (!valid) throw new UnauthorizedError("Current password is incorrect");

  const newPasswordHash = await hashPassword(input.newPassword);

  await prisma.$transaction([
    prisma.user.update({ where: { id: userId }, data: { passwordHash: newPasswordHash } }),
    // Same as a password reset — every other session this user had open gets
    // signed out, since it was authenticated with the old password. We issue
    // this session a fresh token pair right below so changing your own
    // password doesn't also log *you* out.
    prisma.refreshToken.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: new Date() } }),
  ]);

  if (user.isSuperAdmin) {
    return { success: true as const, ...(await issueTokenPair(userId, "", "SUPER_ADMIN", true)) };
  }

  const membership = user.memberships[0];
  if (!membership) return { success: true as const }; // no workspace to re-scope a token to (shouldn't normally happen)

  return { success: true as const, ...(await issueTokenPair(userId, membership.workspaceId, membership.role)) };
}

export async function requestPasswordReset(input: ForgotPasswordInput) {
  const user = await prisma.user.findUnique({ where: { email: input.email } });

  // Always behave the same way whether or not the account exists, so this
  // endpoint can't be used to enumerate registered emails.
  if (!user) {
    logger.info({ email: input.email }, "[auth] password reset requested for unknown email");
    return { sent: true };
  }

  const rawToken = randomBytes(32).toString("hex");

  await prisma.passwordResetToken.create({
    data: {
      userId: user.id,
      tokenHash: hashToken(rawToken),
      expiresAt: new Date(Date.now() + RESET_TOKEN_TTL_MS),
    },
  });

  const resetUrl = `${env.WEB_APP_URL}/reset-password?token=${rawToken}`;
  const { subject, html, text } = resetPasswordEmailTemplate({ name: user.name, resetUrl });
  await sendMail({ to: user.email, subject, html, text });

  return { sent: true };
}

export async function resetPassword(input: ResetPasswordInput) {
  const tokenHash = hashToken(input.token);
  const stored = await prisma.passwordResetToken.findUnique({ where: { tokenHash } });

  if (!stored || stored.usedAt || stored.expiresAt < new Date()) {
    throw new UnauthorizedError("This reset link is invalid or has expired");
  }

  const passwordHash = await hashPassword(input.password);

  await prisma.$transaction([
    prisma.user.update({ where: { id: stored.userId }, data: { passwordHash } }),
    prisma.passwordResetToken.update({ where: { id: stored.id }, data: { usedAt: new Date() } }),
    // Reset ends every existing session — anyone who had the old password (or
    // a stolen refresh token) shouldn't stay signed in past this point.
    prisma.refreshToken.updateMany({ where: { userId: stored.userId, revokedAt: null }, data: { revokedAt: new Date() } }),
  ]);

  return { success: true };
}

function sanitizeUser<T extends { passwordHash?: string | null }>(user: T) {
  const { passwordHash, ...rest } = user;
  return rest;
}
