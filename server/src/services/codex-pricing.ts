import { readFileSync } from "node:fs";
import { centsToUsd, unitsToCents, usdToUnits } from "@paperclipai/shared";
import type { AdapterUsageCheckpoint } from "@paperclipai/adapter-utils";

// Immutable, reviewed rate card. Existing receipts retain their selected rates.
// https://developers.openai.com/api/docs/pricing (retrieved 2026-09-30)
const VERSION = "openai-standard-2026-09-30";
const LOCAL_RATES_PATH = "/etc/paperclip/codex-providers.json";
const RATES: Record<string, readonly [string, string, string, string]> = {
  "gpt-6-astra": ["10", "1", "12.5", "50"],
  "gpt-6-sol": ["2", "0.2", "2.5", "10"],
  "gpt-6.1-sol": ["2", "0.1", "2.5", "10"],
  "gpt-6-luna": ["0.1", "0.01", "0.125", "0.5"],
  "gpt-5.6-sol": ["4", "0.4", "5", "20"],
};

function readUnslothRates(model: string) {
  try {
    const config = JSON.parse(readFileSync(
      process.env.PAPERCLIP_CODEX_LOCAL_RATES_FILE || LOCAL_RATES_PATH,
      "utf8",
    )) as { model?: unknown; costUsdPerMillion?: Record<string, unknown> };
    if (model !== (config?.model ?? "local-active")) return undefined;
    return ["input", "cacheRead", "cacheWrite", "output"].map((key) => {
      const rate = config.costUsdPerMillion?.[key];
      if (typeof rate !== "number" && typeof rate !== "string") {
        throw new Error("Missing local Codex rate");
      }
      const units = usdToUnits(rate);
      if (units < 0n) throw new Error("Local Codex rates must be nonnegative");
      return units;
    });
  } catch {
    // Missing or invalid operator pricing must not interrupt a run.
    return undefined;
  }
}

/** Price direct API and explicitly identified local receipts from their own rate cards.
 * Run totals cannot establish per-request context length or cache-write splits;
 * preserve those assumptions instead of inferring a long request from a long run. */
export function priceCodexReceipt(
  receipt: AdapterUsageCheckpoint,
): AdapterUsageCheckpoint {
  if (
    !receipt.complete ||
    receipt.costUsd != null ||
    receipt.costUsdExact != null ||
    receipt.cacheAdjustedCostUsd != null ||
    receipt.provider !== "openai" ||
    (receipt.biller !== "openai" && receipt.biller !== "unsloth") ||
    !["api", "metered_api"].includes(receipt.billingType ?? "") ||
    receipt.usageBasis !== "per_run" ||
    !receipt.usage ||
    receipt.usageByModel?.length
  )
    return receipt;
  const model = receipt.model ?? "";
  const local = receipt.biller === "unsloth";
  const rates = local
    ? readUnslothRates(model)
    : Object.hasOwn(RATES, model) ? RATES[model].map(usdToUnits) : undefined;
  if (!rates) return receipt;
  const usage = receipt.usage;
  const counts = [
    usage.inputTokens - (usage.cacheWriteTokens ?? 0),
    usage.cachedInputTokens ?? 0,
    usage.cacheWriteTokens ?? 0,
    usage.outputTokens,
  ];
  if (counts.some((n) => !Number.isSafeInteger(n) || n < 0)) return receipt;
  // The local rate card is flat across service and context tiers.
  const context = local ? undefined : receipt.pricingContext;
  if (
    context?.serviceTier &&
    !["standard", "default", "priority", "fast", "flex", "batch"].includes(
      context.serviceTier,
    )
  )
    return receipt;
  const tierNumerator =
    context?.serviceTier === "priority" || context?.serviceTier === "fast"
      ? 2n
      : 1n;
  const tierDenominator =
    context?.serviceTier === "flex" || context?.serviceTier === "batch"
      ? 2n
      : 1n;
  const units = counts.reduce((total, count, index) => {
    const longNumerator =
      context?.contextTier === "long" ? (index === 3 ? 3n : 4n) : 2n;
    return (
      total +
      BigInt(count) * rates[index] * tierNumerator * longNumerator
    );
  }, 0n);
  const divisor = 1_000_000n * tierDenominator * 2n;
  const costCents = unitsToCents((units + divisor / 2n) / divisor);
  const assumptions = local ? [] : [
    !context?.serviceTier
      ? "standard processing assumed"
      : `${context.serviceTier} processing`,
    !context?.contextTier
      ? "short per-request context assumed"
      : `${context.contextTier} per-request context`,
  ];
  assumptions.push(usage.cacheWriteTokens === undefined
    ? "cache writes not separately reported"
    : "cache writes reported");
  return {
    ...receipt,
    costUsdExact: centsToUsd(costCents),
    costStatus: "estimated",
    pricingProvenance: {
      source: "rate_card",
      version: local ? "local-codex-rates/v1" : VERSION,
      evidence: `${local ? "codex-providers.json" : "https://developers.openai.com/api/docs/pricing"}; ${assumptions.join("; ")}`
        + (receipt.pricingProvenance?.evidence ? `; ${receipt.pricingProvenance.evidence}` : ""),
      inputCentsPerMillion: unitsToCents(rates[0]),
      cachedInputCentsPerMillion: unitsToCents(rates[1]),
      cacheWriteCentsPerMillion: unitsToCents(rates[2]),
      outputCentsPerMillion: unitsToCents(rates[3]),
      ...(local ? {} : {
        serviceTier: context?.serviceTier ?? "standard",
        contextTier: context?.contextTier ?? "short",
      }),
    },
  };
}
