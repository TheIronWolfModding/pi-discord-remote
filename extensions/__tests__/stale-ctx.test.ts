import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import { writeFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

/**
 * Regression tests for the crash that killed pi with
 * "This extension ctx is stale after session replacement or reload".
 *
 * Pi throws from every `pi`/`ctx` getter once its session was replaced (/new,
 * /resume, /fork) or reloaded. Discord callbacks are emitted by discord.js,
 * outside pi's error handling, so a throw there became an uncaughtException and
 * pi exited. Those operations must be dropped and logged instead.
 */

const FAKE_CHANNEL_ID = "chan-1";
const FAKE_USER_ID = "user-1";
const STALE_MESSAGE =
  "This extension ctx is stale after session replacement or reload. Do not use a captured pi or command ctx.";

const replies: string[] = [];
let clients: any[] = [];
let activeClient: any = null;
let stale = false;
let stalePi = false;
let abortCalls = 0;

const fakeChannel = {
  id: FAKE_CHANNEL_ID,
  isTextBased: () => true,
  name: "temp",
  delete: async () => {},
  send: (text: string) => Promise.resolve({ id: "msg-1", content: text }),
  messages: { fetch: async (id: string) => ({ id, content: "", react: async () => {}, edit: async () => {} }) },
  sendTyping: async () => true,
};

vi.mock("discord.js", () => ({
  ChannelType: { GuildText: 0 },
  GatewayIntentBits: { Guilds: 0, GuildMessages: 1, MessageContent: 2, DirectMessages: 3 },
  Partials: { Channel: 0, Message: 1 },
  Client: class FakeClient {
    handlers: Record<string, any> = {};
    user = { tag: "fake-bot#1" };
    constructor() {
      clients.push(this);
      activeClient = this;
    }
    on(name: string, fn: any) {
      this.handlers[name] = fn;
    }
    removeAllListeners(name: string) {
      delete this.handlers[name];
    }
    once(name: string, fn: any) {
      if (name === "ready") fn(this);
    }
    async login() {
      return {};
    }
    async destroy() {}
    isReady() {
      return true;
    }
    guilds = { fetch: async () => ({ channels: { cache: [], create: async () => fakeChannel } }) };
    channels = { fetch: async () => fakeChannel };
  },
}));

/** ctx.ui / ctx.abort throw the stale error, exactly like a replaced runner. */
const ctx = {
  cwd: process.cwd(),
  get ui() {
    if (stale) throw new Error(STALE_MESSAGE);
    return {
      input: async () => undefined,
      notify: () => {},
      setStatus: () => {},
      editor: async () => undefined,
    };
  },
  get abort() {
    if (stale) throw new Error(STALE_MESSAGE);
    return () => {
      abortCalls++;
    };
  },
};

function fakeMessage(content: string) {
  return {
    author: { bot: false, id: FAKE_USER_ID },
    channelId: FAKE_CHANNEL_ID,
    content,
    react: async () => {},
    reply: async (text: string) => {
      replies.push(text);
      return {};
    },
  };
}

let sent: Array<{ content: string; options?: any }> = [];
let handlers: Record<string, any> = {};

async function startExtension() {
  stale = false;
  stalePi = false;
  abortCalls = 0;
  replies.length = 0;
  sent = [];
  handlers = {};

  const cfgDir = join(tmpdir(), `pdr-stale-${process.pid}-${clients.length}`);
  await mkdir(cfgDir, { recursive: true });
  await writeFile(
    join(cfgDir, "config.json"),
    JSON.stringify({
      token: "fake-token",
      guildId: "fake-guild",
      allowedUserIds: [FAKE_USER_ID],
      reactions: true,
      autoConnect: false,
    }),
  );
  process.env.PI_DISCORD_CONFIG_DIR = cfgDir;

  const pi: any = {
    on: (name: string, fn: any) => {
      handlers[name] = fn;
    },
    registerTool: () => {},
    registerCommand: (_name: string, cmd: { handler: any }) => {
      handlers.__command = cmd.handler;
    },
    sendUserMessage: (content: string, options?: any) => {
      if (stalePi) return Promise.reject(new Error(STALE_MESSAGE));
      sent.push({ content, options });
    },
  };

  const extension = (await import("../index.js")).default;
  extension(pi);
  await handlers.__command("start", ctx);
  return { client: activeClient };
}

/** Let queued microtasks/macrotasks run so an unhandled rejection would surface. */
async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 5));
}

