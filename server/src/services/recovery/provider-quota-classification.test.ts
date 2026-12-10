import { describe, expect, it } from "vitest";
import { classifyAdapterFailureForRecovery } from "./service.js";

describe("classifyAdapterFailureForRecovery quota wording", () => {
  it("classifies the org spend-limit wording and parses its dated reset", () => {
    const now = new Date("2026-12-04T08:00:00.000Z");
    const classification = classifyAdapterFailureForRecovery({
      errorCode: "adapter_failed",
      error: "You've hit your org's monthly spend limit · ask your admin to raise it at https://claude.ai/admin-settings/usage · your weekly limit resets Dec 4, 3am (America/Vancouver)",
      resultJson: null,
    }, now);

    expect(classification).toMatchObject({ kind: "provider_quota", parsedResetTime: true });
    // Asserted as Vancouver's wall clock: its UTC offset in December depends on the tz database.
    const retryAt = (classification as { retryAt: Date }).retryAt;
    expect(retryAt.toLocaleString("en-US", { timeZone: "America/Vancouver", hourCycle: "h23" }))
      .toBe("12/4/2026, 03:00:00");
  });

  it("reads a dated reset across the new year", () => {
    const now = new Date("2026-12-31T20:00:00.000Z");
    expect(classifyAdapterFailureForRecovery({
      errorCode: "adapter_failed",
      error: "You've hit your weekly limit · resets Jan 2, 3:15pm (UTC)",
      resultJson: null,
    }, now)).toEqual({
      kind: "provider_quota",
      retryAt: new Date("2027-01-02T15:15:00.000Z"),
      parsedResetTime: true,
    });
  });

  it("releases the wait when the dated reset is already past", () => {
    const now = new Date("2026-12-04T12:00:00.000Z");
    expect(classifyAdapterFailureForRecovery({
      errorCode: "adapter_failed",
      error: "You've hit your org's monthly spend limit · your weekly limit resets Dec 4, 3am (America/Vancouver)",
      resultJson: null,
    }, now)).toEqual({ kind: "provider_quota", retryAt: now, parsedResetTime: true });
  });
});
