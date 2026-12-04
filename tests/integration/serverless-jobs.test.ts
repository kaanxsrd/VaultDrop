import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST as redeem } from "@/app/api/v1/secrets/[id]/redeem/route";
import { closeDb, getDb } from "@/server/db/client";
import { gwJobSchedules, gwJobs, secretPayloads, secrets } from "@/server/db/schema";
import { env } from "@/server/env";
import { JOBS, jobHealth, runJobs } from "@/server/jobs/runner";
import { makeSecret } from "../support/factories";

const afterResponse: (() => Promise<void>)[] = [];
vi.mock("next/server", async (original) => ({
  ...(await original<typeof import("next/server")>()),
  after: (task: () => Promise<void>) => void afterResponse.push(task),
}));

/** Opens a secret through the API, then does what Next does once the response is sent. */
async function openSecret() {
  const secret = await makeSecret();
  const response = await redeem(
    new Request(`http://localhost:3000/api/v1/secrets/${secret.id}/redeem`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ proof: secret.proof }),
    }) as never,
    { params: Promise.resolve({ id: secret.id }) },
  );
  expect(response.status).toBe(200);
  for (const task of afterResponse.splice(0)) await task();
}

async function expiredSecret() {
  const { id } = await makeSecret("old", { now: new Date(Date.now() - 7_200_000) });
  return async () => {
    const db = await getDb();
    const [row] = await db.select().from(secrets).where(eq(secrets.id, id));
    const payloads = await db.select().from(secretPayloads).where(eq(secretPayloads.secretId, id));
    return { state: row?.state, stored: payloads.length };
  };
}

const defaults = { JOBS_IN_PROCESS: env().JOBS_IN_PROCESS, VERCEL: env().VERCEL };

beforeEach(async () => {
  // Every schedule is due, as after a quiet night.
  const db = await getDb();
  await db.delete(gwJobs);
  await db.update(gwJobSchedules).set({ nextRunAt: new Date(0) });
});

afterEach(() => {
  Object.assign(env(), defaults);
  afterResponse.length = 0;
});

afterAll(async () => {
  await closeDb();
});

describe("jobs after a response (JOBS_IN_PROCESS=false)", () => {
  it("deletes an expired secret's ciphertext after someone else's request", async () => {
    env().JOBS_IN_PROCESS = false;
    const expired = await expiredSecret();
    expect(await expired()).toEqual({ state: "active", stored: 1 });
    await openSecret();
    expect(await expired()).toEqual({ state: "expired", stored: 0 });
  });

  it("runs each job once per interval, however many requests come in", async () => {
    env().JOBS_IN_PROCESS = false;
    const run = vi.spyOn(JOBS["expire-secrets"], "run");
    await openSecret();
    await openSecret();
    await openSecret();
    expect(run).toHaveBeenCalledTimes(1);
    run.mockRestore();
  });

  it("leaves the jobs to the in-process worker when there is one", async () => {
    env().JOBS_IN_PROCESS = true;
    const expired = await expiredSecret();
    await openSecret();
    expect(await expired()).toEqual({ state: "active", stored: 1 });
  });
});

describe("job health", () => {
  const healthAfter = async (hours: number) => {
    await runJobs();
    const db = await getDb();
    await db
      .update(gwJobSchedules)
      .set({ lastSuccessAt: new Date(Date.now() - hours * 3_600_000) });
    return [...new Set((await jobHealth()).map((job) => job.healthy))];
  };

  it("expects a run a day on Vercel", async () => {
    Object.assign(env(), { JOBS_IN_PROCESS: false, VERCEL: "1" });
    expect(await healthAfter(25)).toEqual([true]);
    expect(await healthAfter(27)).toEqual([false]);
  });

  it("expects every interval to be kept anywhere else", async () => {
    Object.assign(env(), { JOBS_IN_PROCESS: false, VERCEL: undefined });
    expect(await healthAfter(0)).toEqual([true]);
    expect(await healthAfter(25)).toEqual([false]);
  });
});
