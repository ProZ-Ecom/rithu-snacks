import crypto from "crypto";
import bcrypt from "bcryptjs";
import { createApiHandler } from "@/lib/api/api-handler";
import { apiCreated, apiError } from "@/lib/api/api-response";
import { ApiError } from "@/lib/api/api-error";
import { db } from "@/lib/db/prisma";
import {
  completeGoogleSchema,
  type CompleteGoogleInput,
} from "@/lib/validations/auth";
import {
  PENDING_GOOGLE_COOKIE,
  clearPendingGoogleCookie,
  verifyPendingGoogleToken,
} from "@/lib/auth/pending-google";

export const POST = createApiHandler(
  {
    POST: async (request, context) => {
      const pending = verifyPendingGoogleToken(
        request.cookies.get(PENDING_GOOGLE_COOKIE)?.value
      );
      if (!pending) {
        throw ApiError.unauthorized(
          "Your Google sign-in session expired. Please continue with Google again."
        );
      }

      const { password } = context.body as CompleteGoogleInput;
      const hashedPassword = await bcrypt.hash(password, 12);

      try {
        await db.$transaction(async (tx) => {
          const existingUser = await tx.user.findFirst({
            where: { email: pending.email },
          });

          if (existingUser) {
            if (existingUser.password_hash) {
              throw ApiError.conflict(
                "This email address is already registered. Please sign in instead."
              );
            }

            if (
              existingUser.status !== "active" ||
              !existingUser.is_active ||
              (existingUser.is_blocked !== null &&
                Number(existingUser.is_blocked) > 0)
            ) {
              throw ApiError.forbidden(
                "Your account has been deactivated or blocked."
              );
            }

            const avatarToSave = existingUser.avatar || pending.avatar;
            await tx.user.update({
              where: { id: existingUser.id },
              data: {
                password_hash: hashedPassword,
                avatar: avatarToSave ? avatarToSave.slice(0, 500) : null,
                email_verified_at: existingUser.email_verified_at || new Date(),
                last_login_at: new Date(),
              },
            });

            const existingProfile = await tx.customer_profiles.findFirst({
              where: { user_id: existingUser.id },
            });
            if (!existingProfile) {
              const userUuid = existingUser.uuid || crypto.randomUUID();
              const referralCode =
                "REF" + userUuid.replace(/-/g, "").slice(0, 8).toUpperCase();
              await tx.customer_profiles.create({
                data: {
                  uuid: crypto.randomUUID(),
                  user_id: existingUser.id,
                  name: existingUser.name.slice(0, 255),
                  email: existingUser.email?.slice(0, 255) ?? null,
                  phone: existingUser.phone?.slice(0, 13) ?? null,
                  profile_image: avatarToSave,
                  is_whatsapp: false,
                  whatsapp_no: null,
                  referral_code: referralCode,
                  is_active: true,
                  status: true,
                },
              });
            }
            return;
          }

          const customerRole = await tx.role.findFirst({
            where: {
              OR: [{ slug: "customer" }, { name: "CUSTOMER" }],
            },
          });
          if (!customerRole) {
            throw ApiError.internal("Customer role is not configured.");
          }

          const userUuid = crypto.randomUUID();
          const displayName = pending.name.slice(0, 150);
          const avatarUrl = pending.avatar ? pending.avatar.slice(0, 500) : null;

          const createdUser = await tx.user.create({
            data: {
              uuid: userUuid,
              name: displayName,
              email: pending.email,
              avatar: avatarUrl,
              password_hash: hashedPassword,
              roleId: customerRole.id,
              status: "active",
              is_active: true,
              email_verified_at: new Date(),
              last_login_at: new Date(),
            },
          });

          const referralCode =
            "REF" + userUuid.replace(/-/g, "").slice(0, 8).toUpperCase();
          await tx.customer_profiles.create({
            data: {
              uuid: crypto.randomUUID(),
              user_id: createdUser.id,
              name: createdUser.name.slice(0, 255),
              email: createdUser.email ? createdUser.email.slice(0, 255) : null,
              phone: null,
              profile_image: pending.avatar,
              is_whatsapp: false,
              whatsapp_no: null,
              referral_code: referralCode,
              is_active: true,
              status: true,
            },
          });
        });
      } catch (error) {
        if (error instanceof ApiError && error.statusCode === 409) {
          return clearPendingGoogleCookie(apiError(error.message, 409));
        }
        const e = error as { code?: string };
        if (e?.code === "P2002") {
          return clearPendingGoogleCookie(
            apiError(
              "This email address is already registered. Please sign in instead.",
              409
            )
          );
        }
        throw error;
      }

      const response = apiCreated(
        {
          email: pending.email,
          callbackUrl: pending.callbackUrl,
        },
        "Account setup completed"
      );
      return clearPendingGoogleCookie(response);
    },
  },
  {
    method: "POST",
    bodySchema: completeGoogleSchema,
  }
);
