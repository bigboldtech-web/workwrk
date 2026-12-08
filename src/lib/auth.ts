import { NextAuthOptions } from "next-auth";
import type { JWT } from "next-auth/jwt";
import CredentialsProvider from "next-auth/providers/credentials";
import GoogleProvider from "next-auth/providers/google";
import bcrypt from "bcryptjs";
import { verifySync } from "otplib";
import { prisma } from "./prisma";
import type { AccessLevel } from "@/generated/prisma";
import { throttleKey, loginLockRemaining, recordLoginFailure, clearLoginFailures } from "./login-throttle";
import { logActivity } from "./activity";
import { verifyTokenVersionProof } from "./session-proof";
import { clientIpFromRecord } from "./client-ip";
import { mfaRequiredFor } from "@/lib/auth/security-policy";
import { accountHolds } from "@/lib/auth/account-holds";
import { signOutBump } from "@/lib/oauth/grants";
import { signInPolicyOf } from "@/lib/settings/org-policy";
import { NEXTAUTH_MAX_AGE_S, sessionIdleUntil, sessionVerdict } from "@/lib/auth/session-policy";
import { isSessionEnded, isSessionId, legacySessionId, newSessionId, recordEndedSession } from "@/lib/auth/ended-sessions";
import { enrolRequiredError, issueEnrolTicket } from "@/lib/auth/mfa-enrol-ticket";
import { accountIsLive } from "./access/workspace-anchor";
import { moveToUsableSeat, withUsableSeatElsewhere } from "./access/workspace-status";
import { seatIsLive, workspaceIsOpen } from "./access/workspace-seat";
import { adminScopesOf, isAgentOf, orgRoleOf } from "./access/org-role";
import { isDeadlock, isLockTimeout } from "./access/org-roles-busy";

// User-agent off NextAuth's internal request (headers is a plain object here).
function userAgentOf(req: unknown): string | null {
  const h = (req as { headers?: Record<string, string | string[] | undefined> } | undefined)?.headers;
  const raw = h?.["user-agent"];
  const val = Array.isArray(raw) ? raw[0] : raw;
  return val ?? null;
}

// TOTP verification at login — mirrors the enrolment route (otplib, ±1 step of
// clock-drift leeway) so a code that enrolled will validate here.
// Returns the RFC 6238 time step the code matched, or null when it did not
// match, so the caller can refuse a code that was already spent (below).
const MFA_TOLERANCE: [number, number] = [1, 1];
const TOTP_PERIOD_S = 30;
function verifyTotpCode(code: string, secret: string): number | null {
  try {
    const r = verifySync({ token: code, secret, epochTolerance: MFA_TOLERANCE });
    if (!r?.valid) return null;
    // otplib's TOTP result carries timeStep; the epoch it matched at is the
    // same number by another route, kept as a fallback.
    if ("timeStep" in r && typeof r.timeStep === "number") return r.timeStep;
    if ("epoch" in r && typeof r.epoch === "number") return Math.floor(r.epoch / TOTP_PERIOD_S);
    return null;
  } catch {
    return null;
  }
}

// Authenticator codes are one-time too. A code stays valid for its whole
// 30 second step (plus the drift leeway), so without this anyone who saw or
// phished the password and the code just typed could sign in again with the
// same six digits and get a session of their own. The last step accepted
// for each person is remembered and a code at or before it is refused, the
// way a spent backup code is. The check and the record are one synchronous
// step, with no await between them, so two submits of one code racing each
// other cannot both pass.
//
// In-memory and per-process, like login-throttle: right while production
// runs one pm2 instance, and an entry only has to outlive the code's own
// window. Swap for a User column (or Redis) when scaling horizontally.
const lastTotpStep = new Map<string, number>();
const TOTP_STEP_ENTRIES_MAX = 20_000;

/**
 * Claim a matched time step for a person: true the first time, false for
 * that step or any earlier one again (a replay). Exported for the tests.
 */
export function claimTotpStep(userId: string, step: number, nowStep = Math.floor(Date.now() / 1000 / TOTP_PERIOD_S)): boolean {
  const last = lastTotpStep.get(userId);
  if (typeof last === "number" && step <= last) return false;
  if (lastTotpStep.size >= TOTP_STEP_ENTRIES_MAX) {
    // An entry older than the drift window can no longer stop anything:
    // every code at or before it has expired on its own.
    for (const [id, s] of lastTotpStep) if (s < nowStep - 2) lastTotpStep.delete(id);
  }
  lastTotpStep.set(userId, step);
  return true;
}

/**
 * Same-address accounts in the order log in tries the password against them:
 * those that can sign in, then those not removed, then removed ones, each in
 * the order given (callers read oldest first). A removed or deactivated
 * account keeps its address and an invitation later makes a NEW account with
 * it, and a second live account with someone's address can be made by
 * another workspace's Admin or identity provider; picking ONE row by a rule
 * checked the password against the wrong one ("Invalid credentials", then a
 * lockout). The password decides among them. Pure; tested.
 */
export function accountsToTry<T extends { deletedAt?: Date | null; status?: string | null }>(rows: readonly T[]): T[] {
  const usable = rows.filter((r) => !r.deletedAt && r.status !== "INACTIVE");
  const live = rows.filter((r) => !r.deletedAt && r.status === "INACTIVE");
  const removed = rows.filter((r) => !!r.deletedAt);
  return [...usable, ...live, ...removed];
}

/** The first of accountsToTry: the one a reset or a reminder goes to. Pure; tested. */
export function bestAccountOf<T extends { deletedAt?: Date | null; status?: string | null }>(rows: readonly T[]): T | null {
  return accountsToTry(rows)[0] ?? null;
}

/** A real bcrypt hash: an account an identity provider made holds something else, which no password matches. */
function isBcryptHash(hash: string | null | undefined): hash is string {
  return typeof hash === "string" && /^\$2[aby]\$\d{2}\$.{53}$/.test(hash);
}

/** A stored hash that is not a bcrypt hash (an account provisioned with no password) never matches, and never throws. */
async function passwordMatches(password: string, hash: string | null | undefined): Promise<boolean> {
  if (!isBcryptHash(hash)) return false;
  try {
    return await bcrypt.compare(password, hash);
  } catch {
    return false;
  }
}

// Backup codes are one-time: a match is CONSUMED (removed from the stored set)
// so the same code can never be replayed.
//
// The removal is one conditional statement, and only the request whose
// statement removed the hash signs in. Two sign-ins racing with the same code
// both match the set they read, but only one finds the hash still there; and
// a whole-array write would put back a code another sign-in had just used.
async function verifyAndConsumeBackupCode(
  userId: string,
  code: string,
  hashed: string[],
): Promise<boolean> {
  for (let i = 0; i < hashed.length; i++) {
    if (await bcrypt.compare(code, hashed[i])) {
      const removed = await prisma.$executeRaw`UPDATE "User" SET "mfaBackupCodes" = array_remove("mfaBackupCodes", ${hashed[i]}) WHERE "id" = ${userId} AND ${hashed[i]} = ANY("mfaBackupCodes")`;
      return removed === 1;
    }
  }
  return false;
}

// The client's address from the proxy headers, in the order a client cannot
// forge (src/lib/client-ip.ts): the sign-in throttle and the security log key
// on it, so a made-up x-forwarded-for hop must never pick a fresh bucket.
function clientIp(req: unknown): string | null {
  return clientIpFromRecord((req as { headers?: Record<string, string | string[] | undefined> } | undefined)?.headers);
}

// Google OAuth is only registered when the env vars are present. This
// keeps local dev painless — the app still boots with only credentials
// if you haven't set GOOGLE_CLIENT_ID yet.
/** The identity fields we mirror onto the JWT and back onto the session. */
type AuthIdentity = {
  id: string;
  accessLevel: AccessLevel;
  organizationId: string;
  organizationName: string;
  firstName: string;
  lastName: string;
  avatar: string | null;
};

