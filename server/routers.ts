import { BLOCK_SIZE } from "../shared/capture-session";
import { COOKIE_NAME } from "../shared/const.js";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { feedbackVoteValues } from "../shared/workflow";
import { getSessionCookieOptions } from "./_core/cookies";
import { sendSignerInvitation } from "./invitation-mail";
import {
  acceptSignerInvitation,
  createSignerInvitation,
  revokeSignerInvitation,
  deleteSignerSession,
  getSignerFromSessionToken,
  signInSigner,
} from "./signer-service";
import { extractBearerToken } from "./signer-security";
import {
  createTranslationJob,
  getLatestTranslationJob,
} from "./translation-service";
import {
  recordFeedbackVote,
  recordQualitativeRating,
} from "./feedback-service";
import {
  getCaptureSession,
  getNextPromptForSigner,
  getNextPromptsForSigner,
  getSignerProgress,
  skipPrompt,
  startCaptureSession,
} from "./session-service";
import {
  CONSENT_SCOPES,
  CURRENT_CONSENT_VERSION,
  DeletionPendingError,
  getCurrentConsent,
  grantConsent,
  isConsentCurrent,
  parseScopes,
  requireCurrentConsent,
  withdrawConsent,
} from "./consent-service";
import { getPendingDeletion } from "./data-deletion-service";
import { systemRouter } from "./_core/systemRouter";
import { publicProcedure, router } from "./_core/trpc";
import { getWorkflowConfig } from "./workflow-config";

/** Resolves the signer behind a Bearer token, or null when unauthenticated. */
async function signerFromContext(ctx: {
  req: { headers: Record<string, unknown> };
}) {
  const token = extractBearerToken(
    ctx.req.headers.authorization as string | undefined,
  );
  return token ? getSignerFromSessionToken(token) : null;
}

