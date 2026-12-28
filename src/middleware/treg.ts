import { MiddlewareHandler } from "hono";
import { AppContext } from "../bindings";

export const TREG_HOST = "treg.to";

/** The team credential grants account access, so expose only authenticated tool calls. */
export default function treg(): MiddlewareHandler {
  return async (context: AppContext, next) => {
    if (context.get("credentialPolicy")?.host !== TREG_HOST) return next();
    const authentication = context.get("authentication");
    if (authentication.result !== "app_attest" && authentication.result !== "developer_key") {
      authentication.mode = "enforce";
      return context.json({ error: "Gateway authentication required", code: authentication.result }, 401);
    }
    const path = decodeURIComponent(new URL(context.req.raw.url).pathname);
    if (!path.startsWith("/call/") || path.length === "/call/".length) {
      return context.json({ error: "Only Treg tool-call routes are available", code: "treg_route_not_allowed" }, 403);
    }
    return next();
  };
}

export function tregHeaders(headers: Headers, token: string, appId: string): void {
  // Use a fixed authentication header; never let a caller move the team token
  // into a URL or another header. Attribution comes from the verified identity.
  headers.set("X-Treg-Token", token);
  headers.set("X-Treg-Org", "gorak");
  headers.set("X-Treg-Meta", `app=${appId}`);
  headers.delete("X-Treg-End-User");
  headers.delete("Authorization");
  headers.delete("Cookie");
  headers.delete("Host");
}