/**
 * The one-shot marker left on a token when it is moved out of a suspended or
 * closed company into another workspace the person belongs to. The move is
 * right (they keep working) but silent on its own: the next page is simply
 * another company's. The session turns the marker into one sentence that the
 * dashboard frame and /onboard show until the person dismisses it; the
 * dismissal is an update carrying `workspaceMoveAck: <at>`, which clears only
 * the marker it names, so a second move that lands in between is never
 * swallowed. The marker is not part of the tokenVersion proof and the ack
 * never touches `revoked`: it can clear a notice and nothing else.
 */
type WorkspaceMove = NonNullable<import("next-auth/jwt").JWT["workspaceMove"]>;

function workspaceMoveStamp(
  fromName: string | null | undefined,
  fromStatus: string | null | undefined,
  toName: string | null | undefined,
): WorkspaceMove | undefined {
  // A company that no longer exists (status unknown) reads as closed; a
  // healthy status is no move worth explaining.
  if (fromStatus && fromStatus !== "SUSPENDED" && fromStatus !== "CANCELLED") return undefined;
  return {
    from: fromName?.trim() || "Your previous workspace",
    status: fromStatus === "SUSPENDED" ? "SUSPENDED" : "CANCELLED",
    to: toName?.trim() || "another workspace",
    at: Date.now(),
  };
}

/**
 * The marker for a token sent home because the workspace it acted in ended
 * this person's seat (removed or deactivated there, or no seat left;
 * docs/plans/workspace-status.md D3, D5; the final review, product M1). The
 * move is right, but silent on its own: the next page is simply another
 * company's. Before, they were signed out with a dialog; since D3 and D5
 * they stay signed in, so the same notice the closed-workspace move gives
 * says what happened.
 */
function seatEndedStamp(fromName: string | null | undefined, toName: string | null | undefined): WorkspaceMove {
  return { from: fromName?.trim() || "Your previous workspace", status: "ENDED", to: toName?.trim() || "another workspace", at: Date.now() };
}

function workspaceMoveMessage(m: WorkspaceMove): string {
  if (m.status === "ENDED") {
    const from = m.from === "Your previous workspace" ? "your previous workspace" : m.from;
    return `You no longer have access to ${from}, so you are now in ${m.to}.`;
  }
  const state = m.status === "SUSPENDED" ? "is suspended" : "is closed";
  const owner = m.from === "Your previous workspace" ? "its Owner" : `${m.from}'s Owner`;
  return `${m.from} ${state}, so you are now in ${m.to}. Contact ${owner} or WorkwrK support.`;
}

/** Who just signed in, as authorize() returns them (and googleSignedIn builds them). */
type SignedIn = AuthIdentity & {
  tokenVersion?: number;
  sessionIdleMinutes?: number;
  sessionMaxDays?: number;
  workspaceMove?: WorkspaceMove;
};

/** A new session on the token, for a sign-in of any kind. */
function startSession(token: JWT, u: SignedIn): void {
  token.id = u.id;
  token.accessLevel = u.accessLevel;
  token.organizationId = u.organizationId;
  token.organizationName = u.organizationName;
  token.firstName = u.firstName;
  token.lastName = u.lastName;
  token.avatar = u.avatar;
  token.tokenVersion = u.tokenVersion ?? 0;
  // The session clock (src/lib/auth/session-policy.ts): signed in now, and
  // the sign-in itself read the account, so it is the first good check too.
  const signedInAt = Date.now();
  token.authAt = signedInAt;
  token.seenAt = signedInAt;
  token.lastGoodCheckAt = signedInAt;
  delete token.uncheckedSince;
  token.policyEnded = false;
  // A new session id for every sign-in (src/lib/auth/ended-sessions.ts):
  // a plain log out ends this session, and copies of its cookie, alone.
  token.sid = newSessionId();
  if (typeof u.sessionIdleMinutes === "number") token.idleMin = u.sessionIdleMinutes;
  if (typeof u.sessionMaxDays === "number") token.maxDays = u.sessionMaxDays;
  if (u.workspaceMove) token.workspaceMove = u.workspaceMove;
}

/**
 * The one account a Google sign-in is for, read the same way by the sign-in
 * check and the session, so the second-factor rule and the session always
 * land on the same row: every account with the address, whatever its case,
 * in the order of accountsToTry (those that can sign in, oldest first), the
 * order a password reset reaches them in too. Google proves the address,
 * not which of several accounts.
 *
 * The first that can work where it is anchored (live there, in a workspace
 * that is neither suspended nor closed). Else the first that holds a usable
 * seat elsewhere (docs/plans/workspace-status.md D7): its own seat ended, or
 * its workspace closed, while it still works in another workspace, which
 * signIn() then moves it to (moveToUsableSeat), as the password sign-in
 * does. Else none: a deactivated or removed account with nowhere usable is
 * no account here, and neither is a live one whose only workspace is
 * suspended or closed (signIn() refused both before this, too).
 */
async function googleAccountFor(email: unknown) {
  if (typeof email !== "string" || !email.trim()) return null;
  const rows = accountsToTry(await prisma.user.findMany({
    where: { email: { equals: email.trim(), mode: "insensitive" } },
    include: { organization: true },
    orderBy: [{ deletedAt: { sort: "asc", nulls: "first" } }, { createdAt: "asc" }],
    take: 20,
  }));
  const here = rows.find((r) => accountIsLive(r) && workspaceIsOpen(r.organization?.status));
  if (here || rows.length === 0) return here ?? null;
  const movable = await withUsableSeatElsewhere(rows);
  return rows.find((r) => movable.has(r.id)) ?? null;
}

/**
 * The WorkwrK account a Google sign-in is for: the account with the
 * profile's email, the same lookup signIn() admitted it by, once it can
 * work where it is anchored (signIn() moved it there if it had to). Null
 * when there is none any more.
 */
async function googleSignedIn(email: unknown): Promise<SignedIn | null> {
  const u = await googleAccountFor(email);
  if (!u || !accountIsLive(u)) return null;
  const policy = signInPolicyOf(u.organization.settings);
  return {
    id: u.id,
    accessLevel: u.accessLevel,
    organizationId: u.organizationId,
    organizationName: u.organization.name,
    firstName: u.firstName,
    lastName: u.lastName,
    avatar: u.avatar,
    tokenVersion: u.tokenVersion,
    sessionIdleMinutes: policy.sessionIdleMinutes,
    sessionMaxDays: policy.sessionMaxDays,
  };
}

const googleEnabled =
  !!process.env.GOOGLE_CLIENT_ID && !!process.env.GOOGLE_CLIENT_SECRET;

// A real bcrypt hash used ONLY to burn the same ~bcrypt time on the
// no-such-user branch as a wrong-password attempt spends, so login response
// timing never reveals whether an email is registered (user enumeration).
// Computed once at module load.
const DUMMY_PASSWORD_HASH = bcrypt.hashSync("timing-equalizer-not-a-real-password", 12);

