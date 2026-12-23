export const CACHE_TTL_SECONDS = 7 * 24 * 60 * 60;
export const CACHE_TARGETS = [
  "https://zac.gorak.us/", "https://zac.gorak.us/ios",
  "https://google.com/", "https://apple.com/", "https://amazon.com/",
];

export function cacheTarget(value: string): URL | undefined {
  try {
    const url = new URL(value);
    if (url.username || url.password || url.search || url.hash || !CACHE_TARGETS.includes(url.href)) return;
    return url;
  } catch { return; }
}

type Lookup = { host: string; path: string; parameters: Record<string, unknown>; post?: boolean; address?: "ip" | "ipAddress" };

// Free requests carry only a target and tool. All upstream arguments are owned by
// the server, so a different body, query, or resolved address cannot cause a refill.
export function cachedLookup(tool: string, target: URL): Lookup | undefined {
  const domain = target.hostname;
  const base = (subdomain: string, parameters: Record<string, unknown>, path = "/api/v1", post = false): Lookup => ({
    host: `${subdomain}.whoisxmlapi.com`, path, parameters, post,
  });
  const json = { outputFormat: "JSON" };
  switch (tool) {
    case "1": return base("www", { domainName: domain, ...json, da: "2", ip: "1" }, "/whoisserver/WhoisService");
    case "26": return base("www", { domainName: domain, ...json, type: "_all" }, "/whoisserver/DNSService");
    case "20": return base("domain-reputation", { domainName: domain, ...json, da: "2", ip: "1" });
    case "29": return base("website-contacts", { domainName: domain, ...json });
    case "21": return base("website-categorization", { url: domain, ...json }, "/api/v3");
    case "8": return base("ip-geolocation", { domain });
    case "webRisk": return { host: "webrisk.googleapis.com", path: "/v1/uris:search", parameters: {
      uri: target.href, threatTypes: ["MALWARE", "UNWANTED_SOFTWARE", "SOCIAL_ENGINEERING"],
    } };
    case "whoisxml-domain-availability": return base("domain-availability", { ...json, domainName: domain, mode: "DNS_AND_WHOIS", credits: "WHOIS" });
    case "whoisxml-reverse-ip": return { ...base("reverse-ip", json), address: "ip" };
    case "whoisxml-reverse-mx": return base("reverse-mx", { ...json, mx: domain });
    case "whoisxml-reverse-ns": return base("reverse-ns", { ...json, ns: domain });
    case "whoisxml-reverse-dns": return base("reverse-dns", { ...json, recordType: "soa", terms: [{ field: "domain", term: domain }] }, "/api/v1", true);
    case "whoisxml-reverse-whois": return base("reverse-whois", { basicSearchTerms: { include: [domain] }, searchType: "current", mode: "purchase", responseFormat: "json" }, "/api/v2", true);
    case "whoisxml-subdomains": return base("subdomains", { ...json, domainName: domain });
    case "whoisxml-domains-subdomains-discovery": return base("domains-subdomains-discovery", { ...json, domains: { include: [domain] }, subdomains: { include: ["*"] } }, "/api/v2", true);
    case "whoisxml-ip-netblocks": return { ...base("ip-netblocks", json, "/api/v2"), address: "ip" };
    case "whoisxml-ssl-certificates": return base("ssl-certificates", { ...json, domainName: domain, withChain: 1 });
    case "whoisxml-threat-intelligence": return base("threat-intelligence", { ...json, ioc: domain, size: 100 });
    case "whoisxml-website-screenshot": return base("website-screenshot", { url: target.href, credits: "DRS", imageOutputFormat: "base64", errorsOutputFormat: "JSON", type: "png" });
    case "whoisxml-domain-info": return base("domain-info", { ...json, domainName: domain });
    case "whoisxml-vpn-proxy-detection": return { ...base("vpn-proxy-detection", json), address: "ipAddress" };
    case "whoisxml-techrecon": return base("techrecon", {}, `/api/v1/domain/${domain}`);
    case "whoisxml-bulk-registration-risk": return base("bulk-registration-risk", { ...json, domainName: domain }, "/api/v1/checkDomain");
  }
}

export async function cacheUpstreamRequest(lookup: Lookup, target: URL, token: string): Promise<Request> {
  const parameters = { ...lookup.parameters };
  if (lookup.address) {
    // Resolve only on refill, on the server, rather than trusting an address from a caller.
    const resolver = new URL("https://cloudflare-dns.com/dns-query");
    resolver.search = new URLSearchParams({ name: target.hostname, type: "A" }).toString();
    const answer = await (fetch as typeof self.fetch)(resolver, { headers: { Accept: "application/dns-json" }, signal: AbortSignal.timeout(10_000) });
    if (!answer.ok) throw new Error("DNS unavailable");
    const dns = await answer.json<{ Answer?: { type: number; data: string }[] }>();
    const address = dns.Answer?.find((item) => item.type === 1 && /^(\d{1,3}\.){3}\d{1,3}$/.test(item.data))?.data;
    if (!address) throw new Error("No IPv4 address");
    parameters[lookup.address] = address;
  }
  const url = new URL(`https://${lookup.host}${lookup.path}`);
  url.searchParams.set(lookup.host === "webrisk.googleapis.com" ? "key" : "apiKey", token);
  if (!lookup.post) {
    for (const [key, value] of Object.entries(parameters)) {
      for (const item of Array.isArray(value) ? value : [value]) url.searchParams.append(key, String(item));
    }
  }
  return new Request(url, {
    method: lookup.post ? "POST" : "GET", body: lookup.post ? JSON.stringify(parameters) : undefined,
    headers: { Accept: "application/json", ...(lookup.post ? { "Content-Type": "application/json" } : {}) },
    redirect: "manual", signal: AbortSignal.timeout(90_000),
  });
}
