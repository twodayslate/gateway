import { Hono } from "hono";
import { TError, ServiceAuthType } from "./types";
import { streamResponse } from "./utils";
import { AppContext, Bindings, Variables } from "./bindings";
import HeaderUtils from "./header_utils";
import analytics from "./middleware/analytics";
import validate from "./middleware/validate";
import cron from "./crons/cron";
import authenticate from "./middleware/authenticate";
import { authRoutes } from "./auth/routes";
import { CacheRequestError, cachedResponse, cacheTTL } from "./request_cache";

export const app = new Hono<{ Bindings: Bindings; Variables: Variables }>();

app.use("*", analytics());
app.route("/_gateway/auth", authRoutes);
// Clients that require caching can check support before sending a proxy request.
app.get("/_gateway/cache", () => new Response(null, {
  status: 204, headers: { "x-gateway-cache-version": "2", "Cache-Control": "no-store" },
}));
app.use("*", async (context, next) => {
  context.set("upstreamMayHaveRun", false);
  await next();
  // Always replace provider/cache headers: only this worker can attest that a
  // request was rejected before any upstream work could have happened.
  context.header("X-Gateway-Dispatch", context.get("upstreamMayHaveRun") ? "upstream" : "not-forwarded");
});
app.use("*", authenticate());
app.use("*", validate());

app.all("*", async (context: AppContext) => {
  let ttl: number | undefined;
  try { ttl = cacheTTL(context.req.raw.headers.get("x-gateway-cache-ttl")); }
  catch (error) {
    if (error instanceof CacheRequestError) return context.json({ error: error.message }, 400);
    throw error;
  }
  const clone = context.req.raw.clone();
  const url = new URL(clone.url);
  const token = context.get("token");

  // Get the x-gateway-* headers
  const xGatewayServiceAuthKey = clone.headers.get("x-gateway-service-auth-key");
  const xGatewayServiceAuthType = clone.headers.get("x-gateway-service-auth-type");
  const xGatewayAuthorizationPrefix = clone.headers.get("x-gateway-service-auth-prefix");

  // Set the host to the proxied service host
  url.host = context.get("credentialPolicy").host;

  // remove all x-gateway-* headers from the request
  const headers = new HeaderUtils(clone.headers).removeGatewayHeaders().get();
  const tokenValue = xGatewayAuthorizationPrefix ? `${xGatewayAuthorizationPrefix} ${token}` : token;

  if (!xGatewayServiceAuthKey) {
    return context.json(<TError>{ error: "x-gateway-service-auth-key is required!" });
  }

  switch (xGatewayServiceAuthType) {
    case ServiceAuthType.HEADER:
      headers.append(xGatewayServiceAuthKey, tokenValue);
      break;
    case ServiceAuthType.QUERY:
      url.searchParams.append(xGatewayServiceAuthKey, tokenValue);
      break;
    default:
      return context.json(<TError>{ error: "x-gateway-service-auth-type should be either of HEADER or QUERY" });
  }

  if (ttl !== undefined) {
    // Cache fills may dispatch upstream; hits are conservatively treated alike.
    context.set("upstreamMayHaveRun", true);
    return cachedResponse(context, new Request(url, {
      method: clone.method, body: clone.body, headers,
      redirect: context.get("restrictRedirects") ? "manual" : "follow",
    }), ttl);
  }

  // Requests without the header retain the ordinary live proxy behavior.
  context.set("upstreamMayHaveRun", true);
  const response = await (fetch as typeof self.fetch)(url, {
    method: clone.method,
    body: clone.body,
    headers: headers,
    redirect: context.get("restrictRedirects") ? "manual" : "follow",
  });

  // If the response is not a stream forward it as it is.
  if (response.headers.get("Content-Type") !== "text/event-stream") {
    // Fetch response headers are immutable. Hono middleware needs an owned copy
    // to overwrite provider claims without altering the streamed response body.
    return new Response(response.body, response);
  }
  // If the response is a stream, forward it as a stream.
  return streamResponse(response.body);
});


app.onError((err: Error, context: AppContext) => {
  return context.json(<TError>{ error: err.message }, 500);
});

export default {
  fetch: app.fetch,
  scheduled: cron,
};
