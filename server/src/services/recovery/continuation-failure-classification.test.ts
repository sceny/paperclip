import { describe, expect, it } from "vitest";
import { isAiAuthenticationBlocked } from "../ai-auth-failure.js";
import { classifyRunLiveness } from "../run-liveness.js";
import { classifyContinuationFailure } from "./service.js";

describe("classifyContinuationFailure for a host stop or a Claude sign-in", () => {
  it("keeps waiting for a lost controller lease instead of giving up after a fixed number of tries", () => {
    const classification = classifyContinuationFailure({ errorCode: "controller_lease_lost", error: "Legacy controller lease lost", resultJson: null } as never);
    expect(classification).toMatchObject({ kind: "transient_infra", maxAttempts: Number.MAX_SAFE_INTEGER });
    expect(classification.maxBackoffMs).toBeLessThanOrEqual(10 * 60_000);
  });

  it("waits for a Claude reconnect instead of treating the sign-in failure as final", () => {
    const run = { errorCode: "claude_auth_required", ...classifyRunLiveness({ runStatus: "failed", issue: null, errorCode: "claude_auth_required", authenticationRepairRequested: true }) };
    expect(isAiAuthenticationBlocked(run as never)).toBe(true);
    expect(classifyContinuationFailure(run as never)).toMatchObject({ kind: "awaiting_reconnect", maxAttempts: Number.MAX_SAFE_INTEGER });
  });

  it.each(["acpx_auth_required", "codex_auth_required", "adapter_auth_missing", "refresh_token_reused", "authentication_required"])(
    "does not automatically retry provider authentication failure %s", (errorCode) => {
      const run = { errorCode, ...classifyRunLiveness({ runStatus: "failed", issue: null, errorCode, authenticationRepairRequested: true }) };
      expect(classifyContinuationFailure(run as never)).toMatchObject({ kind: "non_retryable", maxAttempts: 0 });
    });
});