const rejections: unknown[] = [];
const uncaught: unknown[] = [];
const onRejection = (err: unknown) => rejections.push(err);
const onUncaught = (err: unknown) => uncaught.push(err);

beforeAll(() => {
  process.on("unhandledRejection", onRejection);
  process.on("uncaughtException", onUncaught);
});

afterAll(() => {
  process.off("unhandledRejection", onRejection);
  process.off("uncaughtException", onUncaught);
});

function expectPiSurvives(): void {
  expect(rejections, `unhandled rejection would kill pi: ${String(rejections[0])}`).toEqual([]);
  expect(uncaught, `uncaught exception would kill pi: ${String(uncaught[0])}`).toEqual([]);
}

describe("Discord callbacks after the session ctx went stale", () => {
  it("swallows the stale error raised by a gateway 'error' event", async () => {
    const { client } = await startExtension();
    stale = true; // /reload or /new happened; the captured ctx is now dead

    expect(() => client.handlers.error(new Error("socket hang up"))).not.toThrow();
    await settle();
    expectPiSurvives();
  });

  it("swallows the stale error when a disconnect schedules a reconnect", async () => {
    const { client } = await startExtension();
    stale = true;

    expect(() => client.handlers.shardDisconnect()).not.toThrow();
    await settle();
    expectPiSurvives();
    client.handlers.shardDisconnect();
    await settle();
    expectPiSurvives();
  });

  it("tells the user when a stale pi cannot take an inbound prompt", async () => {
    const { client } = await startExtension();
    stalePi = true; // this listener belongs to an instance pi already replaced

    await expect(client.handlers.messageCreate(fakeMessage("keep going"))).resolves.toBeUndefined();
    await settle();
    expectPiSurvives();
    expect(sent).toEqual([]);
    expect(replies.some((r) => r.includes("/pi-discord-remote start"))).toBe(true);
  });

  it("drops a steer whose pi is stale and still replies to the user", async () => {
    const { client } = await startExtension();
    handlers.agent_start({}, ctx); // turn in flight → inbound becomes a steer
    stalePi = true;

    await expect(client.handlers.messageCreate(fakeMessage("also rename the file"))).resolves.toBeUndefined();
    await settle();
    expectPiSurvives();
    expect(replies.some((r) => r.includes("Steering failed"))).toBe(true);
  });

  it("answers a 🛑 with a stale ctx instead of throwing on the abort getter", async () => {
    const { client } = await startExtension();
    handlers.agent_start({}, ctx);
    stale = true; // ctx.abort itself throws

    await expect(client.handlers.messageCreate(fakeMessage("🛑"))).resolves.toBeUndefined();
    await settle();
    expectPiSurvives();
    expect(abortCalls).toBe(0);
    expect(replies.some((r) => r.includes("Abort context not available"))).toBe(true);
  });

  it("swallows a stale abort from the 🛑 reaction listener", async () => {
    const { client } = await startExtension();
    handlers.agent_start({}, ctx);
    stale = true;

    await expect(
      client.handlers.messageReactionAdd(
        { emoji: { name: "🛑" }, message: { channelId: FAKE_CHANNEL_ID } },
        { bot: false, id: FAKE_USER_ID },
      ),
    ).resolves.toBeUndefined();
    await settle();
    expectPiSurvives();
    expect(abortCalls).toBe(0);
  });

  it("still delivers inbound messages while the ctx is live", async () => {
    const { client } = await startExtension();
    await client.handlers.messageCreate(fakeMessage("normal prompt"));
    await settle();
    expectPiSurvives();
    expect(sent.map((s) => s.content)).toEqual(["normal prompt"]);
  });
});