const providers = [
  CredentialsProvider({
    name: "credentials",
    credentials: {
      email: { label: "Email", type: "email" },
      password: { label: "Password", type: "password" },
      // Second factor (TOTP or a backup code). Sent only on the follow-up
      // submit after the client is told MFA_REQUIRED.
      mfaCode: { label: "Authentication code", type: "text" },
    },
    async authorize(credentials, req) {
      if (!credentials?.email || !credentials?.password) {
        throw new Error("Missing credentials");
      }

      // Brute-force guard: block further attempts once a source has failed too
      // many times against this account (see login-throttle).
      const key = throttleKey(clientIp(req), credentials.email);
      const locked = loginLockRemaining(key);
      if (locked > 0) {
        const mins = Math.max(1, Math.ceil(locked / 60));
        throw new Error(`Too many failed attempts. Try again in ${mins} minute${mins === 1 ? "" : "s"}.`);
      }

      // Every account with this address, whatever its case (the address as
      // typed and as stored can differ: a phone keyboard capitalises, an
      // invite lowercases), live ones first, oldest first, and the PASSWORD
      // decides among them (accountsToTry). Picking one row by a rule,
      // exact spelling first, let an account another workspace made with a
      // different spelling of someone's address hide their own (launch
      // audit fixes review, 2026-10-31).
      const candidates = accountsToTry(await prisma.user.findMany({
        where: { email: { equals: credentials.email.trim(), mode: "insensitive" } },
        include: { organization: true },
        orderBy: [{ deletedAt: { sort: "asc", nulls: "first" } }, { createdAt: "asc" }],
        take: 20,
      }));

      let user: (typeof candidates)[number] | null = null;
      let compared = false;
      for (const row of candidates) {
        if (isBcryptHash(row.passwordHash)) compared = true;
        if (await passwordMatches(credentials.password, row.passwordHash)) { user = row; break; }
      }
      // The workspace's own lockout rule (Workspace settings > Security; the
      // built-in 8 and 15 stay the floor): the matched account's, else the
      // first one tried.
      const lockout = signInPolicyOf((user ?? candidates[0])?.organization?.settings);
      if (!user) {
        // Spend the same bcrypt time as the wrong-password branch so an
        // attacker can't tell a registered email from an unknown one by
        // timing, an address whose only account has no real password (one
        // an identity provider made) included.
        if (!compared) await bcrypt.compare(credentials.password, DUMMY_PASSWORD_HASH);
        recordLoginFailure(key, candidates.length ? lockout : undefined);
        throw new Error("Invalid credentials");
      }

      // Second factor. Enforced only when ENFORCE_MFA_AT_LOGIN=true AND this
      // user enrolled — so the flag OFF is exactly today's behaviour, and even
      // ON it only affects people who opted into MFA. The password was already
      // correct here, so requesting the code is NOT a failed attempt; only a
      // wrong code counts toward the lockout.
      // The org's own rule (Workspace settings > Security, read through
      // src/lib/auth/security-policy.ts) can only ADD to the env floor: an
      // org that requires two step verification for this role asks an
      // enrolled person for their code even where ENFORCE_MFA_AT_LOGIN is
      // off, and sends an unenrolled one to enrol in the login card below.
      const orgRequiresMfa = mfaRequiredFor(user.organization?.settings, orgRoleOf({ accessLevel: user.accessLevel }));
      let codeVerified = false;
      if ((process.env.ENFORCE_MFA_AT_LOGIN === "true" || orgRequiresMfa) && user.mfaEnabled && user.mfaSecret) {
        // Guard against a client that serialised a missing code as the literal
        // "undefined"/"null" string (e.g. signIn passed mfaCode: undefined) —
        // treat those as "no code yet", not as a wrong code.
        const rawCode = (credentials.mfaCode || "").trim();
        const code = rawCode === "undefined" || rawCode === "null" ? "" : rawCode;
        if (!code) {
          // Signal the client to collect a code and resubmit email+password+code.
          throw new Error("MFA_REQUIRED");
        }
        // A code that matched but whose step was already accepted is a
        // replay: refused like a wrong code, and counted like one.
        const step = verifyTotpCode(code, user.mfaSecret);
        const totpOk = step !== null && claimTotpStep(user.id, step);
        const backupOk = totpOk
          ? false
          : await verifyAndConsumeBackupCode(user.id, code, user.mfaBackupCodes);
        if (!totpOk && !backupOk) {
          recordLoginFailure(key, lockout);
          throw new Error("Invalid authentication code");
        }
        codeVerified = true;
      }

      // Correct password (and second factor, if required) — clear the counter.
      clearLoginFailures(key);

      // Where they can work (docs/plans/workspace-status.md D7). Someone whose
      // seat where they are anchored is ended (removed or deactivated there),
      // or whose anchored workspace is unusable (a self-scheduled deletion or
      // a support suspension), but who holds a usable seat in ANOTHER
      // workspace moves there and signs in, instead of being locked out:
      // deleting your current workspace drops you into another rather than
      // trapping you (the only person who could undo the deletion would
      // otherwise be the one who can't sign in), and a workspace ending your
      // seat never ends the one you still work in. The seat picked is a
      // usable one (live there, in an open workspace), primary first, then
      // oldest, read and moved into under the person's row lock
      // (workspace-status.ts moveToUsableSeat), and the account is read again
      // after the move, so the checks below judge it as it is now.
      let org = user.organization;
      let workspaceMove: WorkspaceMove | undefined;
      if (!accountIsLive(user) || !workspaceIsOpen(org.status)) {
        const anchor = await moveToUsableSeat(user.id).catch(() => {
          throw new Error("Sign in is unavailable right now. Please try again later.");
        });
        if (anchor) {
          const now = await prisma.user.findUnique({ where: { id: user.id }, include: { organization: true } });
          if (now) {
            // Say why they land in another company (see WorkspaceMove); a
            // seat ended in a healthy workspace says nothing, as endSeat's
            // move says nothing (D3).
            if (anchor.movedFrom) workspaceMove = workspaceMoveStamp(org.name, org.status, now.organization.name);
            Object.assign(user, { organizationId: now.organizationId, accessLevel: now.accessLevel, adminScopes: now.adminScopes, status: now.status, deletedAt: now.deletedAt, tokenVersion: now.tokenVersion });
            org = now.organization;
          }
        }
        // The second factor is the rule of the workspace they land in, for
        // the level they hold there (the step 2 review L3): the check above
        // read the workspace they left. Enrolled and asked for no code yet,
        // they are asked now; the resubmit finds the account already moved,
        // so that check reads this workspace's rule.
        if (!codeVerified && user.mfaEnabled && user.mfaSecret && mfaRequiredFor(org.settings, orgRoleOf({ accessLevel: user.accessLevel }))) {
          throw new Error("MFA_REQUIRED");
        }
      }

      // Offboarding must actually revoke access. Someone removed from the
      // company (deletedAt) or deactivated (INACTIVE) with nowhere else to
      // work cannot sign in. Checked AFTER the password compare so this
      // never doubles as an account-status oracle for an attacker guessing
      // emails, and after the move above, on the account as it is now.
      // ON_LEAVE / PROBATION / PIP / NOTICE_PERIOD are still employed and
      // keep their access.
      if (user.deletedAt || user.status === "INACTIVE") {
        throw new Error("This account is no longer active. Contact your workspace admin.");
      }

      // No healthy workspace to fall back to — block with a clear, honest reason.
      if (org.status === "SUSPENDED") {
        throw new Error("This workspace is suspended. Please contact WorkwrK support.");
      }
      if (org.status === "CANCELLED") {
        // An Owner's own deletion (Settings > Danger zone) and a cancellation
        // from the Staff console both schedule the purge 30 days out,
        // recorded as settings.scheduledHardDeleteAt, and the sign-in says
        // when. A workspace closed with no date (from before Batch 14) says
        // only that it is closed.
        const st = (org.settings && typeof org.settings === "object" && !Array.isArray(org.settings) ? org.settings : {}) as Record<string, unknown>;
        const purgeAt = typeof st.scheduledHardDeleteAt === "string" ? new Date(st.scheduledHardDeleteAt) : null;
        if (purgeAt && !Number.isNaN(purgeAt.getTime())) {
          throw new Error(
            `This workspace is scheduled for deletion on ${purgeAt.toISOString().slice(0, 10)}. Until then it can be restored: contact WorkwrK support.`,
          );
        }
        throw new Error("This workspace is closed. Please contact WorkwrK support.");
      }

      // Step 2b (spec-account-auth `/login`): the org requires two step
      // verification for this person's role and they have not set it up.
      // No session is issued; the login card enrols them with a short-lived
      // ticket bound to this user and their tokenVersion, then logs in
      // through this same authorize with a live code. Checked after every
      // account and workspace check so it never becomes a status oracle.
      if (!user.mfaEnabled && mfaRequiredFor(org.settings, orgRoleOf({ accessLevel: user.accessLevel }))) {
        const ticket = issueEnrolTicket(user.id, user.tokenVersion ?? 0);
        if (ticket) throw new Error(enrolRequiredError(ticket));
        // No key to sign a ticket with: refuse rather than issue a session
        // with no second factor against the org's rule (fail closed).
        throw new Error("Sign in is unavailable right now. Please try again later.");
      }

      // Security activity: record the successful sign-in now that every check
      // (password, second factor, account + workspace status) has passed.
      void logActivity({
        type: "login",
        actorId: user.id,
        organizationId: org.id,
        description: "Signed in",
        ipAddress: clientIp(req),
        userAgent: userAgentOf(req),
        severity: "info",
      });

      return {
        id: user.id,
        email: user.email,
        name: `${user.firstName} ${user.lastName}`,
        firstName: user.firstName,
        lastName: user.lastName,
        accessLevel: user.accessLevel,
        organizationId: org.id,
        organizationName: org.name,
        avatar: user.avatar,
        tokenVersion: user.tokenVersion,
        workspaceMove,
        // The workspace's session rules (Workspace settings > Security),
        // carried into the token at sign-in; the revalidation refreshes them.
        sessionIdleMinutes: signInPolicyOf(org.settings).sessionIdleMinutes,
        sessionMaxDays: signInPolicyOf(org.settings).sessionMaxDays,
      };
    },
  }),
];

