import { MiddlewareHandler } from "hono";
import { ServiceType, TError } from "../types";
import { toEnvKey } from "../utils";
import { AppContext } from "../bindings";
import { CredentialAuthorizationError, serviceToken } from "../keys";

function validate(): MiddlewareHandler {
  return async (context: AppContext, next) => {
    const headers = context.req.raw.headers;
    const xGatewayServiceHost = headers.get("x-gateway-service-host");
    const xGatewayServiceType = ServiceType.parse(headers.get("x-gateway-service-type"));
    const xGatewayServiceProxy = headers.get("x-gateway-service-proxy");
    const xGatewayServiceToken = headers.get("x-gateway-service-token");

    if (!xGatewayServiceHost) {
      return context.json(<TError>{ error: "x-gateway-service-host header is required." }, 400);
    }

    if (xGatewayServiceType === "DIRECT" && xGatewayServiceProxy) {
      return context.json(<TError>{ error: "x-gateway-service-proxy header is not allowed for direct service type." }, 400);
    }

    if (xGatewayServiceType === "GATEWAY" && !xGatewayServiceProxy) {
      return context.json(<TError>{ error: "x-gateway-service-proxy header is required." }, 400);
    }

    // If the service token is not provided in the request headers, try to get it from the environment variables.
    // The environment variable name is the service host name in uppercase with all non-alphanumeric characters replaced with "_".
    const policy = context.get("credentialPolicy");
    const apiKey = toEnvKey(policy.host, xGatewayServiceProxy);
    let token: string | undefined;
    try {
      token = serviceToken(context.env, apiKey, xGatewayServiceToken, policy);
    } catch (error) {
      if (error instanceof CredentialAuthorizationError) {
        return context.json({ error: "Gateway service authorization required", code: "service_not_authorized" }, 401);
      }
      return context.json(<TError>{ error: "Invalid gateway key alias configuration." }, 503);
    }

    if (!token) {
      return context.json(
        <TError>{
          error: "Cannot find API key for proxied service! Either provide it in the request headers or set it as an environment variable.",
        },
        400,
      );
    }

    context.set("token", token);

    return next();
  };
}

export default validate;
