export function mockProxyController(actual: typeof import("../../src/proxy/index.js")) {
  return {
    ...actual,
    CaddyProxyController: class extends actual.CaddyProxyController {
      constructor(stateDir: string) { super(stateDir, undefined, undefined, async () => true, async () => true); }
      override async assertActivationReady(): Promise<void> {}
    },
  };
}
