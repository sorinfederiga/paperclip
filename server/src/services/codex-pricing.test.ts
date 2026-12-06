import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AdapterUsageCheckpoint } from "@paperclipai/adapter-utils";
import { priceCodexReceipt } from "./codex-pricing.js";

const ful16: AdapterUsageCheckpoint = {
  complete: true,
  provider: "openai",
  biller: "unsloth",
  billingType: "metered_api",
  model: "local-active",
  usageBasis: "per_run",
  usage: {
    inputTokens: 36_958,
    cachedInputTokens: 105_800,
    outputTokens: 927,
  },
};

describe("Codex local pricing", () => {
  let directory: string;
  let configFile: string;

  beforeEach(() => {
    directory = mkdtempSync(path.join(tmpdir(), "paperclip-codex-rates-"));
    configFile = path.join(directory, "codex-providers.json");
    vi.stubEnv("PAPERCLIP_CODEX_LOCAL_RATES_FILE", configFile);
    writeFileSync(configFile, JSON.stringify({
      costUsdPerMillion: { input: 8, cacheRead: 0.4, cacheWrite: 10, output: 40 },
    }));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(directory, { recursive: true, force: true });
  });

  it("prices the FUL-16 usage and records the configured rates", () => {
    expect(priceCodexReceipt(ful16)).toMatchObject({
      costStatus: "estimated",
      costUsdExact: "0.375064000",
      pricingProvenance: {
        version: "local-codex-rates/v1",
        inputCentsPerMillion: "800.0000000",
        cachedInputCentsPerMillion: "40.0000000",
        outputCentsPerMillion: "4000.0000000",
      },
    });
  });

  it("uses changed rates on the next receipt and retains already recorded costs", () => {
    const recorded = priceCodexReceipt(ful16);
    writeFileSync(configFile, JSON.stringify({
      costUsdPerMillion: { input: 16, cacheRead: 0.4, cacheWrite: 10, output: 40 },
    }));
    expect(priceCodexReceipt(ful16).costUsdExact).toBe("0.670728000");
    expect(priceCodexReceipt(recorded)).toBe(recorded);
  });

  it("keeps local prices separate from direct OpenAI receipts", () => {
    const direct = { ...ful16, biller: "openai" };
    expect(priceCodexReceipt(direct)).toBe(direct);
    expect(priceCodexReceipt({ ...direct, model: "gpt-6-sol" })).toMatchObject({
      pricingProvenance: { version: "openai-standard-2026-09-30" },
    });
  });

  it("leaves incomplete, mismatched and invalidly configured receipts without an estimate", () => {
    const wrongModel = { ...ful16, model: "unconfigured-model" };
    const incomplete = { ...ful16, complete: false };
    expect(priceCodexReceipt(wrongModel)).toBe(wrongModel);
    expect(priceCodexReceipt(incomplete)).toBe(incomplete);
    writeFileSync(configFile, JSON.stringify({
      costUsdPerMillion: { input: -8, cacheRead: 0.4, cacheWrite: 10, output: 40 },
    }));
    expect(priceCodexReceipt(ful16)).toBe(ful16);
  });
});
