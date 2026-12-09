import { randomUUID } from "node:crypto";
import { eq, sql, type SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { agents, closeLivenessDb, companies, createDb, heartbeatRuns } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../__tests__/helpers/embedded-postgres.js";
import {
  handoffLegacyControllerPreparation, hasLiveLegacyController, LEGACY_CONTROLLER_LEASE_MS, LEGACY_CONTROLLER_RENEW_MS, legacyControllerBootId,
  legacyControllerClaim, LegacyControllerLeaseLostError, renewLegacyControllerLease, revokeExpiredLegacyController,
  watchLegacyControllerLease,
} from "./legacy-controller-lease.js";

type WatchArgs = Parameters<typeof watchLegacyControllerLease>;
const dialect = new PgDialect();

// A renewal test double: each attempt runs in a transaction, as the real renewal does.
function fakeRenewalDb(returning: () => Promise<unknown>) {
  const execute = async (query: SQL) => {
    const { sql: text, params } = dialect.sqlToQuery(query);
    if (/set_config/.test(text)) return [];
    const rows = await returning();
    const renewed = Array.isArray(rows) && rows.length > 0;
    return params.filter(param => typeof param === "string").map(id => ({ id, renewed, examined: true }));
  };
  const fake = { execute, transaction: (action: (tx: unknown) => Promise<unknown>) => action(fake) };
  return fake as unknown as WatchArgs[0];
}

const watchedRun = (leaseMs: number) => ({ id: randomUUID(), companyId: randomUUID(), runtimeMode: "legacy",
  controllerBootId: legacyControllerBootId, controllerLeaseExpiresAt: new Date(Date.now() + leaseMs) }) as WatchArgs[1];

describe("legacy controller lease across host sleep (watcher timing)", () => {
  it("renews before aborting when its first deadline fires after the lease already lapsed", async () => {
    const renewingDb = fakeRenewalDb(async () => [{ id: "run" }]);
    vi.useFakeTimers();
    const controller = new AbortController();
    const watch = watchLegacyControllerLease(renewingDb, watchedRun(-1), controller);
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(controller.signal.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(2 * LEGACY_CONTROLLER_LEASE_MS);
      expect(controller.signal.aborted).toBe(false);
    } finally { watch.stop(); vi.useRealTimers(); }
  });

  it("rejects dispatch only after the resume grace when the database query never settles", async () => {
    const hungDb = fakeRenewalDb(() => new Promise(() => {}));
    vi.useFakeTimers();
    const controller = new AbortController();
    const watch = watchLegacyControllerLease(hungDb, watchedRun(100), controller);
    try {
      const checked = expect(watch.assertOwned("dispatching")).rejects.toThrow("lease lost");
      await vi.advanceTimersByTimeAsync(101);
      expect(controller.signal.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(LEGACY_CONTROLLER_LEASE_MS);
      await checked;
      expect(controller.signal.aborted).toBe(true);
      expect(controller.signal.reason.leaseLossCause).toBe("renewal_deadline");
    } finally { watch.stop(); vi.useRealTimers(); }
  });

  it("records a renewal still in flight when a stalled query outlasts the deadline and its grace", async () => {
    let calls = 0;
    const stallingDb = fakeRenewalDb(() => {
      calls += 1;
      return calls === 1 ? Promise.resolve([{ id: "run" }]) : new Promise(() => {});
    });
    vi.useFakeTimers();
    const controller = new AbortController();
    const watch = watchLegacyControllerLease(stallingDb, watchedRun(LEGACY_CONTROLLER_LEASE_MS), controller);
    try {
      await vi.advanceTimersByTimeAsync(2 * LEGACY_CONTROLLER_RENEW_MS);
      expect(controller.signal.aborted).toBe(false);
      // The first deadline finds the renewal in flight and grants one grace.
      await vi.advanceTimersByTimeAsync(LEGACY_CONTROLLER_LEASE_MS + 1);
      expect(controller.signal.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(LEGACY_CONTROLLER_LEASE_MS);
      expect(controller.signal.reason.leaseLossCause).toBe("renewal_deadline");
      expect(controller.signal.reason.leaseLossTiming).toMatchObject({ sinceRenewalMs: 2 * LEGACY_CONTROLLER_LEASE_MS, renewalCount: 1 });
    } finally { watch.stop(); vi.useRealTimers(); }
  });

  it("records how late the first deadline ran when the host slept, after the grace runs out", async () => {
    const idleDb = fakeRenewalDb(() => new Promise(() => {}));
    vi.useFakeTimers();
    const controller = new AbortController();
    const watch = watchLegacyControllerLease(idleDb, watchedRun(10), controller);
    try {
      // Wall clock moves while timers stand still, as across a suspend.
      vi.setSystemTime(Date.now() + 5 * 60_000);
      await vi.advanceTimersByTimeAsync(10);
      expect(controller.signal.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(LEGACY_CONTROLLER_LEASE_MS);
      expect(controller.signal.reason.leaseLossCause).toBe("renewal_deadline");
      expect(controller.signal.reason.leaseLossTiming.deadlineLateMs).toBeGreaterThanOrEqual(5 * 60_000);
      expect(controller.signal.reason.leaseLossTiming.renewalPendingMs).toBeGreaterThanOrEqual(LEGACY_CONTROLLER_LEASE_MS);
    } finally { watch.stop(); vi.useRealTimers(); }
  });
});

const support = await getEmbeddedPostgresTestSupport();
(support.supported ? describe : describe.skip)("legacy controller lease across host sleep (database)", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("legacy-lease-sleep-");
    db = createDb(database.connectionString, { maxConnections: 6 });
  }, 30000);
  afterAll(async () => { await closeLivenessDb(db, 1); await db?.$client.end({ timeout: 1 }); await database?.cleanup(); });
  async function seed() {
    const companyId = randomUUID(), agentId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Controller test", issuePrefix: `C${companyId.slice(0, 7)}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "Agent", role: "general", adapterType: "claude_local", status: "idle" });
    const [queued] = await db.insert(heartbeatRuns).values({ companyId, agentId }).returning();
    const [run] = await db.update(heartbeatRuns).set({ status: "running", ...legacyControllerClaim("legacy") })
      .where(eq(heartbeatRuns.id, queued.id)).returning();
    return run;
  }
  async function expire(id: string) {
    await db.update(heartbeatRuns).set({ controllerLeaseExpiresAt: sql`clock_timestamp() - interval '1 second'` })
      .where(eq(heartbeatRuns.id, id));
  }

  it("lets the same controller renew after host sleep when no reaper claimed it", async () => {
    const run = await seed();
    await expire(run.id);
    expect(await renewLegacyControllerLease(db, run, "dispatching")).toBe(true);
    const [saved] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, run.id));
    expect(saved.executionStage).toBe("dispatching");
    expect(await hasLiveLegacyController(db, saved)).toBe(true);
  });

  it("refuses native admission an expired lease that the same controller could still renew", async () => {
    const run = await seed();
    await expire(run.id);
    expect(await renewLegacyControllerLease(db, run, undefined, { unexpiredOnly: true })).toBe(false);
    const [saved] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, run.id));
    expect(saved.controllerLeaseExpiresAt!.getTime()).toBeLessThan(Date.now());
    expect(await renewLegacyControllerLease(db, run, undefined, { unexpiredOnly: true })).toBe(false);
    expect(await renewLegacyControllerLease(db, run)).toBe(true);
    expect(await renewLegacyControllerLease(db, run, undefined, { unexpiredOnly: true })).toBe(true);
  });

  it("an expired controller cannot renew or dispatch after a reaper revokes its identity", async () => {
    const run = await seed();
    await expire(run.id);
    expect(await revokeExpiredLegacyController(db, run)).toBe(true);
    expect(await renewLegacyControllerLease(db, run, "dispatching")).toBe(false);
    const controller = new AbortController();
    const watch = watchLegacyControllerLease(db, run, controller);
    try {
      await expect(watch.assertOwned("dispatching")).rejects.toThrow("lease lost");
      expect(controller.signal.reason).toBeInstanceOf(LegacyControllerLeaseLostError);
      expect(controller.signal.reason.leaseLossCause).toBe("renewal_rejected");
    } finally { watch.stop(); }
  });

  it("a controller that handed its preparation to the next boot cannot renew afterwards", async () => {
    const run = await seed();
    await db.update(heartbeatRuns).set({ executionStage: "preparing" }).where(eq(heartbeatRuns.id, run.id));
    expect(await handoffLegacyControllerPreparation(db, run, sql`'portable-lease'`, () => {})).toBe(true);
    expect(await renewLegacyControllerLease(db, run, "dispatching")).toBe(false);
  });

  it("never turns a terminal run back into owned execution", async () => {
    const run = await seed();
    await expire(run.id);
    await db.update(heartbeatRuns).set({ status: "failed", finishedAt: new Date() }).where(eq(heartbeatRuns.id, run.id));
    expect(await renewLegacyControllerLease(db, run)).toBe(false);
  });

  it("keeps a run going across a suspend longer than the lease and renews it", async () => {
    const run = await seed();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    const controller = new AbortController();
    const watch = watchLegacyControllerLease(db, run, controller);
    try {
      // The database's clock passes the lease while this process's timers are paused.
      await expire(run.id);
      expect(await hasLiveLegacyController(db, run)).toBe(false);
      await vi.advanceTimersByTimeAsync(LEGACY_CONTROLLER_LEASE_MS);
      await vi.waitFor(async () => expect(await hasLiveLegacyController(db, run)).toBe(true));
      expect(controller.signal.aborted).toBe(false);
    } finally { watch.stop(); vi.useRealTimers(); }
  });

  it("aborts a run whose controller was revoked while the host slept", async () => {
    const run = await seed();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    const controller = new AbortController();
    const watch = watchLegacyControllerLease(db, run, controller);
    try {
      await expire(run.id);
      expect(await revokeExpiredLegacyController(db, run)).toBe(true);
      await vi.advanceTimersByTimeAsync(LEGACY_CONTROLLER_LEASE_MS);
      await vi.waitFor(() => expect(controller.signal.aborted).toBe(true));
      expect(controller.signal.reason.leaseLossCause).toBe("renewal_rejected");
    } finally { watch.stop(); vi.useRealTimers(); }
  });
});
