/**
 * Shared helpers for pi-discord-remote.
 */

import { basename } from "node:path";

/** Discord-safe, stable channel name for a project directory (no date/time). */
export function projectChannelName(cwd: string): string {
  const dir = basename(cwd) || "pi";
  const raw = dir
    .toLowerCase()
    .replace(/[^a-z0-9-_]/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^-|-$/g, "");
  return (raw || "pi").slice(0, 50);
}

/** Generate a Discord-safe channel name from cwd + short date + time (HH-MM). */
export function makeChannelName(cwd: string): string {
  const dir = basename(cwd) || "pi";
  const now = new Date();
  const month = now.toLocaleString("en-US", { month: "short" }).toLowerCase();
  const day = String(now.getDate()).padStart(2, "0");
  const hh = String(now.getHours()).padStart(2, "0");
  const mm = String(now.getMinutes()).padStart(2, "0");
  const raw = `${dir}-${month}${day}-${hh}${mm}`;
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9\-_]/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 100);
}

/** Count how many unmatched ``` fences precede a position in the text. */
function countOpenFences(text: string): number {
  let count = 0;
  let i = 0;
  while (i < text.length) {
    if (text[i] === "`" && text.slice(i, i + 3) === "```") {
      count++;
      i += 3;
    } else if (text[i] === "`") {
      // skip inline backticks — they don't affect fence state
      while (i < text.length && text[i] === "`") i++;
    } else {
      i++;
    }
  }
  return count;
}

