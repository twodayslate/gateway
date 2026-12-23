import { CredentialAuthorizationError, CredentialPolicy, serviceToken } from "../src/keys";

const env = {
  SHARED_API_KEY: "shared-fixture-key",
  GATEWAY_KEY_ALIASES: '{"EXAMPLE_COM_API_KEY":"SHARED_API_KEY"}',
};
const service = { host: "example.com", authMode: "enforce" as const };
const policy: CredentialPolicy = {
  host: service.host, proxy: null, service, services: [service], authorized: true,
};

test("an explicitly configured alias reuses the existing secret binding", () => {
  expect(serviceToken(env, "EXAMPLE_COM_API_KEY", null, policy)).toBe("shared-fixture-key");
  expect(serviceToken(env, "OTHER_COM_API_KEY", null, policy)).toBeUndefined();
});

test("personal keys override host secrets, which override aliases", () => {
  const configured = { ...env, EXAMPLE_COM_API_KEY: "host-fixture-key" };
  expect(serviceToken(configured, "EXAMPLE_COM_API_KEY", null, policy)).toBe("host-fixture-key");
  expect(serviceToken(configured, "EXAMPLE_COM_API_KEY", "personal-fixture-key", policy)).toBe("personal-fixture-key");
});

test("aliases and their host-specific overrides require an authorized matching service", () => {
  const deniedPolicies = [
    { ...policy, authorized: false },
    { ...policy, service: undefined },
    { ...policy, host: "other.example" },
    { ...policy, service: { host: "other.example" } },
  ];
  for (const denied of deniedPolicies) {
    for (const bindings of [env, { ...env, EXAMPLE_COM_API_KEY: "host-fixture-key" }]) {
      expect(() => serviceToken(bindings, "EXAMPLE_COM_API_KEY", null, denied)).toThrow(CredentialAuthorizationError);
    }
  }
});

test("registered direct credentials stay on a matched route", () => {
  const bindings = { EXAMPLE_COM_API_KEY: "host-fixture-key" };
  expect(() => serviceToken(bindings, "EXAMPLE_COM_API_KEY", null, { ...policy, service: undefined }))
    .toThrow(CredentialAuthorizationError);
  expect(() => serviceToken(bindings, "EXAMPLE_COM_API_KEY", null, { ...policy, host: "other.example" }))
    .toThrow(CredentialAuthorizationError);
  expect(() => serviceToken(bindings, "EXAMPLE_COM_API_KEY", null, { ...policy, authorized: false }))
    .toThrow(CredentialAuthorizationError);
  expect(serviceToken(bindings, "EXAMPLE_COM_API_KEY", null, policy)).toBe("host-fixture-key");
});

test("unrelated observation services retain direct keys and personal keys do not use hosted bindings", () => {
  const legacy = { ...policy, services: [], service: undefined, authorized: false };
  expect(serviceToken({ EXAMPLE_COM_API_KEY: "legacy-fixture-key" }, "EXAMPLE_COM_API_KEY", null, legacy))
    .toBe("legacy-fixture-key");
  expect(serviceToken(env, "EXAMPLE_COM_API_KEY", "personal-fixture-key", legacy)).toBe("personal-fixture-key");
  const observed = { ...policy, service: { host: service.host, authMode: "observe" as const }, authorized: false };
  expect(serviceToken({ EXAMPLE_COM_API_KEY: "legacy-fixture-key" }, "EXAMPLE_COM_API_KEY", null, observed))
    .toBe("legacy-fixture-key");
});

test("authorization is checked before reading a protected credential", () => {
  const bindings = {
    GATEWAY_KEY_ALIASES: env.GATEWAY_KEY_ALIASES,
    get EXAMPLE_COM_API_KEY(): string { throw new Error("must not read a credential"); },
    get SHARED_API_KEY(): string { throw new Error("must not read a credential"); },
  };
  expect(() => serviceToken(bindings, "EXAMPLE_COM_API_KEY", null, { ...policy, authorized: false }))
    .toThrow(CredentialAuthorizationError);
});

test("aliases require an existing nonempty secret and never follow alias chains", () => {
  expect(serviceToken({ ...env, SHARED_API_KEY: undefined }, "EXAMPLE_COM_API_KEY", null, policy)).toBeUndefined();
  expect(serviceToken({ ...env, SHARED_API_KEY: "" }, "EXAMPLE_COM_API_KEY", null, policy)).toBeUndefined();
  expect(serviceToken({ GATEWAY_KEY_ALIASES: '{"EXAMPLE_COM_API_KEY":"SECOND_API_KEY","SECOND_API_KEY":"THIRD_API_KEY"}',
    THIRD_API_KEY: "fixture-key" }, "EXAMPLE_COM_API_KEY", null, policy)).toBeUndefined();
});

test.each(["invalid", "[]", "null", '{"EXAMPLE_COM_API_KEY":123}', '{"EXAMPLE_COM_API_KEY":"bad key"}'])(
  "malformed key aliases reject missing-key requests: %s", (aliases) => {
    expect(() => serviceToken({ ...env, GATEWAY_KEY_ALIASES: aliases }, "EXAMPLE_COM_API_KEY", null, policy)).toThrow();
  },
);
