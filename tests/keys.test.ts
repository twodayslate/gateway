import { serviceToken } from "../src/keys";

const env = {
  SHARED_API_KEY: "shared-fixture-key",
  GATEWAY_KEY_ALIASES: '{"EXAMPLE_COM_API_KEY":"SHARED_API_KEY"}',
};

test("an explicitly configured alias reuses the existing secret binding", () => {
  expect(serviceToken(env, "EXAMPLE_COM_API_KEY")).toBe("shared-fixture-key");
  expect(serviceToken(env, "OTHER_COM_API_KEY")).toBeUndefined();
});

test("personal keys override host secrets, which override aliases", () => {
  const configured = { ...env, EXAMPLE_COM_API_KEY: "host-fixture-key" };
  expect(serviceToken(configured, "EXAMPLE_COM_API_KEY")).toBe("host-fixture-key");
  expect(serviceToken(configured, "EXAMPLE_COM_API_KEY", "personal-fixture-key")).toBe("personal-fixture-key");
});

test("aliases require an existing nonempty secret and never follow alias chains", () => {
  expect(serviceToken({ ...env, SHARED_API_KEY: undefined }, "EXAMPLE_COM_API_KEY")).toBeUndefined();
  expect(serviceToken({ ...env, SHARED_API_KEY: "" }, "EXAMPLE_COM_API_KEY")).toBeUndefined();
  expect(serviceToken({ GATEWAY_KEY_ALIASES: '{"FIRST_KEY":"SECOND_KEY","SECOND_KEY":"THIRD_KEY"}',
    THIRD_KEY: "fixture-key" }, "FIRST_KEY")).toBeUndefined();
});

test.each(["invalid", "[]", "null", '{"EXAMPLE_COM_API_KEY":123}', '{"EXAMPLE_COM_API_KEY":"bad key"}'])(
  "malformed key aliases reject missing-key requests: %s", (aliases) => {
    expect(() => serviceToken({ ...env, GATEWAY_KEY_ALIASES: aliases }, "EXAMPLE_COM_API_KEY")).toThrow();
  },
);
