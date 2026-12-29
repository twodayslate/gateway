import { Context } from "hono";
import type { Authentication } from "./middleware/authenticate";
import type { CredentialPolicy } from "./keys";

/**
 * Bindings are the environment variables that are set by the Cloudflare Worker.
 */
export type Bindings = {
  [key: string]: unknown;
} & {
  DB: D1Database;
  DELETE_OLD_DATA_BEFORE: string;
  DELETE_OLD_DATA_CRON: string;
  GATEWAY_AUTH_MODE?: string;
  GATEWAY_APPS?: string;
  GATEWAY_SERVICES?: string;
  GATEWAY_KEY_ALIASES?: string;
  APP_ATTEST?: Fetcher;
  APP_ATTEST_AUDIENCE?: string;
};

/**
 * Variables are the environment variables that are set by one of the middleware functions.
 * They are available in the Hono context throughout the request lifecycle.
 */
export type Variables = {
  upstreamMayHaveRun: boolean;
  token: string;
  authentication: Authentication;
  credentialPolicy: CredentialPolicy;
  restrictRedirects: boolean;
};

export type AppContext = Context<{ Bindings: Bindings; Variables: Variables }>;
