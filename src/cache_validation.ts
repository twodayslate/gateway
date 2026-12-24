/** Declarative response rules supplied by server configuration, never request headers. */
export interface CacheValidation {
  format: "json" | "base64";
  rejectJsonFields?: string[];
  /** Optional base64-encoded magic bytes required at the start of decoded data. */
  decodedPrefix?: string;
}

function base64(value: string): boolean {
  return value.length > 0 && value.length % 4 === 0 && /^[A-Za-z0-9+/]*={0,2}$/.test(value);
}

export function readCacheValidation(value: unknown): CacheValidation | undefined {
  if (value === undefined) return;
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid cacheValidation");
  const policy = value as Record<string, unknown>;
  if (!Object.keys(policy).every((key) => ["format", "rejectJsonFields", "decodedPrefix"].includes(key)) ||
    !["json", "base64"].includes(policy.format as string) ||
    (policy.rejectJsonFields !== undefined && (!Array.isArray(policy.rejectJsonFields) || policy.rejectJsonFields.length > 32 ||
      !policy.rejectJsonFields.every((field) => typeof field === "string" && field.length > 0 && field.length <= 128))) ||
    (policy.decodedPrefix !== undefined && (policy.format !== "base64" || typeof policy.decodedPrefix !== "string" ||
      policy.decodedPrefix.length > 256 || !base64(policy.decodedPrefix)))) {
    throw new Error("Invalid cacheValidation");
  }
  return policy as unknown as CacheValidation;
}

/** Called only for a new upstream body, before its snapshot is committed. */
export function validateCacheBody(body: Uint8Array, policy: CacheValidation | undefined): void {
  if (!policy) return;
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(body).trim();
  let json: unknown;
  try { json = JSON.parse(text); }
  catch { if (policy.format === "json") throw new Error("Cache body is not JSON"); }
  if (json && typeof json === "object" && !Array.isArray(json)) {
    for (const field of policy.rejectJsonFields ?? []) {
      if (Object.hasOwn(json, field)) {
        const value = (json as Record<string, unknown>)[field];
        if (value !== null && value !== false) throw new Error("Cache body contains an error field");
      }
    }
  }
  if (policy.format === "base64") {
    // Accept ordinary base64 and standard data URLs, independently of MIME headers.
    const encoded = text.startsWith("data:") ? text.replace(/^data:[^,]*;base64,/, "") : text;
    if (!base64(encoded)) throw new Error("Cache body is not base64");
    const decoded = atob(encoded);
    if (policy.decodedPrefix && !decoded.startsWith(atob(policy.decodedPrefix))) {
      throw new Error("Cache body has an unexpected prefix");
    }
  }
}
