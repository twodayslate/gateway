import type { Bindings } from "../bindings";

interface ServiceResponse {
  status: number;
  body: Record<string, unknown>;
}

const failureCodes = new Set([
  "missing", "unknown_app", "audience_not_allowed", "invalid_request", "invalid_developer_key",
  "invalid_assertion", "unknown_key", "invalid_challenge", "invalid_counter", "invalid_attestation", "build_not_allowed",
]);

export function attestAudience(env: Bindings): string {
  const audience = env.APP_ATTEST_AUDIENCE ?? "gateway";
  if (!/^[a-zA-Z0-9._-]+$/.test(audience)) throw new Error("Invalid App Attest audience");
  return audience;
}

export async function callAppAttest(
  env: Bindings, operation: "challenge" | "attest" | "verify", body: Record<string, unknown>,
): Promise<ServiceResponse> {
  if (!env.APP_ATTEST) throw new Error("Missing APP_ATTEST service binding");
  const response = await env.APP_ATTEST.fetch(`https://app-attest/v1/${operation}`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    // The audience is trusted caller configuration; never accept it from the client.
    body: JSON.stringify({ ...body, audience: attestAudience(env) }),
  });
  const result: unknown = await response.json();
  if (!result || typeof result !== "object" || Array.isArray(result)) throw new Error("Invalid App Attest response");
  const data = result as Record<string, unknown>;
  if (response.status >= 500 || (response.ok ? data.ok !== true :
    data.ok !== false || typeof data.code !== "string" || !failureCodes.has(data.code))) {
    throw new Error("App Attest unavailable");
  }
  return { status: response.status, body: data };
}
