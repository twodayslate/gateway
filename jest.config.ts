const config = {
  testEnvironment: "miniflare",
  // Legacy proxy tests do not use authentication; the Worker suite mounts the real service.
  testEnvironmentOptions: { serviceBindings: {} },
  testMatch: ["**/tests/**/(*.)+(spec|test).+(ts|tsx)"],
  transform: {
    "^.+\\.(ts|tsx)$": "esbuild-jest",
  },
};

export default config;
