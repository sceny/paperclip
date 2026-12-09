import { logger } from "../middleware/logger.js";
import type { aiConnectionService } from "./ai-connections.js";
import { CLAUDE_CREDENTIAL_RENEWAL_INTERVAL_MS } from "./ai-connections.js";
import { registerDeadlineWork } from "./deadline-work.js";
import type { createDeliveryWorkCoordinator } from "./delivery-work-coordinator.js";
import { DELIVERY_QUEUES } from "./delivery-work-notifications.js";

export function registerClaudeCredentialRenewalWork(
  coordinator: ReturnType<typeof createDeliveryWorkCoordinator>,
  service: Pick<ReturnType<typeof aiConnectionService>, "renewDueClaudeCredentials">,
  canRun: () => boolean,
  intervalMs = CLAUDE_CREDENTIAL_RENEWAL_INTERVAL_MS,
) {
  return registerDeadlineWork(coordinator, DELIVERY_QUEUES.claudeCredentialRenewal, {
    retryMs: intervalMs,
    canRun,
    run: async () => {
      const result = await service.renewDueClaudeCredentials();
      if (result.attempted > 0) logger.info(result, "background Claude token renewal ran");
    },
    next: async () => Date.now() + intervalMs,
  });
}
