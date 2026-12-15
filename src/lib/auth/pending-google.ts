import jwt from "jsonwebtoken";
import type { NextResponse } from "next/server";

export const PENDING_GOOGLE_COOKIE = "pending_google_reg";
const PENDING_GOOGLE_TTL_SECONDS = 15 * 60; // 15 minutes
const IS_PROD = process.env.NODE_ENV === "production";

export interface PendingGooglePayload {
  email: string;
  name: string;
  avatar: string | null;
  callbackUrl: string;
}

interface PendingGoogleJwt extends PendingGooglePayload {
  purpose: "GOOGLE_PASSWORD_SETUP";
}

/** Only same-site relative paths may be used as a post-landing destination (no open redirect). */
export function safeLandingPath(to: string | null | undefined): string {
  if (
    !to ||
    !to.startsWith("/") ||
    to.startsWith("//") ||
    to.startsWith("/\\") ||
    /[\r\n]/.test(to)
  ) {
    return "/";
  }
  return to;
}

function getPendingGoogleSecret(): string {
  const secret = process.env.AUTH_SECRET || process.env.NEXTAUTH_SECRET;
  if (!secret) {
    throw new Error(
      "AUTH_SECRET (or NEXTAUTH_SECRET) environment variable is not defined"
    );
  }
  return secret;
}

export function signPendingGoogleToken(payload: PendingGooglePayload): string {
  const email = payload.email.toLowerCase().trim();
  const name = payload.name.trim();
  if (!email || !name) {
    throw new Error("Pending Google token requires both email and name");
  }

  const tokenPayload: PendingGoogleJwt = {
    purpose: "GOOGLE_PASSWORD_SETUP",
    email,
    name,
    avatar: payload.avatar,
    callbackUrl: safeLandingPath(payload.callbackUrl),
  };

  return jwt.sign(tokenPayload, getPendingGoogleSecret(), {
    expiresIn: PENDING_GOOGLE_TTL_SECONDS,
  });
}

export function verifyPendingGoogleToken(
  token: string | undefined
): PendingGooglePayload | null {
  if (!token) return null;
  try {
    const decoded = jwt.verify(
      token,
      getPendingGoogleSecret()
    ) as jwt.JwtPayload & Partial<PendingGoogleJwt>;

    if (
      decoded.purpose !== "GOOGLE_PASSWORD_SETUP" ||
      typeof decoded.email !== "string" ||
      typeof decoded.name !== "string"
    ) {
      return null;
    }

    const email = decoded.email.toLowerCase().trim();
    const name = decoded.name.trim();
    if (!email || !name) {
      return null;
    }

    return {
      email,
      name,
      avatar: typeof decoded.avatar === "string" ? decoded.avatar : null,
      callbackUrl: safeLandingPath(
        typeof decoded.callbackUrl === "string" ? decoded.callbackUrl : "/"
      ),
    };
  } catch {
    return null;
  }
}

export function pendingGoogleCookieOptions(maxAge = PENDING_GOOGLE_TTL_SECONDS) {
  return {
    httpOnly: true,
    secure: IS_PROD,
    sameSite: "lax" as const,
    path: "/",
    maxAge,
  };
}

export function clearPendingGoogleCookie<T>(
  response: NextResponse<T>
): NextResponse<T> {
  response.cookies.set(PENDING_GOOGLE_COOKIE, "", {
    ...pendingGoogleCookieOptions(0),
    expires: new Date(0),
  });
  return response;
}
