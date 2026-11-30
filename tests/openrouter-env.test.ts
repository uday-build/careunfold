import { afterEach, describe, expect, it } from "vitest";
import { extractionConfigured, extractionUnconfiguredMessage, openRouterConfigured } from "@/server/ai/openrouter";

const original = {
  OPENROUTER_API_KEY: process.env.OPENROUTER_API_KEY,
  AI_GATEWAY_API_KEY: process.env.AI_GATEWAY_API_KEY,
  VERCEL_OIDC_TOKEN: process.env.VERCEL_OIDC_TOKEN,
  VERCEL_ENV: process.env.VERCEL_ENV,
};

afterEach(() => {
  restore("OPENROUTER_API_KEY", original.OPENROUTER_API_KEY);
  restore("AI_GATEWAY_API_KEY", original.AI_GATEWAY_API_KEY);
  restore("VERCEL_OIDC_TOKEN", original.VERCEL_OIDC_TOKEN);
  restore("VERCEL_ENV", original.VERCEL_ENV);
});

describe("OpenRouter env lookup", () => {
  it("sees a key on process.env without passing an env object", () => {
    process.env.OPENROUTER_API_KEY = "test-openrouter-key";
    expect(openRouterConfigured()).toBe(true);
    expect(extractionConfigured()).toBe(true);
  });

  it("treats a missing key as unconfigured", () => {
    delete process.env.OPENROUTER_API_KEY;
    delete process.env.AI_GATEWAY_API_KEY;
    delete process.env.VERCEL_OIDC_TOKEN;
    expect(openRouterConfigured()).toBe(false);
    expect(extractionConfigured()).toBe(false);
  });

  it("treats a runtime OIDC token as enough for extraction", () => {
    delete process.env.OPENROUTER_API_KEY;
    delete process.env.AI_GATEWAY_API_KEY;
    process.env.VERCEL_OIDC_TOKEN = "test-oidc-token";
    expect(openRouterConfigured()).toBe(false);
    expect(extractionConfigured()).toBe(true);
  });

  it("tells Preview deployments to add a Preview OpenRouter key", () => {
    process.env.VERCEL_ENV = "preview";
    expect(extractionUnconfiguredMessage("coverage")).toContain("Preview");
  });
});

function restore(name: string, value: string | undefined) {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}