/** Extract the info string (e.g. language) from an opening ``` fence line. */
function fenceInfo(text: string): string {
  // "```ts" → "ts", "```" → ""
  const match = text.match(/^```(\S*)/);
  return match ? match[1] ?? "" : "";
}

/** Find the info string of the most recent opening ``` fence before pos. */
function lastFenceInfo(text: string): string {
  const lines = text.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const stripped = lines[i].trimStart();
    if (stripped.startsWith("```")) {
      const info = fenceInfo(stripped);
      // If there's content after ``` on the same line (not just info), it's a opening fence
      // We count it as opening regardless — countOpenFences determines parity
      return info;
    }
  }
  return "";
}

/** Split a string into ≤maxLen chunks, preferring newline boundaries.
 *  Preserves fenced code blocks (```) across chunk boundaries by closing
 *  and reopening them. */
export function splitMessage(text: string, maxLen = 1900): string[] {
  if (text.length <= maxLen) return [text];
  const chunks: string[] = [];
  let remaining = text;
  while (remaining.length > 0) {
    if (remaining.length <= maxLen) {
      // Close any unclosed fence in the final chunk
      if (countOpenFences(remaining) % 2 === 1) {
        chunks.push(remaining + "\n```");
      } else {
        chunks.push(remaining);
      }
      break;
    }
    let cut = remaining.lastIndexOf("\n", maxLen);
    if (cut <= 0) cut = maxLen;
    const chunk = remaining.slice(0, cut);
    remaining = remaining.slice(cut).replace(/^\n/, "");

    // Close any open code fence at the end of this chunk
    if (countOpenFences(chunk) % 2 === 1) {
      const info = lastFenceInfo(chunk);
      chunks.push(chunk + "\n```");
      // Reopen the fence at the start of the next chunk
      remaining = "```" + info + "\n" + remaining;
    } else {
      chunks.push(chunk);
    }
  }
  return chunks;
}

/**
 * Build a Discord-friendly label for a tool invocation.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function toolLabel(toolName: string, args: any): string {
  const emojis: Record<string, string> = {
    bash: "🔧",
    read: "📄",
    edit: "✏️",
    write: "📝",
    grep: "🔍",
    find: "🔎",
    ls: "📁",
  };
  const emoji = emojis[toolName] ?? "⚙️";
  let detail = "";
  if (toolName === "bash" && args?.command) {
    const cmd = String(args.command).replace(/\n/g, " ").slice(0, 80);
    detail = `: \`${cmd}${args.command.length > 80 ? "…" : ""}\``;
  } else if (["read", "write"].includes(toolName) && args?.path) {
    detail = `: \`${args.path}\``;
  } else if (toolName === "edit" && args?.path) {
    detail = `: \`${args.path}\``;
  } else if (toolName === "grep" && args?.pattern) {
    detail = `: \`${args.pattern}\`${args.path ? ` in \`${args.path}\`` : ""}`;
  } else if (["find", "ls"].includes(toolName) && args?.path) {
    detail = `: \`${args.path}\``;
  }
  return `${emoji} _${toolName}_${detail}`;
}

export function isAbortLikeError(err: unknown): boolean {
  const msg = String((err as { message?: string })?.message ?? "").toLowerCase();
  return msg.includes("aborted") || msg.includes("abort");
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  label: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`timeout:${label}:${ms}ms`)), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export type InboundAction = "queue" | "steer" | "reject";

/**
 * Decide how an inbound Discord message should be delivered to Pi.
 * Idle -> normal turn. Busy -> steer (if steering enabled), otherwise reject.
 */
export function inboundAction(busy: boolean, steeringEnabled: boolean): InboundAction {
  if (!busy) return "queue";
  return steeringEnabled ? "steer" : "reject";
}

/**
 * Pi throws "This extension ctx is stale …" from every `pi`/`ctx` getter once
 * its session was replaced (/new, /resume, /fork) or reloaded.
 */
export function isStaleCtxError(err: unknown): boolean {
  const message = (err as Error | null)?.message ?? err;
  return typeof message === "string" && message.includes("extension ctx is stale");
}

/**
 * Run a Discord-side operation, dropping it (and reporting it) if it throws —
 * including when pi rejects the use of a stale `pi`/`ctx`.
 *
 * Discord callbacks are invoked from discord.js's EventEmitter, outside pi's
 * error handling: a throw, or an unhandled rejection from a callback, surfaces
 * as an uncaughtException and takes the whole process down.
 */
export function guardOperation(
  run: () => unknown,
  onDrop: (err: unknown) => void,
): void {
  try {
    const result = run();
    if (result && typeof (result as PromiseLike<unknown>).then === "function") {
      void Promise.resolve(result).catch(onDrop);
    }
  } catch (err) {
    onDrop(err);
  }
}

/**
 * Wait for a client's `ready` event, rejecting after `ms`. Optionally run
 * `onReady` (awaited) before resolving — used to do channel selection inside
 * the single ready handler.
 *
 * Registration must happen BEFORE `login()` so a fast `ready` is not missed.
 *
 * `cancel()` clears the pending timeout — always call it (from a `finally`)
 * when giving up before the wait completes, e.g. when `login()` rejected first
 * because Discord was unreachable. And the rejection is pre-attached to a
 * no-op handler: an orphaned ready-wait firing 30s later must never reach the
 * process as an unhandled rejection — pi treats that as an uncaughtException
 * and exits.
 */
export function waitForReady(
  emitter: { once(event: "ready", listener: (...args: any[]) => unknown): unknown },
  ms: number,
  onReady?: (...args: any[]) => unknown,
): { ready: Promise<void>; cancel: () => void } {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let settled = false;
  const settle = (fn: () => void) => {
    if (settled) return;
    settled = true;
    fn();
  };

  const ready = new Promise<void>((resolve, reject) => {
    const label = ms % 1000 === 0 ? `${ms / 1000}s` : `${ms}ms`;
    timer = setTimeout(() => {
      settle(() => reject(new Error(`ready timeout (${label})`)));
    }, ms);
    emitter.once("ready", async (...args: any[]) => {
      if (settled) return;
      if (timer) clearTimeout(timer);
      try {
        await onReady?.(...args);
        settle(resolve);
      } catch (err) {
        settle(() => reject(err instanceof Error ? err : new Error(String(err))));
      }
    });
  });

  // A rejection nobody ever awaits still counts as unhandled — swallow it here.
  ready.catch(() => {});

  return {
    ready,
    cancel: () => {
      if (timer) clearTimeout(timer);
      settled = true;
    },
  };
}

/**
 * Abort a turn through a possibly stale ctx. Reading `.abort` on a stale ctx
 * already throws, so the whole access is guarded. Returns false when nothing
 * could be aborted (no ctx, or a ctx pi no longer accepts).
 */
export function tryAbort(ctxLike: unknown): boolean {
  try {
    const abort = (ctxLike as { abort?: () => void } | null | undefined)?.abort;
    if (typeof abort !== "function") return false;
    abort.call(ctxLike);
    return true;
  } catch {
    return false;
  }
}

/**
 * Cut a growing stream into Discord-sized chunks, preferring paragraph
 * boundaries. Returns the completed chunks plus the remainder still buffered.
 */
export function drainChunks(
  pending: string,
  limit: number,
  force = false,
): { chunks: string[]; rest: string } {
  const chunks: string[] = [];
  let s = pending;
  while (s.length >= limit) {
    const window = s.slice(0, limit);
    const cut = window.lastIndexOf("\n\n");
    const take = cut >= Math.floor(limit * 0.4) ? cut + 2 : limit;
    chunks.push(s.slice(0, take));
    s = s.slice(take);
  }
  if (force && s.trim()) {
    chunks.push(s);
    s = "";
  }
  return { chunks, rest: s };
}
