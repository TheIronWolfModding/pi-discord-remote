import { describe, it, expect, afterEach } from "vitest";
import { waitForReady, sleep } from "../helpers.js";

/**
 * Regression tests for the crash:
 *   Error: ready timeout (30s)  →  pi exiting due to uncaughtException
 *
 * When login() rejected first (e.g. `getaddrinfo ENOTFOUND discord.com`), the
 * ready-wait promise was left unawaited with a live 30s timer. When that timer
 * fired, the rejection had no handler, so Node reported an unhandled rejection
 * and pi exited.
 */

// ─── test double ─────────────────────────────────────────────────────────────

function fakeClient() {
  const listeners: Array<(...args: any[]) => unknown> = [];
  return {
    once(_event: "ready", listener: (...args: any[]) => unknown) {
      listeners.push(listener);
      return this;
    },
    fire(...args: any[]) {
      const listener = listeners.shift();
      return listener?.(...args);
    },
    listenerCount: () => listeners.length,
  };
}

/** Collect unhandled rejections for the duration of `run`. */
async function withRejectionSpy(run: () => Promise<void>): Promise<unknown[]> {
  const seen: unknown[] = [];
  const spy = (err: unknown) => seen.push(err);
  process.on("unhandledRejection", spy);
  try {
    await run();
    // Let Node's unhandled-rejection detection (end of microtask drain) run.
    await sleep(20);
  } finally {
    process.off("unhandledRejection", spy);
  }
  return seen;
}

afterEach(async () => {
  await sleep(5);
});

// ─── waitForReady ────────────────────────────────────────────────────────────

describe("waitForReady", () => {
  it("rejects when ready never fires", async () => {
    const client = fakeClient();
    const { ready, cancel } = waitForReady(client, 20);
    await expect(ready).rejects.toThrow("ready timeout (20ms)");
    cancel();
  });

  it("resolves once ready fires, after onReady settles", async () => {
    const client = fakeClient();
    const order: string[] = [];
    const { ready, cancel } = waitForReady(client, 1000, async () => {
      await sleep(5);
      order.push("onReady");
    });
    expect(client.listenerCount()).toBe(1);
    await client.fire({ user: { tag: "bot#0001" } });
    await ready;
    cancel();
    expect(order).toEqual(["onReady"]);
  });

  it("rejects when onReady throws", async () => {
    const client = fakeClient();
    const { ready, cancel } = waitForReady(client, 1000, async () => {
      throw new Error("channel_select_failed");
    });
    await client.fire({});
    await expect(ready).rejects.toThrow("channel_select_failed");
    cancel();
  });

  it("does not leak an unhandled rejection when the wait is abandoned", async () => {
    // The exact crash: login() rejected first, nobody ever awaits `ready`.
    const client = fakeClient();
    const seen = await withRejectionSpy(async () => {
      const { ready, cancel } = waitForReady(client, 10);
      void ready; // never awaited, mirroring `await login()` throwing first
      cancel(); // as the finally block does
      await sleep(40); // past the timeout
    });
    expect(seen).toEqual([]);
  });

  it("stays safe even if cancel() is forgotten", async () => {
    const client = fakeClient();
    const seen = await withRejectionSpy(async () => {
      const { ready } = waitForReady(client, 10);
      void ready;
      await sleep(40);
    });
    expect(seen).toEqual([]);
  });

  it("cancel() stops the timeout from rejecting a still-pending wait", async () => {
    const client = fakeClient();
    const { ready, cancel } = waitForReady(client, 20);
    cancel();
    let settled = "pending";
    void ready.then(
      () => (settled = "resolved"),
      () => (settled = "rejected"),
    );
    await sleep(60);
    expect(settled).toBe("pending");
  });
});
