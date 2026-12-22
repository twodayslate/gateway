import { createHash } from "node:crypto";

// Keep this list and the newline format in sync with GatewayRequestPayload.swift.
export const signedHeaders = [
  "x-gateway-service-host",
  "x-gateway-service-type",
  "x-gateway-service-proxy",
  "x-gateway-service-auth-key",
  "x-gateway-service-auth-type",
  "x-gateway-service-auth-prefix",
  "x-gateway-service-token",
  "x-gateway-service-id",
  "x-gateway-bundle-identifier",
  "content-type",
] as const;

export async function requestPayload(request: Request, appId: string, challenge: string): Promise<Buffer> {
  const url = new URL(request.url);
  const bodyHash = createHash("sha256").update(Buffer.from(await request.clone().arrayBuffer())).digest("hex");
  return Buffer.from([
    "gateway-v1", appId, challenge, request.method.toUpperCase(), url.pathname + url.search,
    ...signedHeaders.map((header) => request.headers.get(header)?.trim() ?? ""), bodyHash,
  ].join("\n"), "utf8");
}
