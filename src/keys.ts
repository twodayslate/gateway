import { Bindings } from "./bindings";

/** Resolves an upstream key without copying encrypted secrets between bindings. */
export function serviceToken(env: Pick<Bindings, "GATEWAY_KEY_ALIASES"> & Record<string, unknown>, key: string, supplied?: string | null): string | undefined {
  if (supplied) return supplied;
  const direct = env[key];
  if (typeof direct === "string" && direct) return direct;

  const aliases: unknown = JSON.parse(env.GATEWAY_KEY_ALIASES ?? "{}");
  if (!aliases || typeof aliases !== "object" || Array.isArray(aliases) ||
    !Object.entries(aliases).every(([name, target]) => /^[A-Z][A-Z0-9_]*$/.test(name) &&
      typeof target === "string" && /^[A-Z][A-Z0-9_]*$/.test(target))) {
    throw new Error("Invalid gateway key aliases");
  }
  if (!Object.hasOwn(aliases, key)) return undefined;
  const target = env[(aliases as Record<string, string>)[key]];
  return typeof target === "string" && target ? target : undefined;
}