if (googleEnabled) {
  providers.push(
    GoogleProvider({
      clientId: process.env.GOOGLE_CLIENT_ID!,
      clientSecret: process.env.GOOGLE_CLIENT_SECRET!,
      // Standard scope — we only need identity + email.
      authorization: { params: { prompt: "select_account" } },
    }) as unknown as (typeof providers)[number],
  );
}

// Cross-subdomain session: when COOKIE_DOMAIN is set (e.g. ".workwrk.com" in
// production) the auth cookies are scoped to the parent domain, so a login on
// app.workwrk.com is also valid on admin.workwrk.com. Left undefined in dev /
// preview so localhost keeps working with default host-only cookies.
// NOTE: flipping this on rotates the cookie name+scope once, logging everyone
// out a single time — deploy it during a low-traffic window.
const COOKIE_DOMAIN = process.env.COOKIE_DOMAIN?.trim();
const COOKIE_SECURE = process.env.NODE_ENV === "production";
const crossSubdomainCookies: NextAuthOptions["cookies"] = COOKIE_DOMAIN
  ? {
      sessionToken: {
        name: `${COOKIE_SECURE ? "__Secure-" : ""}next-auth.session-token`,
        options: {
          httpOnly: true,
          sameSite: "lax",
          path: "/",
          secure: COOKIE_SECURE,
          domain: COOKIE_DOMAIN,
        },
      },
      callbackUrl: {
        name: `${COOKIE_SECURE ? "__Secure-" : ""}next-auth.callback-url`,
        options: {
          sameSite: "lax",
          path: "/",
          secure: COOKIE_SECURE,
          domain: COOKIE_DOMAIN,
        },
      },
    }
  : undefined;

// ── A database read that fails during a session check (2026-10-22) ──
//
// next-auth clears the session cookie whenever the jwt callback throws
// (node_modules/next-auth/core/routes/session.js, JWT_SESSION_ERROR), so a
// database blip (a deploy's reload, a full pool) used to log people out for
// real. A read that throws now never revokes, never ends and never throws
// out of the callback. What a check could not read stays as it was, what it
// could read still applies, and definite answers stay fail-closed: the row
// missing, removed or deactivated, a tokenVersion mismatch, a session id a
// log out listed.
//
//   the account  read in full; when that read fails for any reason but a
//                database that cannot be reached, it is read again with only
//                the four columns that must exist (id, deletedAt, status,
//                tokenVersion), so a column the code expects and the
//                database lacks (P2022, schema drift) never switches
//                removals off. Only the rest (the level, the workspace's
//                health, the holds) then stays as it was.
//   the list     a missing table (P2021) is "not listed" (ended-sessions.ts);
//                any other failure is a failed check.
//   the retry    a check with a failed read is tried again in 30 seconds
//                (checkedAt = now - REVALIDATE_MS + CHECK_RETRY_MS), never on
//                every request. A route handler reads the cookie without
//                re-issuing it (only GET /api/auth/session does), so its
//                checkedAt moves only then; a session whose account could
//                not be read at all is therefore also not asked again in this
//                process for those 30 seconds (failingSessions).
//   the bound    lastGoodCheckAt is when the revocation-critical reads (the
//                account, in full or the four columns, and the list) last all
//                answered. A session whose checks have failed for 24 hours on
//                end ends, "unchecked", and the dialog says only "Log in
//                again to keep working". The 24 hours count from the first
//                failed check after the last good one (uncheckedSince), not
//                from the good one itself: a session left idle over a weekend
//                whose first check meets a blip is not ended for that. A token
//                from before carries neither and starts its clock at its
//                first check, so nobody is ended by the rollout.
//   the log      at most one line a minute per process, with how many reads
//                failed since the last line, for as long as they fail.
//
// The accepted worst case: someone removed during an outage keeps their
// access until the next check that succeeds, for at most 24 hours of failing
// checks; while the database is down nothing else works either.

/** How often a session is checked against the database (the five-minute check). */
const REVALIDATE_MS = 5 * 60 * 1000;
/** A check with a failed read is tried again this soon. */
export const CHECK_RETRY_MS = 30 * 1000;
/** A session whose checks have failed this long on end ends ("unchecked"). */
export const UNCHECKED_LIMIT_MS = 24 * 60 * 60 * 1000;
const CHECK_FAILURE_LOG_MS = 60 * 1000;

const checkFailures = { counts: new Map<string, number>(), loggedAt: Number.NEGATIVE_INFINITY };

function prismaCodeOf(err: unknown): string | null {
  const e = err as { code?: unknown; errorCode?: unknown } | null;
  const c = e?.code ?? e?.errorCode;
  return typeof c === "string" ? c : null;
}

/** The database could not be reached at all (P1xxx, or the pool's own timeout P2024): a second read would only wait again. */
function databaseUnreachable(err: unknown): boolean {
  const c = prismaCodeOf(err);
  return !!c && (/^P1\d{3}$/.test(c) || c === "P2024");
}

/**
 * A failure that passes on its own, a blip (the step 2 review L2): the
 * database unreachable or its pool exhausted (databaseUnreachable), a
 * transaction that could not start in time or ran out of it (P2028), a
 * deadlock or write conflict Postgres broke (P2034, 40P01), or a lock wait
 * that timed out (55P03). Nothing it wrote was kept, and the same check a
 * moment later may well succeed, so it never ends a session.
 */
function transientDbFailure(err: unknown): boolean {
  return databaseUnreachable(err) || prismaCodeOf(err) === "P2028" || isDeadlock(err) || isLockTimeout(err);
}

function noteCheckFailed(code: string, err: unknown, now: number = Date.now()): void {
  checkFailures.counts.set(code, (checkFailures.counts.get(code) ?? 0) + 1);
  if (now - checkFailures.loggedAt < CHECK_FAILURE_LOG_MS) return;
  let total = 0;
  const parts: string[] = [];
  for (const [c, n] of checkFailures.counts) {
    total += n;
    parts.push(`${c} ${n}`);
  }
  const kind = prismaCodeOf(err) ?? (err instanceof Error ? err.name : typeof err);
  console.error(`[auth] ${total} session ${total === 1 ? "read" : "reads"} failed since the last line (${parts.join(", ")}), the sessions were kept as they were; the last: ${kind}`);
  checkFailures.counts.clear();
  checkFailures.loggedAt = now;
}

/**
 * Sessions (by id) whose last check in this process failed: when their run
 * of failed checks began, and when the account last could not be read at
 * all (null when it could).
 */
const failingSessions = new Map<string, { since: number; blindAt: number | null }>();
const FAILING_SESSIONS_MAX = 20_000;

