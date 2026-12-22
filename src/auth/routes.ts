import { Hono } from "hono";
import { Bindings, Variables } from "../bindings";
import { readAuthConfig } from "./config";
import { callAppAttest } from "./client";

export const authRoutes = new Hono<{ Bindings: Bindings; Variables: Variables }>();

authRoutes.post("/:operation", async (context) => {
  context.header("Cache-Control", "no-store");
  const operation = context.req.param("operation");
  if (operation !== "challenge" && operation !== "attest") return context.json({ error: "Not found" }, 404);

  let config;
  try { config = readAuthConfig(context.env); }
  catch {
    return context.json({ error: "Invalid gateway authentication configuration", code: "auth_configuration_invalid" }, 503);
  }

  let body: Record<string, unknown>;
  try {
    const text = await context.req.text();
    if (text.length > 64_000) return context.json({ error: "Request too large" }, 413);
    body = JSON.parse(text);
    if (!body || typeof body !== "object" || Array.isArray(body) || typeof body.appId !== "string") throw new Error("Invalid body");
  } catch {
    return context.json({ error: "Invalid authentication request", code: "invalid_request" }, 400);
  }
  if (!Object.hasOwn(config.apps, body.appId as string)) {
    return context.json({ error: "Unregistered app", code: "unknown_app" }, 401);
  }

  try {
    const { status, body: result } = await callAppAttest(context.env, operation, {
      appId: body.appId, keyId: body.keyId,
      ...(operation === "challenge" ? { purpose: body.purpose } : { challenge: body.challenge, attestation: body.attestation }),
    });
    if (result.ok !== true) {
      const buildPolicyId = operation === "attest" && status === 403 && result.code === "build_not_allowed" &&
        typeof result.buildPolicyId === "string" ? result.buildPolicyId : undefined;
      const registered = buildPolicyId !== undefined && typeof result.registered === "boolean" ? result.registered : undefined;
      return context.json({ error: "Authentication rejected", code: result.code, buildPolicyId, registered }, status as 400 | 401 | 403 | 413);
    }
    if (operation === "attest") return context.body(null, 204);
    if (typeof result.challenge !== "string" || typeof result.registered !== "boolean" || typeof result.expiresIn !== "number" ||
      (result.buildPolicyId !== undefined && typeof result.buildPolicyId !== "string") ||
      (result.keyStatus !== undefined && !["unknown", "registered", "revoked"].includes(result.keyStatus as string))) {
      throw new Error("Invalid challenge response");
    }
    return context.json({
      challenge: result.challenge, registered: result.registered, expiresIn: result.expiresIn,
      buildPolicyId: result.buildPolicyId, keyStatus: result.keyStatus,
    });
  } catch {
    return context.json({ error: "Authentication service unavailable", code: "verification_unavailable" }, 503);
  }
});
