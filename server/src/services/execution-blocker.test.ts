import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, companies, createDb, heartbeatRuns, issueRecoveryActions, issues } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../__tests__/helpers/embedded-postgres.js";
import { getExecutionBlocker } from "./execution-blocker.js";

type RunPatch = Partial<typeof heartbeatRuns.$inferInsert>;

const support = await getEmbeddedPostgresTestSupport();
(support.supported ? describe : describe.skip)("resolved no-replay holds over runs that never dispatched", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("execution-blocker-");
    db = createDb(database.connectionString);
  }, 30000);
  afterAll(async () => { await database?.cleanup(); });

  async function seedHold(run: RunPatch, hold: { status?: string; evidence?: Record<string, unknown>; reassigned?: boolean } = {}) {
    const companyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID(), newOwnerId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Hold test", issuePrefix: `H${companyId.slice(0, 7)}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "Agent", role: "general", adapterType: "claude_local", status: "idle" });
    await db.insert(agents).values({ id: newOwnerId, companyId, name: "New owner", role: "general", adapterType: "claude_local", status: "idle" });
    await db.insert(issues).values({ id: issueId, companyId, title: "Held", status: "todo",
      assigneeAgentId: hold.reassigned ? newOwnerId : agentId });
    const [held] = await db.insert(heartbeatRuns).values({
      companyId, agentId, runtimeMode: "legacy", status: "cancelled", contextSnapshot: { issueId }, ...run,
    }).returning();
    await db.insert(issueRecoveryActions).values({
      companyId, sourceIssueId: issueId, kind: "active_run_watchdog", ownerType: "board", returnOwnerAgentId: agentId,
      cause: "legacy_execution_requires_reconciliation", status: hold.status ?? "resolved",
      evidence: { runId: held!.id, automaticRecovery: { replay: "blocked" }, ...hold.evidence },
      fingerprint: `legacy-execution:${held!.id}`, nextAction: "Check the stopped execution before resuming.",
    });
    return { companyId, issueId };
  }

  it("does not block a wake behind a suppressed disposition repair", async () => {
    const { companyId, issueId } = await seedHold({
      errorCode: "legacy_disposition_repair_suppressed", executionStage: "settled",
    });
    expect(await getExecutionBlocker(db, companyId, issueId)).toBeNull();
  });

  it("keeps blocking behind a legacy run cancelled while still preparing", async () => {
    const { companyId, issueId } = await seedHold({ errorCode: "issue_reassigned", executionStage: "preparing" });
    expect(await getExecutionBlocker(db, companyId, issueId)).not.toBeNull();
  });

  it("keeps blocking behind a resolved hold over a run that dispatched", async () => {
    const { companyId, issueId } = await seedHold({ errorCode: "issue_reassigned", executionStage: "dispatching" });
    expect(await getExecutionBlocker(db, companyId, issueId)).not.toBeNull();
  });

  it("keeps blocking behind a pre-dispatch run that has a process identity", async () => {
    const { companyId, issueId } = await seedHold({
      errorCode: "legacy_disposition_repair_suppressed", executionStage: "settled", processPid: 4242,
    });
    expect(await getExecutionBlocker(db, companyId, issueId)).not.toBeNull();
  });

  it("keeps blocking while the hold is still active", async () => {
    const { companyId, issueId } = await seedHold(
      { errorCode: "legacy_disposition_repair_suppressed", executionStage: "settled" }, { status: "active" });
    expect(await getExecutionBlocker(db, companyId, issueId)).not.toBeNull();
  });

  it("does not block the new assignee behind a reassigned run that never started", async () => {
    const { companyId, issueId } = await seedHold({ errorCode: "issue_reassigned", executionStage: "preparing" },
      { reassigned: true });
    expect(await getExecutionBlocker(db, companyId, issueId)).toBeNull();
  });

  it("keeps blocking behind a reassigned run that had a process", async () => {
    const { companyId, issueId } = await seedHold({ errorCode: "issue_reassigned", executionStage: "preparing", processPid: 4242 },
      { reassigned: true });
    expect(await getExecutionBlocker(db, companyId, issueId)).not.toBeNull();
  });

  it("keeps blocking behind a reassigned run that had a process group", async () => {
    const { companyId, issueId } = await seedHold({ errorCode: "issue_reassigned", executionStage: "preparing", processGroupId: 4242 },
      { reassigned: true });
    expect(await getExecutionBlocker(db, companyId, issueId)).not.toBeNull();
  });

  it("keeps blocking behind a reassigned run that wrote a log", async () => {
    const { companyId, issueId } = await seedHold({ errorCode: "issue_reassigned", executionStage: "preparing", logBytes: 512 },
      { reassigned: true });
    expect(await getExecutionBlocker(db, companyId, issueId)).not.toBeNull();
  });

  it("keeps blocking a reassigned run's hold while it is still active", async () => {
    const { companyId, issueId } = await seedHold({ errorCode: "issue_reassigned", executionStage: "preparing" },
      { reassigned: true, status: "active" });
    expect(await getExecutionBlocker(db, companyId, issueId)).not.toBeNull();
  });

  it("keeps blocking behind a workspace repair hold", async () => {
    const { companyId, issueId } = await seedHold(
      { errorCode: "legacy_disposition_repair_suppressed", executionStage: "settled" },
      { evidence: { workspaceRestoreFailure: "restore_unsafe_archive" } });
    expect(await getExecutionBlocker(db, companyId, issueId)).not.toBeNull();
  });
});
