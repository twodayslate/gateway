import type { Bindings } from "./bindings";
import type { GatewayService } from "./auth/config";
import { toEnvKey } from "./utils";

/** Trusted routing and authorization established by the authentication middleware. */
export interface CredentialPolicy {
  host: string;
  proxy: string | null;
  service?: GatewayService;
  services: readonly GatewayService[];
  authorized: boolean;
}

export class CredentialAuthorizationError extends Error {}

/** Resolves an upstream key without copying encrypted secrets between bindings. */
export function serviceToken(env: Pick<Bindings, "GATEWAY_KEY_ALIASES"> & Record<string, unknown>, key: string, supplied: string | null | undefined, policy: CredentialPolicy): string | undefined {
  if (supplied) return supplied;

  const aliases: unknown = JSON.parse(env.GATEWAY_KEY_ALIASES ?? "{}");
  if (!aliases || typeof aliases !== "object" || Array.isArray(aliases) ||
    !Object.entries(aliases).every(([name, target]) => /^[A-Z][A-Z0-9_]*$/.test(name) &&
      typeof target === "string" && /^[A-Z][A-Z0-9_]*$/.test(target))) {
    throw new Error("Invalid gateway key aliases");
  }
  const aliased = Object.hasOwn(aliases, key);
  const matched = policy.service?.host === policy.host &&
    toEnvKey(policy.service.host, policy.proxy) === key;
  const registered = policy.services.some((service) =>
    toEnvKey(service.host) === key || toEnvKey(service.host, policy.proxy) === key);
  // Binding-name normalization is not a service identity. Registered credentials
  // must stay on their matched route, and aliases additionally require verification.
  if ((registered && !matched) || (matched && policy.service?.authMode === "enforce" && !policy.authorized) ||
    (aliased && (!matched || !policy.authorized))) {
    throw new CredentialAuthorizationError("Gateway service authorization required");
  }

  const direct = env[key];
  if (typeof direct === "string" && direct) return direct;
  if (!aliased) return undefined;
  const target = env[(aliases as Record<string, string>)[key]];
  return typeof target === "string" && target ? target : undefined;
}
