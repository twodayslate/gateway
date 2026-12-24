import { Bindings } from "../bindings";
import { CacheValidation, readCacheValidation } from "../cache_validation";

export type AuthMode = "observe" | "enforce";

export interface GatewayApp {
  services: string[];
}

export interface GatewayService {
  host: string;
  pathPrefix?: string;
  authMode?: AuthMode;
  cacheValidation?: CacheValidation;
}

export interface AuthConfig {
  mode: AuthMode;
  apps: Record<string, GatewayApp>;
  services: Record<string, GatewayService>;
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parse(value: string | null | undefined): Record<string, unknown> {
  const result: unknown = value ? JSON.parse(value) : {};
  if (!object(result)) throw new Error("Expected a JSON object");
  return Object.assign(Object.create(null), result);
}

function strings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string" && item.length > 0);
}

export function serviceHost(value: string): string {
  const url = new URL(`https://${value}`);
  if (!value || url.username || url.password || url.pathname !== "/" || url.search || url.hash || /[\\/\s]/.test(value)) {
    throw new Error("Invalid service host");
  }
  url.hostname = url.hostname.replace(/\.$/, "");
  return url.host;
}

export function readAuthConfig(env: Bindings): AuthConfig {
  const mode = env.GATEWAY_AUTH_MODE ?? "observe";
  if (mode !== "observe" && mode !== "enforce") throw new Error("Invalid GATEWAY_AUTH_MODE");

  const services = parse(env.GATEWAY_SERVICES);
  const routes = new Set<string>();
  for (const [id, service] of Object.entries(services)) {
    if (!id || !object(service) || typeof service.host !== "string") throw new Error("Invalid gateway service");
    service.host = serviceHost(service.host);
    service.cacheValidation = readCacheValidation(service.cacheValidation);
    if (service.authMode !== undefined && service.authMode !== "observe" && service.authMode !== "enforce") {
      throw new Error("Invalid service authMode");
    }
    if (service.pathPrefix !== undefined &&
      (typeof service.pathPrefix !== "string" || !service.pathPrefix.startsWith("/") || /[?#%\\]/.test(service.pathPrefix) ||
        service.pathPrefix.split("/").some((part) => part === "." || part === ".."))) {
      throw new Error("Invalid service pathPrefix");
    }
    const route = service.host + ((service.pathPrefix as string | undefined) ?? "/").replace(/\/$/, "");
    if (routes.has(route)) throw new Error("Duplicate gateway service route");
    routes.add(route);
  }

  const apps = parse(env.GATEWAY_APPS);
  for (const [id, app] of Object.entries(apps)) {
    if (!/^[a-zA-Z0-9._-]+$/.test(id) || !object(app) || !strings(app.services) ||
      !app.services.every((service) => Object.hasOwn(services, service))) {
      throw new Error("Invalid gateway app");
    }
  }

  return { mode, apps, services } as AuthConfig;
}

export function resolveService(request: Request, config: AuthConfig): { id?: string; mode: AuthMode } {
  const host = serviceHost(request.headers.get("x-gateway-service-host") ?? "");
  const hostMatches = Object.entries(config.services).filter(([, service]) => service.host === host);
  if (!hostMatches.length) return { mode: config.mode };
  // Decode once for routing; reject ambiguous encodings instead of assigning a weaker policy.
  let path: string;
  try {
    path = decodeURIComponent(new URL(request.url).pathname);
    if (path.includes("%") || path.includes("\\") || path.split("/").some((part) => part === "." || part === "..")) {
      throw new Error("Ambiguous service path");
    }
  } catch {
    if (config.mode === "enforce" || hostMatches.some(([, service]) => service.authMode === "enforce")) {
      throw new Error("Ambiguous service path");
    }
    return { mode: "observe" };
  }
  const matches = hostMatches.filter(([, service]) => {
    const prefix = (service.pathPrefix ?? "/").replace(/\/$/, "");
    return host === service.host && (path === prefix || path.startsWith(`${prefix}/`));
  });
  matches.sort((a, b) => (b[1].pathPrefix?.length ?? 1) - (a[1].pathPrefix?.length ?? 1));
  return {
    id: matches[0]?.[0],
    // A broad enforced rule cannot be weakened by a more specific observation rule.
    mode: config.mode === "enforce" || matches.some(([, service]) => service.authMode === "enforce") ? "enforce" : "observe",
  };
}