function rememberFailing(sid: string, entry: { since: number; blindAt: number | null }): void {
  failingSessions.delete(sid);
  failingSessions.set(sid, entry);
  if (failingSessions.size <= FAILING_SESSIONS_MAX) return;
  // The oldest half goes (a Map keeps the order its entries were set in).
  let drop = failingSessions.size - FAILING_SESSIONS_MAX / 2;
  for (const k of failingSessions.keys()) {
    if (drop-- <= 0) break;
    failingSessions.delete(k);
  }
}

/** Test seam: forget the failure log and the failing sessions. */
export function resetSessionChecks(): void {
  checkFailures.counts.clear();
  checkFailures.loggedAt = Number.NEGATIVE_INFINITY;
  failingSessions.clear();
}

/** Put a token back exactly as it was before a check that failed. */
function restoreToken(token: Record<string, unknown>, before: Record<string, unknown>): void {
  for (const k of Object.keys(token)) if (!(k in before)) delete token[k];
  Object.assign(token, before);
}

/** Checks that have failed for 24 hours on end end the session (see the bound above). */
function endIfUncheckedTooLong(token: JWT, since: number, now: number): void {
  token.uncheckedSince = since;
  if (token.policyEnded === true || now - since <= UNCHECKED_LIMIT_MS) return;
  token.policyEnded = true;
  token.policyEndedReason = "unchecked";
}

const ACCOUNT_SELECT = {
  email: true,
  deletedAt: true,
  status: true,
  accessLevel: true,
  tokenVersion: true,
  organizationId: true,
  mfaEnabled: true,
  passwordChangedAt: true,
  organization: { select: { status: true, name: true } },
} as const;

function readFullAccount(id: string) {
  return prisma.user.findUnique({ where: { id }, select: ACCOUNT_SELECT });
}

type FullAccount = NonNullable<Awaited<ReturnType<typeof readFullAccount>>>;

/** The revocation-critical reads of one session check. */
interface RevocationRead {
  /** The account in full, when that read answered with a row. */
  full: FullAccount | null;
  /** The full read failed (the four columns may still have answered). */
  fullFailed: boolean;
  /** What the account says: removed or deactivated, a tokenVersion moved past, live, or null when no read answered. */
  verdict: "account" | "version" | "live" | null;
  /** Listed by a plain log out; null when the list could not be read (asked only of a live account). */
  listed: boolean | null;
  /** The D7 repair of an ended anchor met a blip: the answer stands, and the check is tried again in 30 seconds. */
  retrySoon?: boolean;
}

/**
 * D7's repair, asked by the session check of an account read in full and
 * ended where it is anchored (the step 2 review L1): first one plain read for
 * a seat it could move to (withUsableSeatElsewhere: no lock, and for almost
 * every ended account the whole cost), and the locked move
 * (moveToUsableSeat) only when there is one. "usable" when the account can
 * work somewhere now; "blip" when a read or the move met a failure that
 * passes (transientDbFailure); "none" otherwise.
 */
async function repairEndedAnchor(userId: string, full: FullAccount): Promise<"usable" | "none" | "blip"> {
  try {
    const movable = await withUsableSeatElsewhere([{ id: userId, organizationId: full.organizationId, email: full.email }]);
    if (!movable.has(userId)) return "none";
    return (await moveToUsableSeat(userId)) ? "usable" : "none";
  } catch (err) {
    noteCheckFailed("session_move_failed", err);
    return transientDbFailure(err) ? "blip" : "none";
  }
}

async function readRevocation(userId: string, tokenVersion: unknown, sid: string | null, repaired = false): Promise<RevocationRead> {
  let full: FullAccount | null = null;
  let fullFailed = false;
  let row: { deletedAt: Date | null; status: string; tokenVersion: number } | null = null;
  let answered = false;
  try {
    full = await readFullAccount(userId);
    row = full;
    answered = true;
  } catch (err) {
    fullFailed = true;
    noteCheckFailed("session_check_failed", err);
    if (!databaseUnreachable(err)) {
      try {
        row = await prisma.user.findUnique({ where: { id: userId }, select: { id: true, deletedAt: true, status: true, tokenVersion: true } });
        answered = true;
      } catch (again) {
        noteCheckFailed("session_check_failed", again);
      }
    }
  }
  if (!answered) return { full: null, fullFailed, verdict: null, listed: null };
  // Grandfathered: a token issued before tokenVersion existed is never
  // revoked on version alone, so nobody is mass-logged-out by the rollout.
  const mismatch = typeof tokenVersion === "number" && !!row && row.tokenVersion !== tokenVersion;
  if (!row || mismatch) return { full, fullFailed, verdict: mismatch ? "version" : "account", listed: false };
  if (row.deletedAt || row.status === "INACTIVE") {
    // Ended where it is anchored, but still working somewhere else
    // (docs/plans/workspace-status.md D7, an old row): the account moves to
    // its best usable seat, and the check goes on as for a live account,
    // read again; the token then goes there (applyAccountState). Asked only
    // when the account answered in full (repairEndedAnchor: one plain read,
    // the lock only when there is a seat to move to). Nowhere usable, a move
    // that cannot be made now, or an account that answered only the four
    // columns (schema drift): the definite answer stands, revoked, exactly as
    // before this change, so a failure never switches a removal off; after a
    // blip the check is tried again in 30 seconds, and a live account found
    // then lifts the revocation.
    if (!repaired && full) {
      const repair = await repairEndedAnchor(userId, full);
      if (repair === "usable") return readRevocation(userId, tokenVersion, sid, true);
      return { full, fullFailed, verdict: "account", listed: false, retrySoon: repair === "blip" };
    }
    return { full, fullFailed, verdict: "account", listed: false };
  }
  let listed: boolean | null = false;
  if (sid) {
    listed = await isSessionEnded(sid).catch((err: unknown) => {
      noteCheckFailed("ended_session_read_failed", err);
      return null;
    });
  }
  return { full, fullFailed, verdict: "live", listed };
}

/**
 * The rest of a check for a live account read in full: the level, the
 * workspace's health and the holds. A read here that throws leaves them all
 * as they were (revalidate).
 */
