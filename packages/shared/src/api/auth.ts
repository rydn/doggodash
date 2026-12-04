import { z } from "zod";
import { dbIdSchema, defineRoutes } from "./common.js";

export const PASSWORD_MIN_LENGTH = 12;
export const PASSWORD_MAX_LENGTH = 256;

/** Session cookie (HttpOnly, SameSite=Strict); the database keeps only sha256(token). */
export const SESSION_COOKIE = "dd_session";

/** Every non-GET /api request carries this header with value "1" (CSRF guard). */
export const CSRF_HEADER = "X-DoggoDash";
export const CSRF_HEADER_VALUE = "1";

export const usernameSchema = z
  .string()
  .regex(/^[A-Za-z0-9._@-]{1,64}$/, "must be 1-64 letters, digits or . _ @ -");

export const newPasswordSchema = z.string().min(PASSWORD_MIN_LENGTH).max(PASSWORD_MAX_LENGTH);

export const authUserSchema = z.object({ id: dbIdSchema, username: z.string() });

export const authStateSchema = z.object({
  setupRequired: z.boolean(),
  authenticated: z.boolean(),
  user: authUserSchema.optional(),
});

export const setupRequestSchema = z.strictObject({
  setupToken: z.string().min(1).max(128),
  username: usernameSchema,
  password: newPasswordSchema,
});

/** Login takes any name (the audit log records a failed one truncated to 64 chars). */
export const loginRequestSchema = z.strictObject({
  username: z.string().min(1).max(256),
  password: z.string().min(1).max(PASSWORD_MAX_LENGTH),
});

export const changePasswordRequestSchema = z.strictObject({
  currentPassword: z.string().min(1).max(PASSWORD_MAX_LENGTH),
  newPassword: newPasswordSchema,
});

export type AuthUser = z.infer<typeof authUserSchema>;
export type AuthState = z.infer<typeof authStateSchema>;
export type SetupRequest = z.infer<typeof setupRequestSchema>;
export type LoginRequest = z.infer<typeof loginRequestSchema>;
export type ChangePasswordRequest = z.infer<typeof changePasswordRequestSchema>;

export const authRoutes = defineRoutes({
  state: { method: "GET", path: "/api/auth/state", public: true, response: authStateSchema },
  /** 204 + session cookie. */
  setup: {
    method: "POST",
    path: "/api/auth/setup",
    public: true,
    body: setupRequestSchema,
    status: 204,
  },
  /** 204 + session cookie, or 401. */
  login: {
    method: "POST",
    path: "/api/auth/login",
    public: true,
    body: loginRequestSchema,
    status: 204,
  },
  logout: { method: "POST", path: "/api/auth/logout", status: 204 },
  /** Revokes every other session of the user. */
  changePassword: {
    method: "POST",
    path: "/api/auth/password",
    body: changePasswordRequestSchema,
    status: 204,
  },
});
