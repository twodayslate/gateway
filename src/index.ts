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
import { CACHE_ROUTE, netutilsCache } from "./netutils_cache";

export const app = new Hono<{ Bindings: Bindings; Variables: Variables }>();

app.use("*", analytics());
app.route("/_gateway/auth", authRoutes);
// The app checks this before making a free request. An older gateway must never
// silently forward a cache-intended request to a paid provider.
app.get("/_gateway/netutils-cache/v1", () => new Response(null, {
  status: 204, headers: { "x-netutils-cache-protocol": "1", "Cache-Control": "no-store" },
}));
app.use("*", authenticate());
app.use("*", validate());
app.all(CACHE_ROUTE, netutilsCache);
app.all("/_gateway/netutils-cache/*", (context) => context.json({ error: "Unsupported cache protocol" }, 400));

app.all("*", async (context: AppContext) => {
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

  // Make the request to the designated service
  // Select the Worker overload when Node crypto's types also declare global fetch.
  const response = await (fetch as typeof self.fetch)(url, {
    method: clone.method,
    body: clone.body,
    headers: headers,
    redirect: context.get("restrictRedirects") ? "manual" : "follow",
  });

  // If the response is not a stream forward it as it is.
  if (response.headers.get("Content-Type") !== "text/event-stream") {
    return response;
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