async function applyAccountState(token: JWT, account_: FullAccount): Promise<void> {
  // The level this token acts with is the level held in the
  // workspace it acts in. User.accessLevel is the level in the
  // ANCHORED workspace; after a switch, a join or a create on another
  // device the anchored workspace differs from this token's, and
  // copying the anchored level in would make an Employee of company A
  // an Admin of A because another company invited them as Admin (or
  // quietly demote an Owner at home). So a token acting elsewhere
  // reads its level from that workspace's membership row, and a token
  // with no membership left there comes home to the anchored one
  // (after the health check below, so a suspended or closed company
  // still gets its notice). Promotions and demotions still take
  // effect in the same window.
  const tokenOrgId =
    typeof token.organizationId === "string" && token.organizationId ? token.organizationId : account_.organizationId;
  let noSeatThere = false;
  if (tokenOrgId === account_.organizationId) {
    token.accessLevel = account_.accessLevel;
  } else {
    const held = await prisma.organizationMembership.findUnique({
      where: { userId_organizationId: { userId: token.id as string, organizationId: tokenOrgId } },
      select: { role: true, status: true, removedAt: true },
    });
    // A seat that workspace ended (deactivated or removed there) is no seat
    // (docs/plans/workspace-status.md D7): home, exactly as with no row.
    if (held && seatIsLive(held)) token.accessLevel = held.role;
    else {
      noSeatThere = true;
      token.accessLevel = account_.accessLevel;
    }
  }

  // The workspace itself. A support suspension or a scheduled
  // deletion blocked new sign-ins but never touched a live session,
  // so a company suspended from the Staff console kept working for
  // the rest of every token's life. Same rule and same fallback as
  // authorize(): someone who also belongs to a healthy workspace is
  // moved into it rather than locked out; everyone else is revoked.
  //
  // The workspace checked is the one THIS TOKEN acts in
  // (token.organizationId), not only the anchored one: after a switch
  // on another device the two differ, and a token still acting in a
  // suspended company must not keep working there.
  const unhealthy = (st: string | null | undefined) => !st || st === "SUSPENDED" || st === "CANCELLED";
  const actingOrgId = tokenOrgId;
  const acting =
    actingOrgId === account_.organizationId
      ? account_.organization
      : await prisma.organization.findUnique({ where: { id: actingOrgId }, select: { status: true, name: true } });
  const actingStatus = acting?.status;
  // The name the person knew the company by: the fresh one, else the
  // one this token was issued with.
  const actingName = acting?.name ?? (typeof token.organizationName === "string" ? token.organizationName : null);
  if (unhealthy(actingStatus)) {
    if (actingOrgId !== account_.organizationId && !unhealthy(account_.organization?.status)) {
      // Acting in a stale workspace while the anchored one is healthy:
      // come back to the anchored one; the database already says so.
      // This is also where a move made by a request that could not
      // write its cookie lands on the next check, so it stamps too.
      token.organizationId = account_.organizationId;
      token.organizationName = account_.organization?.name;
      token.accessLevel = account_.accessLevel;
      const move = workspaceMoveStamp(actingName, actingStatus, account_.organization?.name);
      if (move) token.workspaceMove = move;
    } else {
      // Their best usable seat (live there, in an open workspace; primary
      // first, then oldest), read and moved into under the person's row lock
      // (workspace-status.ts moveToUsableSeat), as the sign-in moves them.
      // A seat a workspace ended is never one to move into. A blip (the
      // database unreachable, a transaction that could not start in time, a
      // deadlock, a lock wait timed out: transientDbFailure) throws on, so
      // the check keeps the token as it was and tries again in 30 seconds
      // (the founder's rule above); a move that did not save for any other
      // reason is revoked for now, as before.
      const anchor = await moveToUsableSeat(token.id as string).catch((err: unknown) => {
        if (transientDbFailure(err)) throw err;
        return null;
      });
      if (anchor) {
        token.organizationId = anchor.organizationId;
        token.organizationName = anchor.organizationName ?? "";
        token.accessLevel = anchor.accessLevel;
        const move = workspaceMoveStamp(actingName, actingStatus, anchor.organizationName);
        if (move) token.workspaceMove = move;
      } else {
        // No healthy workspace, or the move did not save (the token
        // and the database must agree on the workspace). Revoked
        // for now; the next check, five minutes on, tries again.
        token.revoked = true;
        token.revokedBy = "workspace";
      }
    }
  } else if (noSeatThere) {
    // A healthy workspace this person no longer belongs to (removed or
    // deactivated there, or the membership row is gone): never act in it,
    // and never at the anchored workspace's level. Home, as the
    // database says, with the move notice (the final review, product M1):
    // "You no longer have access to B, so you are now in A."
    token.organizationId = account_.organizationId;
    token.organizationName = account_.organization?.name;
    token.accessLevel = account_.accessLevel;
    token.workspaceMove = seatEndedStamp(actingName, account_.organization?.name);
  } else if (acting?.name) {
    // Healthy and still a member here: carry the workspace's current
    // name. Without this a rename in Workspace settings > Identity
    // reached a token only on the next sign in, so the settings
    // crumb (and every other reader of organizationName) showed the
    // old name for the rest of the session, for every member.
    token.organizationName = acting.name;
  }

  // The server side of the workspace two step rule. authorize()
  // refuses a password sign-in without the second factor, but a
  // session issued before the rule was set, or through Google, only
  // met the client-side hold dialog. The token carries the hold; the
  // proxy refuses every API call but the few that let the person
  // enrol or sign out (src/lib/auth/mfa-hold.ts), whatever the
  // client does. Lifts on the next check after enrolment, which the
  // enrol panel forces at once with session.update().
  if (!token.revoked) {
    const holdOrgId = typeof token.organizationId === "string" && token.organizationId ? token.organizationId : account_.organizationId;
    // A read that fails throws to revalidate, which keeps the holds as
    // they were: it used to read as no workspace, which lifted a two
    // step hold for as long as the database was down.
    const holdOrg = await prisma.organization.findUnique({ where: { id: holdOrgId }, select: { settings: true } });
    // The holds, decided in one place (src/lib/auth/account-holds.ts)
    // so an AI app's connection is held by exactly these rules too
    // (docs/plans/mcp-server.md 3.8 steps 9 and 10).
    const holds = accountHolds(account_, orgRoleOf({ accessLevel: token.accessLevel as AccessLevel | null | undefined }), holdOrg);
    token.mfaHold = holds.mfaHold;
    // The rest of the sign-in policy, refreshed with the same read:
    // the session windows, and the password age hold (an expired
    // password reaches only My settings > Security until changed;
    // a password with no recorded change date is never held).
    // Workspace settings > Security > Sign everyone out, for a
    // session that acts here but whose account was not bumped
    // (anchored in another company when the button was pressed):
    // signed in before the stamp ends now, and stays ended.
    if (holds.signedOutEveryoneAt !== null && typeof token.authAt === "number" && token.authAt < holds.signedOutEveryoneAt) {
      token.policyEnded = true;
      token.policyEndedReason = "signed_out";
    }
    if (holds.policy) {
      token.idleMin = holds.policy.sessionIdleMinutes;
      token.maxDays = holds.policy.sessionMaxDays;
      token.passwordHold = holds.policy.passwordHold;
    }
  }
}

/**
 * One session check (the five-minute revalidation in the jwt callback):
 * the revocation-critical reads, the rest for a live account read in full,
 * and the bookkeeping of the rules at the top of this section. Never throws.
 */
async function revalidate(token: JWT, sid: string | null, now: number): Promise<void> {
  const before = structuredClone(token) as unknown as Record<string, unknown>;
  const r = await readRevocation(token.id as string, token.tokenVersion, sid);

  // The definite answers. Removed, deactivated, OR signed-out/reset
  // elsewhere (bumped tokenVersion): this token is dead. A plain log out
  // listed this session's id (in this browser, or in the one whose cookie
  // this is a copy of): it ends, and stays ended, since nothing here ever
  // clears policyEnded. A live account lifts a revocation it made itself;
  // one the workspace made stays until the rest of the check says so.
  const applyRevocation = () => {
    if (r.verdict === "account" || r.verdict === "version") {
      token.revoked = true;
      token.revokedBy = r.verdict;
      return;
    }
    if (r.verdict !== "live") return;
    if (token.revoked === true && (token.revokedBy === "account" || token.revokedBy === "version")) {
      token.revoked = false;
      delete token.revokedBy;
    }
    if (r.listed === true) {
      token.policyEnded = true;
      token.policyEndedReason = "logged_out";
    }
  };
  applyRevocation();

  let restFailed = false;
  if (r.verdict === "live" && r.full) {
    try {
      token.revoked = false;
      delete token.revokedBy;
      await applyAccountState(token, r.full);
    } catch (err) {
      // The rest stays as it was; the answers above still stand.
      restoreToken(token as unknown as Record<string, unknown>, before);
      applyRevocation();
      restFailed = true;
      noteCheckFailed("session_check_failed", err);
    }
  }

  const good = r.verdict !== null && r.listed !== null;
  token.checkedAt = !good || r.fullFailed || restFailed || r.retrySoon ? now - REVALIDATE_MS + CHECK_RETRY_MS : now;
  if (good) {
    token.lastGoodCheckAt = now;
    delete token.uncheckedSince;
    if (sid) failingSessions.delete(sid);
    return;
  }
  const prior = sid ? failingSessions.get(sid) : undefined;
  const since = Math.min(typeof token.uncheckedSince === "number" ? token.uncheckedSince : now, prior?.since ?? now);
  if (sid) rememberFailing(sid, { since, blindAt: r.verdict === null ? now : null });
  endIfUncheckedTooLong(token, since, now);
}

