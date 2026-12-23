import { MiddlewareHandler } from "hono";
import { AppContext } from "../bindings";
import { readAuthConfig, resolveService, serviceHost, AuthMode, AuthConfig } from "../auth/config";
import { attestAudience, callAppAttest } from "../auth/client";
import { requestPayload } from "../auth/payload";

export interface Authentication {
  appId: string | null;
  serviceId: string | null;
  mode: AuthMode;
  result: string;
}

async function verify(context: AppContext, config: AuthConfig, auth: Authentication): Promise<string> {
  const headers = context.req.raw.headers;
  const developerKey = headers.get("x-gateway-developer-key");
  const keyId = headers.get("x-gateway-app-attest-key-id");
  const assertion = headers.get("x-gateway-app-attest-assertion");
  const challenge = headers.get("x-gateway-app-attest-challenge");
  if (developerKey === null && keyId === null && assertion === null && challenge === null) return "missing";

  const app = auth.appId && Object.hasOwn(config.apps, auth.appId) ? config.apps[auth.appId] : undefined;
  if (!app) return "unknown_app";
  if (!auth.serviceId) return "unknown_service";
  if (!app.services.includes(auth.serviceId)) return "service_not_allowed";

  if (developerKey === null && (!keyId || keyId.length > 100 || !assertion || !challenge || challenge.length > 100)) {
    return "invalid_assertion";
  }
  const { body: result } = await callAppAttest(context.env, "verify", {
    appId: auth.appId,
    ...(developerKey !== null ? { developerKey } : {
      keyId, assertion, challenge,
      payload: (await requestPayload(context.req.raw, auth.appId!, challenge!)).toString("utf8"),
    }),
  });
  if (result.ok !== true) return result.code as string;
  const method = developerKey !== null ? "developer_key" : "app_attest";
  if (result.appId !== auth.appId || result.audience !== attestAudience(context.env) || result.method !== method) {
    throw new Error("Invalid verified identity");
  }
  return method;
}

export default function authenticate(): MiddlewareHandler {
  return async (context: AppContext, next) => {
    const auth: Authentication = {
      appId: context.req.header("x-gateway-app-id") ?? context.req.header("x-gateway-bundle-identifier") ?? null,
      serviceId: null, mode: "observe", result: "missing",
    };
    context.set("authentication", auth);
    let config: AuthConfig;
    try {
      config = readAuthConfig(context.env);
    } catch {
      auth.result = "configuration_error";
      return context.json({ error: "Invalid gateway authentication configuration", code: "auth_configuration_invalid" }, 503);
    }
    context.set("restrictRedirects", config.mode === "enforce" ||
      Object.values(config.services).some((service) => service.authMode === "enforce"));
    // Let the existing validation report its missing-host error.
    if (!context.req.header("x-gateway-service-host")) return next();
    try {
      const service = resolveService(context.req.raw, config);
      auth.serviceId = service.id ?? null;
      auth.mode = service.mode;
    } catch {
      auth.result = "invalid_service_route";
      return context.json({ error: "Invalid gateway service route", code: auth.result }, 400);
    }
    try {
      auth.result = await verify(context, config, auth);
    } catch {
      auth.result = "verification_unavailable";
    }

    if (auth.mode === "enforce" && auth.result !== "developer_key" && auth.result !== "app_attest") {
      const status = auth.result === "verification_unavailable" ? 503 :
        auth.result === "build_not_allowed" ? 403 : 401;
      return context.json({ error: "Gateway authentication required", code: auth.result }, status);
    }
    context.set("credentialPolicy", {
      host: serviceHost(context.req.header("x-gateway-service-host")!),
      proxy: context.req.header("x-gateway-service-proxy") ?? null,
      service: auth.serviceId ? config.services[auth.serviceId] : undefined,
      services: Object.values(config.services),
      authorized: auth.result === "developer_key" || auth.result === "app_attest",
    });
    return next();
  };
}