export const appRouter = router({
  // if you need to use socket.io, read and register route in server/_core/index.ts, all api should start with '/api/' so that the gateway can route correctly
  system: systemRouter,
  auth: router({
    me: publicProcedure.query((opts) => opts.ctx.user),
    logout: publicProcedure.mutation(({ ctx }) => {
      const cookieOptions = getSessionCookieOptions(ctx.req);
      ctx.res.clearCookie(COOKIE_NAME, { ...cookieOptions, maxAge: -1 });
      return {
        success: true,
      } as const;
    }),
  }),
  workflow: router({
    getConfig: publicProcedure.query(() => getWorkflowConfig()),
  }),
  signer: router({
    me: publicProcedure.query(async ({ ctx }) => {
      const token = extractBearerToken(ctx.req.headers.authorization);
      return token ? getSignerFromSessionToken(token) : null;
    }),
    signIn: publicProcedure
      .input(
        z.object({
          email: z.string().email().max(320),
          password: z.string().min(1).max(256),
        }),
      )
      .mutation(async ({ input }) => {
        try {
          return await signInSigner(input);
        } catch {
          throw new TRPCError({
            code: "UNAUTHORIZED",
            message: "Email or password is incorrect.",
          });
        }
      }),
    acceptInvitation: publicProcedure
      .input(
        z.object({
          token: z.string().min(20).max(256),
          password: z.string().min(12).max(128),
        }),
      )
      .mutation(async ({ input }) => {
        try {
          return await acceptSignerInvitation(input);
        } catch (error) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message:
              error instanceof Error
                ? error.message
                : "The invitation could not be accepted.",
          });
        }
      }),
    signOut: publicProcedure.mutation(async ({ ctx }) => {
      const token = extractBearerToken(ctx.req.headers.authorization);
      if (token) await deleteSignerSession(token);
      return { success: true } as const;
    }),
  }),
  internalAdmin: router({
    inviteSigner: publicProcedure
      .input(
        z.object({
          email: z.string().email().max(320),
          displayName: z.string().trim().max(160).optional(),
        }),
      )
      .mutation(async ({ ctx, input }) => {
        const suppliedKey = ctx.req.headers["x-internal-admin-key"];
        const expectedKey = process.env.INTERNAL_ADMIN_KEY;
        if (!expectedKey || suppliedKey !== expectedKey) {
          throw new TRPCError({
            code: "FORBIDDEN",
            message: "Internal administrator authorization is required.",
          });
        }
        const invitation = await createSignerInvitation(input);
        try {
          await sendSignerInvitation({
            email: invitation.signer.email,
            displayName: invitation.signer.displayName,
            token: invitation.token,
            expiresAt: invitation.expiresAt,
          });
        } catch (error) {
          // The token is shown once and never stored, so an invitation whose
          // email never arrived is unusable and unresendable. Remove it rather
          // than leaving an orphan that also invalidated the previous one.
          await revokeSignerInvitation(invitation.invitationId).catch(
            () => undefined,
          );
          throw new TRPCError({
            code: "INTERNAL_SERVER_ERROR",
            message:
              "The invitation could not be delivered and has been withdrawn. " +
              "No invitation is outstanding for this address; check the mail configuration and try again. " +
              (error instanceof Error ? error.message : ""),
          });
        }
        return {
          signer: invitation.signer,
          expiresAt: invitation.expiresAt,
          status: "sent" as const,
        };
      }),
  }),
  consent: router({
    status: publicProcedure.query(async ({ ctx }) => {
      const signer = await signerFromContext(ctx);
      if (!signer) {
        return {
          granted: false,
          consentVersion: CURRENT_CONSENT_VERSION,
          scopes: [] as string[],
          deletionPending: false,
        };
      }
      const record = await getCurrentConsent(signer.id);
      return {
        granted: isConsentCurrent(record),
        consentVersion: CURRENT_CONSENT_VERSION,
        scopes: record ? parseScopes(record.scopes) : ([] as string[]),
        /** True while a withdrawal's deletion is still owed and being retried. */
        deletionPending: (await getPendingDeletion(signer.id)) !== null,
      };
    }),
    grant: publicProcedure
      .input(
        z.object({
          consentVersion: z.string().max(32),
          scopes: z.array(z.enum(CONSENT_SCOPES)).min(1),
        }),
      )
      .mutation(async ({ ctx, input }) => {
        const signer = await signerFromContext(ctx);
        if (!signer) {
          throw new TRPCError({
            code: "UNAUTHORIZED",
            message: "Sign in before granting consent.",
          });
        }
        try {
          return await grantConsent({ signerId: signer.id, ...input });
        } catch (error) {
          if (error instanceof DeletionPendingError) {
            throw new TRPCError({ code: "PRECONDITION_FAILED", message: error.message });
          }
          throw error;
        }
      }),
    withdraw: publicProcedure.mutation(async ({ ctx }) => {
      const signer = await signerFromContext(ctx);
      if (!signer) {
        throw new TRPCError({
          code: "UNAUTHORIZED",
          message: "Sign in before withdrawing consent.",
        });
      }
      // Records the withdrawal, then deletes the signer's research data. A
      // storage fault leaves the deletion pending and retried, never skipped;
      // the result says which, and calling this again retries it.
      return withdrawConsent(signer.id);
    }),
  }),
  capture: router({
    nextPrompt: publicProcedure.query(async ({ ctx }) => {
      const signer = await signerFromContext(ctx);
      if (!signer) {
        throw new TRPCError({
          code: "UNAUTHORIZED",
          message: "Sign in to collect samples.",
        });
      }
      return getNextPromptForSigner(signer.id);
    }),
    /**
     * A whole block for session mode, so the next sentence can appear the
     * instant the last one ends rather than after a round trip the signer
     * would stand through.
     */
    block: publicProcedure
      .input(
        z
          .object({
            size: z.number().int().min(1).max(BLOCK_SIZE).optional(),
            /** Named explicitly when re-recording sentences already captured. */
            promptIds: z
              .array(z.string().min(1).max(16))
              .max(BLOCK_SIZE)
              .optional(),
          })
          .optional(),
      )
      .query(async ({ ctx, input }) => {
        const signer = await signerFromContext(ctx);
        if (!signer) {
          throw new TRPCError({
            code: "UNAUTHORIZED",
            message: "Sign in to collect samples.",
          });
        }
        return getNextPromptsForSigner(
          signer.id,
          input?.size ?? BLOCK_SIZE,
          input?.promptIds,
        );
      }),
    progress: publicProcedure.query(async ({ ctx }) => {
      const signer = await signerFromContext(ctx);
      if (!signer) {
        throw new TRPCError({
          code: "UNAUTHORIZED",
          message: "Sign in to view progress.",
        });
      }
      return getSignerProgress(signer.id);
    }),
    startSession: publicProcedure
      .input(z.object({ promptId: z.string().min(1).max(16) }))
      .mutation(async ({ ctx, input }) => {
        const signer = await signerFromContext(ctx);
        if (!signer) {
          throw new TRPCError({
            code: "UNAUTHORIZED",
            message: "Sign in before capturing.",
          });
        }
        try {
          await requireCurrentConsent(signer.id);
        } catch {
          throw new TRPCError({
            code: "FORBIDDEN",
            message: "Research consent is required before capture.",
          });
        }
        return startCaptureSession({
          signerId: signer.id,
          promptId: input.promptId,
        });
      }),
    skipPrompt: publicProcedure
      .input(
        z.object({
          promptId: z.string().min(1).max(16),
          reason: z.string().trim().max(256),
        }),
      )
      .mutation(async ({ ctx, input }) => {
        const signer = await signerFromContext(ctx);
        if (!signer) {
          throw new TRPCError({
            code: "UNAUTHORIZED",
            message: "Sign in before skipping.",
          });
        }
        // A skip is a research row too; it is not collected without consent.
        try {
          await requireCurrentConsent(signer.id);
        } catch {
          throw new TRPCError({
            code: "FORBIDDEN",
            message: "Research consent is required before capture.",
          });
        }
        return skipPrompt({ signerId: signer.id, ...input });
      }),
    session: publicProcedure
      .input(z.object({ sessionId: z.string().min(1).max(64) }))
      .query(async ({ ctx, input }) => {
        const signer = await signerFromContext(ctx);
        if (!signer) {
          throw new TRPCError({
            code: "UNAUTHORIZED",
            message: "Sign in to read a session.",
          });
        }
        const session = await getCaptureSession(input.sessionId);
        if (!session || session.signerId !== signer.id) {
          throw new TRPCError({
            code: "FORBIDDEN",
            message: "This session belongs to another signer.",
          });
        }
        return session;
      }),
  }),
  translation: router({
    request: publicProcedure
      .input(
        z.object({
          sessionId: z.string().min(1).max(64),
          frameCount: z.number().int().min(1),
        }),
      )
      .mutation(async ({ ctx, input }) => {
        const signer = await signerFromContext(ctx);
        if (!signer) {
          throw new TRPCError({
            code: "UNAUTHORIZED",
            message: "Sign in before translating.",
          });
        }
        const session = await getCaptureSession(input.sessionId);
        if (!session || session.signerId !== signer.id) {
          throw new TRPCError({
            code: "FORBIDDEN",
            message: "This session belongs to another signer.",
          });
        }
        return createTranslationJob(input);
      }),
    next: publicProcedure
      .input(z.object({ sessionId: z.string().min(1).max(64) }))
      .query(async ({ ctx, input }) => {
        const signer = await signerFromContext(ctx);
        if (!signer) {
          throw new TRPCError({
            code: "UNAUTHORIZED",
            message: "Sign in to read a translation.",
          });
        }
        const session = await getCaptureSession(input.sessionId);
        if (!session || session.signerId !== signer.id) {
          throw new TRPCError({
            code: "FORBIDDEN",
            message: "This session belongs to another signer.",
          });
        }
        return getLatestTranslationJob(input.sessionId);
      }),
  }),
  feedback: router({
    submit: publicProcedure
      .input(
        z.object({
          translationJobId: z.string().min(1).max(64),
          vote: z.enum(feedbackVoteValues),
          note: z.string().trim().max(280).optional(),
        }),
      )
      .mutation(async ({ ctx, input }) => {
        const signer = await signerFromContext(ctx);
        try {
          return await recordFeedbackVote({
            ...input,
            signerId: signer?.id ?? null,
          });
        } catch (error) {
          throw new TRPCError({
            code: "SERVICE_UNAVAILABLE",
            message:
              error instanceof Error
                ? error.message
                : "Feedback could not be recorded.",
          });
        }
      }),
    rate: publicProcedure
      .input(
        z.object({
          translationJobId: z.string().min(1).max(64),
          naturalness: z.number().int().min(1).max(5),
          grammaticality: z.number().int().min(1).max(5),
          usefulness: z.number().int().min(1).max(5),
        }),
      )
      .mutation(async ({ ctx, input }) => {
        const signer = await signerFromContext(ctx);
        try {
          return await recordQualitativeRating({
            ...input,
            signerId: signer?.id ?? null,
          });
        } catch (error) {
          throw new TRPCError({
            code: "SERVICE_UNAVAILABLE",
            message:
              error instanceof Error
                ? error.message
                : "Ratings could not be recorded.",
          });
        }
      }),
  }),
});

export type AppRouter = typeof appRouter;