/**
 * Why an ended session ended, when it is worth saying (Session.ended): the
 * Session expired dialog adds "You were logged out on every device." only
 * for "revoked", which is every session of the account ending (a
 * tokenVersion bump: Log out everywhere, a password change, an admin's
 * action; or Sign everyone out). A session logged out in one browser, a
 * removed account, a closed workspace and a session ended because its checks
 * failed for 24 hours ("unchecked") say nothing, so the dialog reads only
 * "Log in again to keep working." Exported for the tests.
 */
export function endedHintOf(token: { revoked?: unknown; revokedBy?: unknown; policyEnded?: unknown; policyEndedReason?: unknown }): "revoked" | "expired" | undefined {
  if (token.policyEnded === true) {
    if (token.policyEndedReason === "idle" || token.policyEndedReason === "lifetime") return "expired";
    if (token.policyEndedReason === "signed_out") return "revoked";
    return undefined;
  }
  if (token.revoked === true && token.revokedBy === "version") return "revoked";
  return undefined;
}

export const authOptions: NextAuthOptions = {
  session: {
    strategy: "jwt",
    // 30 days idle (src/lib/auth/session-policy.ts NEXTAUTH_MAX_AGE_S). The
    // cookie lives 30 days from its last renewal (every GET
    // /api/auth/session re-issues it), so an active person rolls forward and
    // only a session left idle for 30 days expires; a workspace can set a
    // shorter idle window and a lifetime (Workspace settings > Security).
    // It was 12 hours until 2026-10-22, which signed out everyone who had
    // been away overnight, every morning.
    maxAge: NEXTAUTH_MAX_AGE_S,
    updateAge: 30 * 60,
  },
  cookies: crossSubdomainCookies,
  // `newUser: "/welcome"` is gone (spec-account-auth section 0): with JWT
  // sessions and no adapter NextAuth never fires it, and /welcome is retiring
  // into the one wizard. With the key absent NextAuth falls back to signIn.
  pages: {
    signIn: "/login",
  },
  providers,
  callbacks: {
    /**
     * next-auth's default rule plus exactly one more origin: the Staff
     * console's (ADMIN_HOST). Without it the console's Log out resolved
     * against NEXTAUTH_URL, the app host, and dropped staff on the customer
     * sign-in page. Any other absolute URL still falls back to baseUrl, so
     * this is no open redirect.
     */
    async redirect({ url, baseUrl }) {
      if (url.startsWith("/")) return `${baseUrl}${url}`;
      try {
        const target = new URL(url);
        if (target.origin === new URL(baseUrl).origin) return url;
        // The proxy's comparison: port stripped, case-insensitive.
        const adminHost = process.env.ADMIN_HOST?.trim().toLowerCase().replace(/:\d+$/, "");
        const secureOnly = process.env.NODE_ENV === "production";
        if (adminHost && target.hostname.toLowerCase() === adminHost) {
          if (target.protocol === "https:" || (!secureOnly && target.protocol === "http:")) return url;
        }
        // Local development only: worktree servers run on their own ports
        // while NEXTAUTH_URL names one, so a same-machine origin is the
        // server the person is actually using. Never in production.
        if (!secureOnly && (target.hostname === "localhost" || target.hostname === "127.0.0.1")) return url;
      } catch {
        // Not a URL: fall through to the app root.
      }
      return baseUrl;
    },
    /**
     * Google sign-in rule: only admit users whose email already exists
     * in the DB (via invitation or earlier credentials signup). We never
     * auto-create an organization from an SSO attempt — that's a
     * deliberate /register flow decision.
     */
    async signIn({ account, profile }) {
      if (account?.provider !== "google") return true;
      const email = (profile as { email?: string } | undefined)?.email?.toLowerCase();
      if (!email) return false;
      const existing = await googleAccountFor(email);
      if (!existing) return false;
      // Mirror the credentials path (D7): an account whose own seat is ended,
      // or whose workspace is suspended or closed, moves to its best usable
      // seat elsewhere, or is refused when it has none.
      if (!accountIsLive(existing) || !workspaceIsOpen(existing.organization?.status)) {
        const anchor = await moveToUsableSeat(existing.id).catch(() => null);
        if (!anchor) return false;
      }
      // Google proves the email, not the second factor. When the workspace
      // requires two step verification for this person's role, they sign in
      // with their password and code (or enrol there), never around it. Read
      // after any move, so the rule and the account are the ones it is
      // anchored to now, and an account that could not be made usable is
      // refused here.
      const mfa = await prisma.user.findUnique({
        where: { id: existing.id },
        select: { accessLevel: true, mfaEnabled: true, mfaSecret: true, status: true, deletedAt: true, organization: { select: { settings: true, status: true } } },
      });
      if (!mfa || !accountIsLive(mfa) || !workspaceIsOpen(mfa.organization?.status)) return false;
      // Also the live floor: with ENFORCE_MFA_AT_LOGIN on, a person enrolled
      // in two step verification is asked for their code on the password
      // path, so Google must not be a way around it either.
      const enrolledUnderFloor = !!mfa && process.env.ENFORCE_MFA_AT_LOGIN === "true" && mfa.mfaEnabled && !!mfa.mfaSecret;
      if (mfa && (enrolledUnderFloor || mfaRequiredFor(mfa.organization.settings, orgRoleOf({ accessLevel: mfa.accessLevel })))) {
        return "/login?error=MfaRequired";
      }
      return true;
    },

    async jwt({ token, user, account, trigger, session }) {
      if (user) {
        // Google: with no adapter, `user` is the Google profile and its id is
        // Google's own subject, never a WorkwrK id, so the first session
        // check found no such account and revoked the session. The account is
        // the one signIn() above admitted, found by the same email, and the
        // session starts from it as a password sign-in starts from authorize().
        const signedIn = account?.provider === "google" ? await googleSignedIn(user.email ?? token.email) : (user as unknown as SignedIn);
        if (signedIn) startSession(token, signedIn);
        else {
          // Admitted a moment ago and gone since: no identity, signed out.
          token.revoked = true;
          token.revokedBy = "account";
        }
      }

      // Dismissing the workspace-move notice. It clears only the marker the
      // ack names (a newer move stays), and it is deliberately separate from
      // the refresh below: it never reads or writes tokenVersion or revoked.
      if (trigger === "update" && token.workspaceMove) {
        const ack = (session as { workspaceMoveAck?: unknown } | null | undefined)?.workspaceMoveAck;
        if (typeof ack === "number" && ack === token.workspaceMove.at) delete token.workspaceMove;
      }

      // A token from before session ids gets one now, and keeps it in the
      // cookie the next time the cookie is re-issued. Derived from the
      // account and the sign-in time, so a copy of the same cookie agrees
      // (ended-sessions.ts legacySessionId).
      if (token.id && !isSessionId(token.sid)) token.sid = legacySessionId(token.id as string, token.authAt);

      // Session-update path: triggered by the org-switcher calling
      // `session.update()` after `POST /api/me/switch-org` flips the
      // user's `organizationId`. We re-fetch so the JWT picks up the
      // new org immediately rather than waiting for natural refresh.
      //
      // It runs BEFORE the revalidation below and forces it (checkedAt = 0),
      // so the workspace just switched into gets the same health check and
      // healthy-workspace fallback as every other token: a switch into a
      // suspended or cancelled company never acts there, not even for the
      // five minutes until the next check. A token that is already revoked
      // is not refreshed: session.update() must never revive it by copying
      // the new tokenVersion in.
      //
      // tokenVersion is never copied in on request alone. A cookie that was
      // signed out by a bump (Sign out everywhere, a password reset, a staff
      // suspension) but not yet re-checked would otherwise come straight
      // back by calling update. Only the session that caused the bump, and
      // that holds the proof the bumping route returned to it, is synced;
      // any other token whose version no longer matches is revoked here.
      //
      // A read that fails here changes nothing (see noteCheckFailed): the
      // token is kept as it was and the five-minute check below runs as usual.
      if (trigger === "update" && token.id && token.revoked !== true) {
        const fresh = await prisma.user
          .findUnique({
            where: { id: token.id as string },
            include: { organization: { select: { name: true } } },
          })
          .catch((err: unknown) => {
            noteCheckFailed("session_update_read_failed", err);
            return null;
          });
        if (fresh) {
          if (typeof token.tokenVersion === "number" && fresh.tokenVersion !== token.tokenVersion) {
            const proof = (session as { tokenVersionProof?: unknown } | null | undefined)?.tokenVersionProof;
            if (!verifyTokenVersionProof(proof, token.id as string, token.tokenVersion, fresh.tokenVersion)) {
              token.revoked = true;
              token.revokedBy = "version";
              token.checkedAt = Date.now();
              return token;
            }
          }
          token.organizationId = fresh.organizationId;
          token.organizationName = fresh.organization.name;
          token.accessLevel = fresh.accessLevel;
          // A proven bump (or a grandfathered token with no version yet,
          // which was never revocable by version) takes the current one.
          token.tokenVersion = fresh.tokenVersion;
          token.checkedAt = 0;
        }
      }

      // Offboarding revocation. A JWT lives for weeks, so removing someone
      // would otherwise leave their live session working until it expired.
      // Re-check the account against the DB at most every 5 minutes (cheap:
      // one indexed lookup per token per window) and flag a revoked token:
      // the session callback then withholds the identity, so every page gate
      // and API treats them as signed out. A read that fails never logs
      // anyone out ("A database read that fails during a session check",
      // above authOptions).
      const now = Date.now();
      const lastCheck = typeof token.checkedAt === "number" ? token.checkedAt : 0;
      if (token.id && now - lastCheck > REVALIDATE_MS) {
        const sid = isSessionId(token.sid) ? token.sid : null;
        // A token from before lastGoodCheckAt starts its clock at its first check.
        if (typeof token.lastGoodCheckAt !== "number") token.lastGoodCheckAt = now;
        const failing = sid ? failingSessions.get(sid) : undefined;
        if (trigger !== "update" && failing && failing.blindAt !== null && now - failing.blindAt < CHECK_RETRY_MS) {
          // This process could not read the account for this session a
          // moment ago: not asked again until the retry is due.
          token.checkedAt = failing.blindAt - REVALIDATE_MS + CHECK_RETRY_MS;
          endIfUncheckedTooLong(token, Math.min(typeof token.uncheckedSince === "number" ? token.uncheckedSince : failing.since, failing.since), now);
        } else {
          await revalidate(token, sid, now);
        }
      }

      // Access step 0 / Phase 8 stage E: the four-role claims, derived from
      // the final accessLevel on every read of the token (the mirror, spec
      // 10.1), so every path above that sets the level (sign-in, a workspace
      // switch, the revalidation) carries them without its own copy. A claim
      // never widens anything: the server re-reads the row (viewer.ts
      // hydrate) and only refines an Admin to Owner from User.orgRole there.
      if (token.accessLevel) {
        const role = orgRoleOf({ accessLevel: token.accessLevel as AccessLevel });
        token.orgRole = role;
        token.isAgent = isAgentOf(token.accessLevel);
        token.adminScopes = adminScopesOf(role, null);
      }

      // The session windows (idle and absolute), checked on every read of
      // the token. An ended session stays ended; the revalidation above never
      // clears policyEnded.
      if (token.id && !token.policyEnded) {
        const verdict = sessionVerdict({ authAt: token.authAt, seenAt: token.seenAt, issuedAt: typeof token.iat === "number" ? token.iat * 1000 : undefined, idleMin: token.idleMin, maxDays: token.maxDays });
        if (verdict.ended) {
          token.policyEnded = true;
          token.policyEndedReason = verdict.reason;
        } else {
          token.authAt = verdict.authAt;
          token.seenAt = verdict.seenAt;
        }
      }

      return token;
    },
    async session({ session, token }) {
      // Revoked (removed / deactivated) — hand back a session with no
      // identity. requireSessionUser() and every API gate check for an id,
      // so this reads as signed out everywhere without a special case.
      // `ended` says why when it is worth saying (endedHintOf), so the
      // Session expired dialog says "on every device" only when it is true.
      if (token.revoked || token.policyEnded) {
        const ended = endedHintOf(token);
        return { ...session, user: undefined, ...(ended ? { ended } : {}) } as unknown as typeof session;
      }
      // The idle warning arms on `expires`: the workspace's idle window when
      // it is shorter than NextAuth's 30 day ceiling.
      const until = sessionIdleUntil({ authAt: token.authAt, seenAt: token.seenAt, issuedAt: typeof token.iat === "number" ? token.iat * 1000 : undefined, idleMin: token.idleMin, maxDays: token.maxDays });
      if (Number.isFinite(until) && until < new Date(session.expires).getTime()) session.expires = new Date(until).toISOString();
      if (session.user) {
        Object.assign(session.user, {
          id: token.id,
          accessLevel: token.accessLevel,
          organizationId: token.organizationId,
          organizationName: token.organizationName,
          firstName: token.firstName,
          lastName: token.lastName,
          avatar: token.avatar,
        } satisfies Partial<AuthIdentity>);
        Object.assign(session.user, { orgRole: token.orgRole, isAgent: token.isAgent, adminScopes: token.adminScopes });
        // The version this token was issued at, so a route that changes who
        // can do what refuses a token the account has moved past without
        // waiting for the five-minute check (freshWorkspaceActor). Reading
        // it never adopts anything: adoption still needs the signed proof.
        if (typeof token.tokenVersion === "number") (session.user as { tokenVersion?: number }).tokenVersion = token.tokenVersion;
      }
      // Only the sentence and the marker's id reach the client; the ack
      // sends the id back (see WorkspaceMove).
      if (token.workspaceMove) {
        session.workspaceMove = { at: token.workspaceMove.at, message: workspaceMoveMessage(token.workspaceMove) };
      }
      return session;
    },
  },
  events: {
    // A plain log out ends THIS browser's session and every copy of its
    // cookie, and nothing else (2026-10-22): the token's session id is listed
    // (src/lib/auth/ended-sessions.ts), the cookie here is cleared, and a copy
    // ends at its next check, within five minutes. The account's tokenVersion
    // is NOT bumped, so the person's other devices, and everyone sharing the
    // login, stay signed in; and no AI app grant is touched, so connected AI
    // apps stay connected (docs/plans/mcp-server.md Decision 10, the accepted
    // risk H1). Log out everywhere, a password change, a removal and every
    // other bump still bump, unchanged, and end every session.
    //
    // A cookie with no session id (from before session ids, never re-issued
    // since) keeps the old rule exactly, the safe side: the account and the
    // grants that matched it move together in one transaction
    // (src/lib/oauth/grants.ts signOutBump), and if that transaction fails
    // (the grant table not there yet) the plain bump still runs. So does a
    // log out whose row cannot be written (the table not there yet).
    async signOut({ token }) {
      const t = token as { id?: string; organizationId?: string; sid?: unknown; authAt?: unknown; maxDays?: unknown } | null;
      if (t?.id) {
        const id = t.id;
        const listed = isSessionId(t.sid)
          ? await recordEndedSession({ sid: t.sid, userId: id, authAt: t.authAt, maxDays: t.maxDays }).then(
              () => true,
              () => false,
            )
          : false;
        if (!listed) {
          const carried = await signOutBump(id).then(() => true, () => false);
          if (!carried) {
            await prisma.user
              .update({ where: { id }, data: { tokenVersion: { increment: 1 } } })
              .catch(() => {});
          }
        }
        if (t.organizationId) {
          void logActivity({
            type: "logout",
            actorId: id,
            organizationId: t.organizationId,
            description: "Signed out",
            severity: "info",
          });
        }
      }
    },
  },
};
