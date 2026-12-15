import NextAuth from "next-auth";
import Credentials from "next-auth/providers/credentials";
import Google from "next-auth/providers/google";
import bcrypt from "bcryptjs";
import crypto from "crypto";
import { cookies } from "next/headers";
import { db } from "@/lib/db/prisma";
import { loginSchema } from "@/lib/validations/auth";
import {
  PENDING_GOOGLE_COOKIE,
  pendingGoogleCookieOptions,
  safeLandingPath,
  signPendingGoogleToken,
} from "./pending-google";

async function resolveGoogleCallbackUrl(): Promise<string> {
  try {
    const cookieStore = await cookies();
    const raw =
      cookieStore.get("authjs.callback-url")?.value ||
      cookieStore.get("__Secure-authjs.callback-url")?.value ||
      cookieStore.get("next-auth.callback-url")?.value ||
      cookieStore.get("__Secure-next-auth.callback-url")?.value;
    if (!raw) return "/";
    if (raw.startsWith("/")) return safeLandingPath(raw);
    const parsed = new URL(raw);
    return safeLandingPath(`${parsed.pathname}${parsed.search}`);
  } catch {
    return "/";
  }
}

export const { handlers, signIn, signOut, auth } = NextAuth({
  trustHost: true,
  secret: process.env.AUTH_SECRET || process.env.NEXTAUTH_SECRET,
  session: {
    strategy: "jwt",
  },
  pages: {
    signIn: "/login",
    error: "/login",
  },
  providers: [
    Google({
      clientId: process.env.AUTH_GOOGLE_ID || process.env.GOOGLE_CLIENT_ID,
      clientSecret: process.env.AUTH_GOOGLE_SECRET || process.env.GOOGLE_CLIENT_SECRET,
      allowDangerousEmailAccountLinking: true,
    }),
    Credentials({
      name: "credentials",
      credentials: {
        email: { label: "Email", type: "email" },
        password: { label: "Password", type: "password" },
      },
      async authorize(credentials) {
        if (!credentials?.email || !credentials?.password) {
          return null;
        }

        const validation = loginSchema.safeParse({
          email: credentials.email,
          password: credentials.password,
        });

        if (!validation.success) {
          return null;
        }

        const normalizedEmail = validation.data.email.trim().toLowerCase();

        const user = await db.user.findUnique({
          where: { email: normalizedEmail },
          include: { role: true },
        });

        if (!user || !user.password_hash) {
          return null;
        }

        if (
          user.status !== "active" ||
          !user.is_active ||
          (user.is_blocked !== null && Number(user.is_blocked) > 0)
        ) {
          return null;
        }

        const isPasswordValid = await bcrypt.compare(
          validation.data.password,
          user.password_hash
        );

        if (!isPasswordValid) {
          return null;
        }

        await db.user.update({
          where: { id: user.id },
          data: { last_login_at: new Date() },
        });

        return {
          id: user.uuid || user.id.toString(),
          name: user.name,
          email: user.email ?? "",
          image: user.avatar ?? null,
          role: user.role.name,
          phone: user.phone ?? null,
          status: user.status,
        };
      },
    }),
  ],
  callbacks: {
    async signIn({ user, account, profile }) {
      if (account?.provider === "google") {
        const email = (profile?.email || user?.email || "").toLowerCase().trim();
        if (!email) {
          return false;
        }

        // Only allow verified emails from Google
        if (profile && "email_verified" in profile && profile.email_verified === false) {
          return false;
        }

        const existingUser = await db.user.findFirst({
          where: { email },
          include: { role: true },
        });

        if (existingUser) {
          // Verify account is active and not blocked
          if (
            existingUser.status !== "active" ||
            !existingUser.is_active ||
            (existingUser.is_blocked !== null && Number(existingUser.is_blocked) > 0)
          ) {
            return "/login?error=AccessDenied";
          }

          const rawAvatar =
            existingUser.avatar ||
            user.image ||
            (typeof profile?.picture === "string" ? profile.picture : null);
          const avatarToSave = rawAvatar ? rawAvatar.slice(0, 500) : null;

          // Existing Google users who have never set a password must complete
          // password creation once before signing in.
          if (!existingUser.password_hash) {
            const name = (
              existingUser.name ||
              user.name ||
              (typeof profile?.name === "string" ? profile.name : "")
            ).trim();
            if (!name) {
              return "/login?error=OAuthCallbackError";
            }

            const cookieStore = await cookies();
            const callbackUrl = await resolveGoogleCallbackUrl();
            const token = signPendingGoogleToken({
              email,
              name: name.slice(0, 150),
              avatar: avatarToSave,
              callbackUrl,
            });
            cookieStore.set(
              PENDING_GOOGLE_COOKIE,
              token,
              pendingGoogleCookieOptions()
            );
            return "/register/complete-google";
          }

          await db.user.update({
            where: { id: existingUser.id },
            data: {
              last_login_at: new Date(),
              avatar: avatarToSave,
              email_verified_at: existingUser.email_verified_at || new Date(),
            },
          });

          // Ensure customer_profiles record exists
          const existingProfile = await db.customer_profiles.findFirst({
            where: { user_id: existingUser.id },
          });
          if (!existingProfile) {
            const userUuid = existingUser.uuid || crypto.randomUUID();
            const referralCode =
              "REF" + userUuid.replace(/-/g, "").slice(0, 8).toUpperCase();
            await db.customer_profiles.create({
              data: {
                uuid: crypto.randomUUID(),
                user_id: existingUser.id,
                name: existingUser.name.slice(0, 255),
                email: existingUser.email?.slice(0, 255) ?? null,
                phone: existingUser.phone?.slice(0, 13) ?? null,
                profile_image: rawAvatar,
                is_whatsapp: false,
                referral_code: referralCode,
                is_active: true,
                status: true,
              },
            });
          }

          if (!existingUser.role?.name) {
            return "/login?error=AccessDenied";
          }

          user.id = existingUser.uuid || existingUser.id.toString();
          user.role = existingUser.role.name;
          user.phone = existingUser.phone ?? null;
          user.status = existingUser.status;
          return true;
        }

        // New Google user: defer DB creation until they create & confirm a password.
        const rawName = (
          user.name ||
          (typeof profile?.name === "string" ? profile.name : "")
        ).trim();
        if (!rawName) {
          return false;
        }
        const displayName = rawName.slice(0, 150);
        const rawAvatar =
          user.image ||
          (typeof profile?.picture === "string" ? profile.picture : null);
        const avatarUrl = rawAvatar ? rawAvatar.slice(0, 500) : null;

        const cookieStore = await cookies();
        const callbackUrl = await resolveGoogleCallbackUrl();
        const token = signPendingGoogleToken({
          email,
          name: displayName,
          avatar: avatarUrl,
          callbackUrl,
        });
        cookieStore.set(
          PENDING_GOOGLE_COOKIE,
          token,
          pendingGoogleCookieOptions()
        );
        return "/register/complete-google";
      }

      return true;
    },

    async jwt({ token, user }) {
      if (user) {
        token.id = (user.id as string) || "";
        token.role = (user as { role: string }).role;
        token.phone = (user as { phone?: string | null }).phone ?? null;
        token.status = (user as { status?: string }).status;
      }

      // Safety fallback: ensure token has id and role from DB if missing
      if ((!token.id || !token.role) && token.email) {
        const dbUser = await db.user.findFirst({
          where: { email: token.email },
          include: { role: true },
        });
        if (dbUser && dbUser.role?.name) {
          token.id = dbUser.uuid || dbUser.id.toString();
          token.role = dbUser.role.name;
          token.phone = dbUser.phone ?? null;
          token.status = dbUser.status;
        }
      }

      return token;
    },
    async session({ session, token }) {
      if (session.user) {
        session.user.id = token.id as string;
        session.user.role = token.role as string;
        session.user.phone = (token.phone as string | null) ?? null;
        session.user.status = token.status as string;
      }
      return session;
    },
  },
});

