import { NextResponse } from "next/server";
import { randomBytes } from "crypto";
import { getSessionOrFail, getUserId } from "@/lib/api-helpers";
import { buildAuthUrl, isGoogleEnabled } from "@/services/googleCalendar";

/**
 * Kick off the Google Calendar OAuth dance.
 *
 * Sets an HttpOnly `gcal_state` cookie (a random nonce and the caller's
 * userId) that the callback compares with Google's `state`. The cookie is
 * not signed, so the callback also requires the signed-in session and
 * refuses a state that names anyone else.
 */
export async function GET() {
  const { error, session } = await getSessionOrFail();
  if (error) return error;
  if (!isGoogleEnabled()) {
    return NextResponse.json(
      { error: "Google Calendar sync is not configured on this deployment" },
      { status: 501 },
    );
  }

  const userId = getUserId(session);
  const nonce = randomBytes(16).toString("hex");
  const state = `${nonce}:${userId}`;
  const url = buildAuthUrl(state);

  const res = NextResponse.redirect(url);
  res.cookies.set("gcal_state", state, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    maxAge: 10 * 60, // 10 minutes
    path: "/",
  });
  return res;
}
