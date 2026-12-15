import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type ViteDevServer } from "vite";
import solid from "vite-plugin-solid";
import type { MobileSecureStore, MobileSession, NativeBridge } from "@takosjp/mobile-kit";
import { createTalkController } from "../src/talk-controller.ts";
import { createTalkRecoveryStore, type TalkRecoveryDraft } from "../src/talk-recovery.ts";
import { talkNotificationRequest } from "../src/talk-notification.ts";
import type { TalkContact, TalkMessage } from "../src/api.ts";
import { observedInitAck, observedMessageAck } from "./talk-read-fixture.ts";

const originalFetch = globalThis.fetch;
const controllers: ReturnType<typeof createTalkController>[] = [];
afterEach(() => {
  controllers.splice(0).forEach((c) => c.dispose());
  globalThis.fetch = originalFetch;
});

const session: MobileSession = {
  product: "yurume",
  hostUrl: "https://remediation.example",
  accessToken: "synthetic-remediation-token",
  tokenType: "Bearer",
  createdAt: "2026-12-01T00:00:00Z",
};
const me = "https://remediation.example/users/me";
const alice: TalkContact = {
  type: "user",
  ap_id: "https://peer.example/users/alice",
  preferred_username: "alice",
  name: "Alice",
  icon_url: null,
  last_message: null,
  last_message_at: null,
  unread_count: 0,
};
const room: TalkContact = {
  ...alice,
  type: "community",
  ap_id: "https://remediation.example/groups/room",
  preferred_username: "room",
  name: "Room",
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeMessage(index: number, overrides: Partial<TalkMessage> = {}): TalkMessage {
  return {
    id: `msg-${String(index).padStart(3, "0")}`,
    content: `Message ${index}`,
    created_at: "2026-12-01T00:00:00.000Z",
    sender: { ap_id: alice.ap_id, preferred_username: "alice", name: "Alice" },
    ...overrides,
  };
}

// --- P1-YM1: Verify sender and normalized content on text-only send ACKs ---
for (const contact of [alice, room]) {
  for (const mismatch of ["sender", "content"] as const) {
    test(`P1-YM1: text-only ${contact.type} send with mismatched ${mismatch} marks uncertain and retains draft`, async () => {
      let posts = 0;
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const path = new URL(String(input)).pathname;
        if (path.endsWith("/read-observed/init")) return observedInitAck();
        if (path.endsWith("/read-observed")) return observedMessageAck(init);
        if (init?.method === "POST") {
          posts += 1;
          return Response.json({
            message: {
              id: "mismatched-ack",
              content: mismatch === "content" ? "Different text" : "Hello world",
              created_at: "2026-12-01T00:00:00Z",
              sender: {
                ap_id: mismatch === "sender" ? "https://evil.example/users/other" : me,
                preferred_username: "me",
                name: "Me",
              },
            },
          });
        }
        return Response.json({ messages: [], has_more: false });
      }) as typeof fetch;

      const c = createTalkController({
        session,
        actorApId: me,
        refreshHome: async () => {},
        observedMessageIds: () => [],
      });
      controllers.push(c);
      await c.open(contact);
      c.setDraft("  Hello world  ");
      await c.send();
      await c.send();
      expect(posts).toBe(1);
      expect(c.state()).toMatchObject({
        content: "  Hello world  ",
        uncertain: true,
        canSend: false,
        messages: [],
      });
    });
  }
}

test("P1-YM1: text-only send accepts server-trimmed normalized content from matching sender", async () => {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input)).pathname;
    if (path.endsWith("/read-observed/init")) return observedInitAck();
    if (path.endsWith("/read-observed")) return observedMessageAck(init);
    if (init?.method === "POST") {
      return Response.json({
        message: {
          id: "trimmed-ack",
          content: "Hello trimmed",
          created_at: "2026-12-01T00:00:00Z",
          sender: { ap_id: me, preferred_username: "me", name: "Me" },
        },
      });
    }
    return Response.json({ messages: [], has_more: false });
  }) as typeof fetch;

  const c = createTalkController({
    session,
    actorApId: me,
    refreshHome: async () => {},
    observedMessageIds: () => [],
  });
  controllers.push(c);
  await c.open(alice);
  c.setDraft("  Hello trimmed  ");
  await c.send();
  expect(c.state()).toMatchObject({ content: "", uncertain: false, error: "" });
  expect(c.state().messages.map((m) => m.id)).toEqual(["trimmed-ack"]);
});

// --- P1-YM2: peerSendUnresolved checks recovered drafts and awaits recovery load ---
test("P1-YM2: showRequests awaits slow recovery load and blocks rejecting a peer with an unopened recovered uncertain send", async () => {
  const values = new Map<string, string>();
  const holdRead = deferred<void>();
  const readStarted = deferred<void>();
  let hold = false;
  const store: MobileSecureStore = {
    kind: "secure",
    async get(key) {
      if (hold) {
        hold = false;
        readStarted.resolve();
        await holdRead.promise;
      }
      return values.get(key);
    },
    async set(key, value) { values.set(key, value); },
    async delete(key) { values.delete(key); },
  };
  const recovery = createTalkRecoveryStore({
    store,
    scope: { product: "yurume", hostUrl: session.hostUrl, actorApId: me },
  });
  const uncertainDraft: TalkRecoveryDraft = {
    contact: { type: "user", apId: alice.ap_id },
    content: "next draft",
    attachments: [],
    sendState: "uncertain",
    intent: { attemptId: "attempt-1", content: "maybe sent", attachments: [] },
  };
  await recovery.save([uncertainDraft]);

  let rejectCalls = 0;
  const reqItem = {
    id: "req-1",
    sender: { ...alice, icon_url: null },
    content: "Hi",
    created_at: "2026-12-01T00:00:00Z",
  };
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const path = new URL(String(input)).pathname;
    if (path === "/api/dm/requests") return Response.json({ requests: [reqItem] });
    if (path === "/api/dm/requests/reject-pending") {
      rejectCalls += 1;
      return Response.json({ success: true });
    }
    throw new Error(`Unexpected ${path}`);
  }) as typeof fetch;

  hold = true;
  const c = createTalkController({
    session,
    actorApId: me,
    recovery,
    refreshHome: async () => {},
    observedMessageIds: () => [],
  });
  controllers.push(c);

  const showing = c.showRequests();
  await readStarted.promise;
  // Requests list publishes immediately without being blocked by slow storage recovery,
  // while rejection stays fail-closed until recovery finishes.
  await showing;
  expect(c.state().requests?.needsRefresh).toBe(false);
  expect(c.state().requests?.loading).toBe(false);
  expect(c.state().requests?.items).toHaveLength(1);
  expect(c.state().recovery?.ready).toBe(false);

  c.confirmRejectRequest(c.state().requests!.items[0]!);
  await c.rejectRequest();
  expect(c.state().requests?.confirmation).toBeUndefined();
  expect(c.state().requests?.error).toContain("拒否できません");
  expect(rejectCalls).toBe(0);

  // Once slow recovery settles, the unopened recovered uncertain send still blocks rejection.
  holdRead.resolve();
  for (let i = 0; i < 40 && !c.state().recovery?.ready; i += 1) {
    await Promise.resolve();
  }
  expect(c.state().recovery?.ready).toBe(true);
  c.confirmRejectRequest(c.state().requests!.items[0]!);
  await c.rejectRequest();
  expect(c.state().requests?.confirmation).toBeUndefined();
  expect(c.state().requests?.error).toContain("送信結果");
  expect(rejectCalls).toBe(0);
});

test("P1-YM2: failed recovery load fails closed and blocks request rejection", async () => {
  let rejectCalls = 0;
  const reqItem = {
    id: "req-2",
    sender: { ...alice, icon_url: null },
    content: "Hi",
    created_at: "2026-12-01T00:00:00Z",
  };
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const path = new URL(String(input)).pathname;
    if (path === "/api/dm/requests") return Response.json({ requests: [reqItem] });
    if (path === "/api/dm/requests/reject-pending") {
      rejectCalls += 1;
      return Response.json({ success: true });
    }
    throw new Error(`Unexpected ${path}`);
  }) as typeof fetch;

  const store: MobileSecureStore = {
    kind: "secure",
    async get() { throw new Error("storage offline"); },
    async set() {},
    async delete() {},
  };
  const recovery = createTalkRecoveryStore({
    store,
    scope: { product: "yurume", hostUrl: session.hostUrl, actorApId: me },
  });
  const c = createTalkController({
    session,
    actorApId: me,
    recovery,
    refreshHome: async () => {},
    observedMessageIds: () => [],
  });
  controllers.push(c);

  await c.showRequests();
  expect(c.state().recovery?.ready).toBe(false);
  c.confirmRejectRequest(c.state().requests!.items[0]!);
  await c.rejectRequest();
  expect(c.state().requests?.confirmation).toBeUndefined();
  expect(c.state().requests?.error).toContain("拒否できません");
  expect(rejectCalls).toBe(0);
});

// --- P1-YM3: mergeLatest never anchors pagination continuity on locally appended sent messages ---
test("P1-YM3: mergeLatest creates a gap instead of silently skipping messages when a locally sent ACK is the oldest row on a newer page", async () => {
  let scheduled: (() => void) | undefined;
  let phase: "initial" | "burst" = "initial";
  const sentAck = makeMessage(15, {
    content: "My sent message",
    sender: { ap_id: me, preferred_username: "me", name: "Me" },
  });
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/read-observed/init")) return observedInitAck();
    if (url.pathname.endsWith("/read-observed")) return observedMessageAck(init);
    if (init?.method === "POST" && url.pathname.endsWith("/messages")) {
      return Response.json({ message: sentAck });
    }
    const before = url.searchParams.get("before");
    if (before) {
      return Response.json({
        messages: Array.from({ length: 12 }, (_, i) => makeMessage(3 + i)),
        has_more: true,
      });
    }
    if (phase === "initial") {
      return Response.json({
        messages: [makeMessage(1), makeMessage(2), makeMessage(3)],
        has_more: false,
      });
    }
    // Newer server page starts at sentAck (msg-015) and has_more: true,
    // leaving msg-004..msg-014 unseen between msg-003 and msg-015.
    return Response.json({
      messages: [sentAck, ...Array.from({ length: 49 }, (_, i) => makeMessage(16 + i))],
      has_more: true,
    });
  }) as typeof fetch;

  const c = createTalkController({
    session,
    actorApId: me,
    refreshHome: async () => {},
    observedMessageIds: () => c.state().messages.map((m) => m.id),
    receive: {
      isForeground: () => true,
      schedule: (work) => {
        scheduled = work;
        return () => { if (scheduled === work) scheduled = undefined; };
      },
    },
  });
  controllers.push(c);
  await c.open(alice);
  c.setDraft("My sent message");
  await c.send();
  expect(c.state().messages.map((m) => m.id)).toEqual(["msg-001", "msg-002", "msg-003", "msg-015"]);

  phase = "burst";
  const tick = scheduled;
  scheduled = undefined;
  tick?.();
  for (let i = 0; i < 60 && c.state().gaps.length === 0; i += 1) {
    await Promise.resolve();
  }

  // A gap MUST be exposed before msg-015 because msg-015 was only locally appended,
  // not received from a contiguous server page.
  expect(c.state().gaps).toEqual([{ beforeId: "msg-015", canLoad: true }]);
  await c.loadGap("msg-015");
  expect(c.state().gaps).toEqual([]);
  expect(c.state().messages.map((m) => m.id)).toEqual(
    Array.from({ length: 64 }, (_, i) => makeMessage(i + 1).id),
  );
});

test("P1-YM3: loadOlder reconciles a locally confirmed send into its true chronological position", async () => {
  let scheduled: (() => void) | undefined;
  let pollCount = 0;
  const sentAck = makeMessage(15, {
    content: "Sent in empty chat",
    sender: { ap_id: me, preferred_username: "me", name: "Me" },
  });
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/read-observed/init")) return observedInitAck();
    if (url.pathname.endsWith("/read-observed")) return observedMessageAck(init);
    if (init?.method === "POST" && url.pathname.endsWith("/messages")) {
      return Response.json({ message: sentAck });
    }
    if (url.searchParams.has("before")) {
      return Response.json({
        messages: [...Array.from({ length: 14 }, (_, i) => makeMessage(i + 1)), sentAck],
        has_more: false,
      });
    }
    pollCount += 1;
    if (pollCount === 1) {
      return Response.json({ messages: [], has_more: false });
    }
    return Response.json({
      messages: Array.from({ length: 50 }, (_, i) => makeMessage(16 + i)),
      has_more: true,
    });
  }) as typeof fetch;

  const c = createTalkController({
    session,
    actorApId: me,
    refreshHome: async () => {},
    observedMessageIds: () => c.state().messages.map((m) => m.id),
    receive: {
      isForeground: () => true,
      schedule: (work) => {
        scheduled = work;
        return () => { if (scheduled === work) scheduled = undefined; };
      },
    },
  });
  controllers.push(c);

  await c.open(alice);
  c.setDraft("Sent in empty chat");
  await c.send();
  expect(c.state().messages.map((m) => m.id)).toEqual(["msg-015"]);

  // Next poll returns 16..65 (has_more: true) before msg-015 appears on an older page.
  const firstPoll = scheduled;
  scheduled = undefined;
  firstPoll?.();
  for (let i = 0; i < 60 && !c.state().hasMore; i += 1) {
    await Promise.resolve();
  }
  expect(c.state().hasMore).toBe(true);

  // Loading older history (1..15) must place msg-015 at index 14 (NOT stranded at tail).
  await c.loadOlder();
  expect(c.state().messages.map((m) => m.id)).toEqual(
    Array.from({ length: 65 }, (_, i) => makeMessage(i + 1).id),
  );
  expect(c.state().hasMore).toBe(false);

  // Subsequent poll must keep msg-015 at index 14 with zero errors or gaps.
  const secondPoll = scheduled as (() => void) | undefined;
  scheduled = undefined;
  secondPoll?.();
  for (let i = 0; i < 60 && pollCount < 3; i += 1) {
    await Promise.resolve();
  }
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
  expect(c.state().error).toBe("");
  expect(c.state().gaps).toEqual([]);
  expect(c.state().messages.map((m) => m.id)).toEqual(
    Array.from({ length: 65 }, (_, i) => makeMessage(i + 1).id),
  );
});

// --- P1-YM4: readObservedInitialized re-runs read-observed/init on foreground recovery until it succeeds ---
test("P1-YM4: foreground recovery and manual refresh re-run read-observed/init until it succeeds", async () => {
  let initStatus = 503;
  const calls: string[] = [];
  let settleCount = 0;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input)).pathname;
    calls.push(`${init?.method ?? "GET"} ${path}`);
    if (path.endsWith("/read-observed/init")) {
      return initStatus === 200
        ? observedInitAck()
        : Response.json({ error: "unavailable" }, { status: initStatus });
    }
    if (path.endsWith("/read-observed")) return observedMessageAck(init);
    return Response.json({ messages: [makeMessage(1)], has_more: false });
  }) as typeof fetch;

  const c = createTalkController({
    session,
    actorApId: me,
    refreshHome: async () => { settleCount += 1; },
    observedMessageIds: () => c.state().messages.map((m) => m.id),
    receive: { isForeground: () => true, schedule: () => () => {} },
  });
  controllers.push(c);

  // Initial open fails on read-observed/init.
  await c.open(alice);
  expect(c.state().messages).toEqual([]);
  expect(c.state().error).not.toBe("");
  expect(calls.some((call) => call.includes("/messages"))).toBe(false);

  // First foreground recovery still sees 404 -> must fail closed without GET /messages or POST /read-observed.
  initStatus = 404;
  c.foregroundChanged();
  for (let i = 0; i < 60 && calls.filter((call) => call.endsWith("/read-observed/init")).length < 2; i += 1) {
    await Promise.resolve();
  }
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
  expect(calls.filter((call) => call.endsWith("/read-observed/init"))).toHaveLength(2);
  expect(calls.some((call) => call.includes("/messages"))).toBe(false);
  expect(calls.some((call) => call.endsWith("/read-observed"))).toBe(false);

  // Once init recovers, foreground recovery runs init -> GET /messages -> POST /read-observed.
  initStatus = 200;
  c.foregroundChanged();
  for (let i = 0; i < 60 && settleCount < 1; i += 1) {
    await Promise.resolve();
  }
  expect(calls.filter((call) => call.endsWith("/read-observed/init"))).toHaveLength(3);
  expect(c.state().messages).toHaveLength(1);
  expect(c.state().error).toBe("");
  expect(calls.filter((call) => call.endsWith("/read-observed"))).toHaveLength(1);

  // Subsequent refresh does NOT redundantly re-run init for this conversation lifetime.
  const prevCalls = calls.length;
  c.foregroundChanged();
  for (let i = 0; i < 60 && calls.length === prevCalls; i += 1) {
    await Promise.resolve();
  }
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
  expect(calls.filter((call) => call.endsWith("/read-observed/init"))).toHaveLength(3);
});

test("P1-YM4: foreground recovery after failed init unlocks explicit review confirmation for a restored uncertain send", async () => {
  const values = new Map<string, string>();
  const store: MobileSecureStore = {
    kind: "secure",
    async get(key) { return values.get(key); },
    async set(key, value) { values.set(key, value); },
    async delete(key) { values.delete(key); },
  };
  const recovery = createTalkRecoveryStore({
    store,
    scope: { product: "yurume", hostUrl: session.hostUrl, actorApId: me },
  });
  await recovery.save([
    {
      contact: { type: "user", apId: alice.ap_id },
      content: "uncertain restored",
      attachments: [],
      sendState: "uncertain",
      intent: { attemptId: "attempt-ym4", content: "uncertain restored", attachments: [] },
    },
  ]);

  let initStatus = 503;
  let homeRefreshes = 0;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input)).pathname;
    if (path.endsWith("/read-observed/init")) {
      return initStatus === 200
        ? observedInitAck()
        : Response.json({ error: "unavailable" }, { status: initStatus });
    }
    if (path.endsWith("/read-observed")) return observedMessageAck(init);
    return Response.json({ messages: [makeMessage(1)], has_more: false });
  }) as typeof fetch;

  const c = createTalkController({
    session,
    actorApId: me,
    recovery,
    refreshHome: async () => { homeRefreshes += 1; },
    observedMessageIds: () => c.state().messages.map((m) => m.id),
    receive: { isForeground: () => true, schedule: () => () => {} },
  });
  controllers.push(c);

  await c.open(alice);
  expect(c.state().uncertain).toBe(true);
  expect(c.state().recovery?.canConfirmReview).toBe(false);

  initStatus = 200;
  c.foregroundChanged();
  for (let i = 0; i < 60 && homeRefreshes < 1; i += 1) {
    await Promise.resolve();
  }

  expect(c.state().error).toBe("");
  expect(c.state().uncertain).toBe(true);
  expect(c.state().recovery?.canConfirmReview).toBe(true);
  await c.confirmRecoveryReview();
  expect(c.state().uncertain).toBe(false);
});

// --- P2-1: Do NOT persist empty snapshots on backgrounding & never lock on expired empty snapshots ---
test("P2-1: backgrounding with no drafts writes nothing and an 8-day-old empty snapshot does not lock composing", async () => {
  const values = new Map<string, string>();
  let writes = 0;
  let now = Date.UTC(2026, 11, 1);
  const store: MobileSecureStore = {
    kind: "secure",
    async get(key) { return values.get(key); },
    async set(key, value) { writes += 1; values.set(key, value); },
    async delete(key) { values.delete(key); },
  };
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const path = new URL(String(input)).pathname;
    if (path.endsWith("/read-observed/init")) return observedInitAck();
    return Response.json({ messages: [], has_more: false });
  }) as typeof fetch;

  const recovery = createTalkRecoveryStore({
    store,
    scope: { product: "yurume", hostUrl: session.hostUrl, actorApId: me },
    now: () => now,
  });
  const c = createTalkController({
    session,
    actorApId: me,
    recovery,
    refreshHome: async () => {},
    observedMessageIds: () => [],
  });
  controllers.push(c);
  await c.open(alice);
  // Backgrounding without typing anything must not persist an empty snapshot.
  await c.flushRecovery();
  expect(writes).toBe(0);
  expect(values.size).toBe(0);

  // Even if an empty snapshot was written earlier (e.g. after clearing a previous draft),
  // expiring 8 days later must NOT lock composing behind expired-draft review.
  await recovery.save([{ contact: { type: "user", apId: alice.ap_id }, content: "temp", attachments: [], sendState: "draft" }]);
  await recovery.save([]);
  now += 8 * 86400_000;
  const fresh = createTalkController({
    session,
    actorApId: me,
    recovery,
    refreshHome: async () => {},
    observedMessageIds: () => [],
  });
  controllers.push(fresh);
  await fresh.open(alice);
  expect(fresh.state().recovery).toMatchObject({ ready: true, error: "", canReviewExpired: false });
  fresh.setDraft("Can compose freely");
  expect(fresh.state().canSend).toBe(true);
});

// --- P2-2: Separate abort controller for loadOlder so it never aborts initial read-ACK or suspends polling ---
test("P2-2: loadOlder during in-flight initial read-ACK does not abort ACK or permanently suspend live polling", async () => {
  const ackHeld = deferred<Response>();
  const ackStarted = deferred<void>();
  let ackSignal: AbortSignal | undefined;
  let scheduled: (() => void) | undefined;
  let latestReads = 0;

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/read-observed/init")) return observedInitAck();
    if (url.pathname.endsWith("/read-observed")) {
      ackSignal = init?.signal ?? undefined;
      ackStarted.resolve();
      return ackHeld.promise;
    }
    if (url.searchParams.has("before")) {
      return Response.json({ messages: [makeMessage(1)], has_more: false });
    }
    latestReads += 1;
    return Response.json({
      messages: latestReads === 1 ? [makeMessage(2)] : [makeMessage(2), makeMessage(3)],
      has_more: true,
    });
  }) as typeof fetch;

  const c = createTalkController({
    session,
    actorApId: me,
    refreshHome: async () => {},
    observedMessageIds: () => c.state().messages.map((m) => m.id),
    receive: {
      isForeground: () => true,
      schedule: (work) => {
        scheduled = work;
        return () => { if (scheduled === work) scheduled = undefined; };
      },
    },
  });
  controllers.push(c);

  const opening = c.open(alice);
  await ackStarted.promise;
  expect(c.state().loading).toBe(false);

  // User triggers loadOlder while initial read-ACK is still in flight.
  await c.loadOlder();
  expect(ackSignal?.aborted).toBe(false);
  // Polling must NOT be scheduled while initial read-ACK is still in flight (prevents duplicate ACKs).
  expect(scheduled).toBeUndefined();

  ackHeld.resolve(Response.json({ success: true, message_ids: ["msg-002"] }));
  await opening;
  expect(c.state().error).toBe("");
  expect(c.state().messages.map((m) => m.id)).toEqual(["msg-001", "msg-002"]);

  // Live polling resumes cleanly once the initial read-ACK completes.
  expect(scheduled).toBeDefined();
  const tick = scheduled;
  scheduled = undefined;
  tick?.();
  for (let i = 0; i < 60 && c.state().messages.length < 3; i += 1) {
    await Promise.resolve();
  }
  expect(latestReads).toBe(2);
  expect(c.state().messages.map((m) => m.id)).toEqual(["msg-001", "msg-002", "msg-003"]);
});

// --- P2-3: Slow draft recovery in open() cannot override newer navigation (e.g. Requests) ---
test("P2-3: slow draft recovery in open() cannot override newer navigation to Requests", async () => {
  const recoveryGate = deferred<void>();
  const recoveryEntered = deferred<void>();
  const store: MobileSecureStore = {
    kind: "secure",
    async get() {
      recoveryEntered.resolve();
      await recoveryGate.promise;
      return undefined;
    },
    async set() {},
    async delete() {},
  };
  const recovery = createTalkRecoveryStore({
    store,
    scope: { product: "yurume", hostUrl: session.hostUrl, actorApId: me },
  });
  const reqItem = {
    id: "req-nav",
    sender: { ...alice, icon_url: null },
    content: "Hello",
    created_at: "2026-12-01T00:00:00Z",
  };
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const path = new URL(String(input)).pathname;
    if (path === "/api/dm/requests") return Response.json({ requests: [reqItem] });
    throw new Error(`Unexpected open fetch ${path}`);
  }) as typeof fetch;

  const c = createTalkController({
    session,
    actorApId: me,
    recovery,
    refreshHome: async () => {},
    observedMessageIds: () => [],
  });
  controllers.push(c);

  const slowOpen = c.open(alice);
  await recoveryEntered.promise;
  // User navigates to Requests while slow recovery is still running.
  const showingRequests = c.showRequests();
  recoveryGate.resolve();
  await Promise.all([slowOpen, showingRequests]);

  expect(c.state().requests?.visible).toBe(true);
  expect(c.state().selected).toBeUndefined();
});

// --- P2-4: Cancel pending notification navigation if backgrounded during draft-recovery wait ---
test("P2-4: moving to background during notification draft-recovery wait aborts navigation", async () => {
  let foreground = true;
  const recoveryGate = deferred<void>();
  const recoveryEntered = deferred<void>();
  const store: MobileSecureStore = {
    kind: "secure",
    async get() {
      recoveryEntered.resolve();
      await recoveryGate.promise;
      return undefined;
    },
    async set() {},
    async delete() {},
  };
  const recovery = createTalkRecoveryStore({
    store,
    scope: { product: "yurume", hostUrl: session.hostUrl, actorApId: me },
  });
  const calls: string[] = [];
  const eventId = "https://remote.example/events/bg-recovery";
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const path = new URL(String(input)).pathname;
    calls.push(path);
    if (path === "/api/dm/notification-target") {
      return Response.json({
        event_id: eventId,
        recipient_ap_id: me,
        target: { type: "user", ap_id: alice.ap_id },
      });
    }
    if (path.startsWith("/api/dm/contact/")) return Response.json({ contact: alice });
    throw new Error(`Should not open conversation in background: ${path}`);
  }) as typeof fetch;

  const c = createTalkController({
    session,
    actorApId: me,
    recovery,
    refreshHome: async () => {},
    observedMessageIds: () => [],
    receive: { isForeground: () => foreground, schedule: () => () => {} },
  });
  controllers.push(c);

  const req = talkNotificationRequest({
    session,
    kind: "tapped",
    notification: { data: { event_id: eventId } },
  })!;
  const opening = c.openNotification(req, me);
  await recoveryEntered.promise;

  // Move app to background while notification navigation is waiting for draft recovery.
  foreground = false;
  c.foregroundChanged();
  recoveryGate.resolve();
  await opening;

  expect(c.state().selected).toBeUndefined();
  expect(c.state().notification).toMatchObject({ loading: false });
  expect(c.state().notification?.error).not.toBe("");
  expect(calls.some((path) => path.endsWith("/messages"))).toBe(false);
});

// --- P2-5: Failed recovered-contact 404 or supersession clears notification.loading ---
test("P2-5: superseding notification lookup with a 404 recovered-contact open does not leave notification.loading stuck true", async () => {
  const values = new Map<string, string>();
  const store: MobileSecureStore = {
    kind: "secure",
    async get(key) { return values.get(key); },
    async set(key, value) { values.set(key, value); },
    async delete(key) { values.delete(key); },
  };
  const recovery = createTalkRecoveryStore({
    store,
    scope: { product: "yurume", hostUrl: session.hostUrl, actorApId: me },
  });
  await recovery.save([
    { contact: { type: "user", apId: alice.ap_id }, content: "saved", attachments: [], sendState: "draft" },
  ]);

  const notifGate = deferred<Response>();
  const notifEntered = deferred<void>();
  const eventId = "https://remote.example/events/superseded";
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const path = new URL(String(input)).pathname;
    if (path === "/api/dm/notification-target") {
      notifEntered.resolve();
      return notifGate.promise;
    }
    if (path.startsWith("/api/dm/contact/")) {
      return Response.json({ error: "not found" }, { status: 404 });
    }
    throw new Error(`Unexpected ${path}`);
  }) as typeof fetch;

  const c = createTalkController({
    session,
    actorApId: me,
    recovery,
    refreshHome: async () => {},
    observedMessageIds: () => [],
  });
  controllers.push(c);
  await c.restoreRecovery();

  const req = talkNotificationRequest({
    session,
    kind: "tapped",
    notification: { data: { event_id: eventId } },
  })!;
  const pendingNotif = c.openNotification(req, me);
  await notifEntered.promise;
  expect(c.state().notification?.loading).toBe(true);

  // User clicks openRecovered, whose contact lookup fails 404.
  await c.openRecovered(c.state().recovery!.drafts[0]!);
  notifGate.resolve(
    Response.json({
      event_id: eventId,
      recipient_ap_id: me,
      target: { type: "user", ap_id: alice.ap_id },
    }),
  );
  await pendingNotif;

  expect(c.state().notification?.loading ?? false).toBe(false);
  expect(c.state().notification).toBeUndefined();
  expect(c.state().recovery?.error).toContain("保存した相手を確認できませんでした");
});

test("P2-3/P2-5: openRecovered finishing first after a newer openNotification cannot override or dismiss the notification", async () => {
  const bob: TalkContact = {
    type: "user",
    ap_id: "https://peer.example/users/bob",
    preferred_username: "bob",
    name: "Bob",
    icon_url: null,
    last_message: null,
    last_message_at: null,
    unread_count: 0,
  };
  const values = new Map<string, string>();
  const store: MobileSecureStore = {
    kind: "secure",
    async get(key) { return values.get(key); },
    async set(key, value) { values.set(key, value); },
    async delete(key) { values.delete(key); },
  };
  const recovery = createTalkRecoveryStore({
    store,
    scope: { product: "yurume", hostUrl: session.hostUrl, actorApId: me },
  });
  await recovery.save([
    { contact: { type: "user", apId: alice.ap_id }, content: "saved for alice", attachments: [], sendState: "draft" },
  ]);

  const recoveredContactGate = deferred<Response>();
  const recoveredContactEntered = deferred<void>();
  const notifTargetGate = deferred<Response>();
  const notifTargetEntered = deferred<void>();
  const eventId = "https://remote.example/events/bob-wins";
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input)).pathname;
    if (path === `/api/dm/contact/${encodeURIComponent(alice.ap_id)}`) {
      recoveredContactEntered.resolve();
      return recoveredContactGate.promise;
    }
    if (path === "/api/dm/notification-target") {
      notifTargetEntered.resolve();
      return notifTargetGate.promise;
    }
    if (path === `/api/dm/contact/${encodeURIComponent(bob.ap_id)}`) {
      return Response.json({ contact: bob });
    }
    if (path.endsWith("/read-observed/init")) return observedInitAck();
    if (path.endsWith("/read-observed")) return observedMessageAck(init);
    if (path.endsWith("/messages")) return Response.json({ messages: [], has_more: false });
    throw new Error(`Unexpected ${path}`);
  }) as typeof fetch;

  const c = createTalkController({
    session,
    actorApId: me,
    recovery,
    refreshHome: async () => {},
    observedMessageIds: () => [],
  });
  controllers.push(c);
  await c.restoreRecovery();

  // Start opening recovered contact Alice first.
  const openingAlice = c.openRecovered(c.state().recovery!.drafts[0]!);
  await recoveredContactEntered.promise;

  // User then taps notification for Bob before Alice's contact lookup finishes.
  const req = talkNotificationRequest({
    session,
    kind: "tapped",
    notification: { data: { event_id: eventId } },
  })!;
  const openingBob = c.openNotification(req, me);
  await notifTargetEntered.promise;

  // Alice's stale contact lookup resolves FIRST -> MUST be ignored without dismissing Bob's notification!
  recoveredContactGate.resolve(Response.json({ contact: alice }));
  await openingAlice;
  expect(c.state().selected).toBeUndefined();
  expect(c.state().notification?.loading).toBe(true);

  // Bob's notification completes and opens Bob.
  notifTargetGate.resolve(
    Response.json({
      event_id: eventId,
      recipient_ap_id: me,
      target: { type: "user", ap_id: bob.ap_id },
    }),
  );
  await openingBob;
  expect(c.state().selected?.ap_id).toBe(bob.ap_id);
  expect(c.state().notification).toBeUndefined();
});

// --- P2-7: Visible sender display name on incoming community messages ---
let ssrServer: ViteDevServer;
let ssrScratch: string;
beforeAll(async () => {
  ssrScratch = await mkdtemp(join(tmpdir(), "yurumeet-remediations-ssr-"));
  ssrServer = await createServer({
    configFile: false,
    root: new URL("..", import.meta.url).pathname,
    cacheDir: ssrScratch,
    plugins: [solid({ ssr: true })],
    server: { middlewareMode: true, watch: null, hmr: false },
    ssr: { noExternal: ["@takosjp/mobile-kit"] },
  });
});
afterAll(async () => {
  await ssrServer?.close();
  if (ssrScratch) await rm(ssrScratch, { recursive: true, force: true });
});

test("P2-7: talkMessageSenderLabel renders display name on incoming community messages only", async () => {
  const { talkMessageSenderLabel } = (await ssrServer.ssrLoadModule(
    "/src/talk-screen.tsx",
  )) as typeof import("../src/talk-screen.tsx");
  const incomingNamed = makeMessage(1, {
    sender: { ap_id: alice.ap_id, preferred_username: "alice", name: "Alice Display" },
  });
  const incomingNoName = makeMessage(2, {
    sender: { ap_id: alice.ap_id, preferred_username: "alice_handle", name: "   " },
  });
  const outgoing = makeMessage(3, {
    sender: { ap_id: me, preferred_username: "me", name: "Me" },
  });

  expect(talkMessageSenderLabel(room, incomingNamed, me)).toBe("Alice Display");
  expect(talkMessageSenderLabel(room, incomingNoName, me)).toBe("alice_handle");
  expect(talkMessageSenderLabel(room, outgoing, me)).toBeUndefined();
  expect(talkMessageSenderLabel(alice, incomingNamed, me)).toBeUndefined();
});

// --- P2-6 (SSR verification of TalkHomeBridge cold-load failure UI) ---

test("P2-6: TalkHomeBridge renders error/retry UI on cold-load failure instead of hanging on storage check", async () => {
  const { renderToString } = await ssrServer.ssrLoadModule("solid-js/web") as {
    renderToString: (fn: () => unknown) => string;
  };
  const { createYurumeetMobileApp } = await ssrServer.ssrLoadModule("/src/mobile-app.tsx") as typeof import("../src/mobile-app.tsx");

  globalThis.fetch = (async () => Response.json({ error: "offline" }, { status: 503 })) as unknown as typeof fetch;

  const bridge: NativeBridge = {
    capabilities: {
      launchPayload: false, launchPayloadEvents: false, externalBrowser: false,
      inAppBrowser: false, qrScanner: false, localNotifications: false,
      pushNotifications: false, biometricAuth: false, callIntent: false,
      clipboardText: false, secureStorage: true, persistentStorage: true,
    },
    storage: {
      kind: "device-persistent",
      get: async () => undefined,
      set: async () => {},
      delete: async () => {},
    },
    secureStore: {
      kind: "secure",
      get: async () => undefined,
      set: async () => {},
      delete: async () => {},
    },
    getLaunchPayload: async () => undefined,
    openExternalUrl: async () => {},
  };

  const app = createYurumeetMobileApp(() => bridge);
  try {
    await expect(app.loadHome!(session)).rejects.toThrow();
    const html = renderToString(() =>
      app.renderHomeExtra!({
        session,
        home: undefined,
        refreshHome: async () => {},
        recoverHomeSession: async () => {},
        openHostRoute: async () => {},
        openExternalUrl: async () => {},
      }),
    );
    expect(html).toContain("トーク一覧を読み込めませんでした");
    expect(html).toContain("トーク一覧を再読み込み");
    expect(html).not.toContain("安全な下書き保存先を確認中…");
  } finally {
    await app.disposeAndroidBack();
  }
});

// --- Round 4 P1: Preserve gap metadata across failed reopens ---
test("R4-P1: failed reopen preserves gap metadata so foreground mergeLatest keeps gaps and blocks read ACK past the gap", async () => {
  let latestMode: "initial" | "burst" | "fail-reopen" | "recover-burst" | "clean-reopen" = "initial";
  let ackCalls = 0;
  let scheduled: (() => void) | undefined;

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/read-observed/init")) return observedInitAck();
    if (url.pathname.endsWith("/read-observed")) {
      ackCalls += 1;
      return observedMessageAck(init);
    }
    const before = url.searchParams.get("before");
    if (before?.endsWith("msg-056")) {
      return Response.json({
        messages: Array.from({ length: 50 }, (_, i) => makeMessage(6 + i)),
        has_more: true,
      });
    }
    if (before?.endsWith("msg-006")) {
      return Response.json({
        messages: Array.from({ length: 5 }, (_, i) => makeMessage(1 + i)),
        has_more: false,
      });
    }
    if (latestMode === "initial") {
      return Response.json({
        messages: Array.from({ length: 5 }, (_, i) => makeMessage(1 + i)),
        has_more: false,
      });
    }
    if (latestMode === "burst") {
      return Response.json({
        messages: Array.from({ length: 50 }, (_, i) => makeMessage(56 + i)),
        has_more: true,
      });
    }
    if (latestMode === "fail-reopen") {
      return Response.json({ error: "temporary outage" }, { status: 503 });
    }
    if (latestMode === "recover-burst") {
      return Response.json({
        messages: Array.from({ length: 50 }, (_, i) => makeMessage(57 + i)),
        has_more: true,
      });
    }
    return Response.json({
      messages: Array.from({ length: 50 }, (_, i) => makeMessage(57 + i)),
      has_more: true,
    });
  }) as typeof fetch;

  const c = createTalkController({
    session,
    actorApId: me,
    refreshHome: async () => {},
    observedMessageIds: () => c.state().messages.map((m) => m.id),
    receive: {
      isForeground: () => true,
      schedule: (work) => {
        scheduled = work;
        return () => { if (scheduled === work) scheduled = undefined; };
      },
    },
  });
  controllers.push(c);

  // 1) Initial open loads msgs 1..5 cleanly.
  await c.open(alice);
  expect(c.state().gaps).toEqual([]);
  const acksAfterInitial = ackCalls;

  // 2) Live poll jumps to msgs 56..105 -> creates an unfilled gap before msg-056.
  latestMode = "burst";
  const tick = scheduled;
  scheduled = undefined;
  tick?.();
  for (let i = 0; i < 60 && c.state().gaps.length === 0; i += 1) {
    await Promise.resolve();
  }
  expect(c.state().gaps).toEqual([{ beforeId: "msg-056", canLoad: true }]);
  expect(ackCalls).toBe(acksAfterInitial);

  // 3) Reopen fails on GET /messages (503) -> MUST preserve existing gap metadata!
  latestMode = "fail-reopen";
  await c.open(alice);
  expect(c.state().error).not.toBe("");
  expect(c.state().gaps).toEqual([{ beforeId: "msg-056", canLoad: true }]);

  // 4) Subsequent foreground refreshLatest merges msgs 57..106 on top of discontinuous history.
  // Gap before msg-056 MUST survive and read ACK MUST NOT advance past the gap!
  latestMode = "recover-burst";
  c.foregroundChanged();
  for (let i = 0; i < 60 && !c.state().messages.some((m) => m.id === "msg-106"); i += 1) {
    await Promise.resolve();
  }
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
  expect(c.state().error).toBe("");
  expect(c.state().gaps).toEqual([{ beforeId: "msg-056", canLoad: true }]);
  expect(ackCalls).toBe(acksAfterInitial);

  // 5) Gap remains loadable to recover missing messages 6..55 and 1..5.
  await c.loadGap("msg-056");
  expect(c.state().gaps).toEqual([{ beforeId: "msg-006", canLoad: true }]);

  // 6) When reopen succeeds while an unfilled gap still exists, fresh latest page clears the old gap.
  latestMode = "clean-reopen";
  await c.open(alice);
  expect(c.state().gaps).toEqual([]);
  expect(c.state().messages).toHaveLength(50);
});

test("R4-P1b: failed reopen preserves confirmed local send provenance so foreground recovery still detects history gaps", async () => {
  let phase: "initial" | "fail-reopen" | "burst" = "initial";
  const ackedIds: string[][] = [];

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/read-observed/init")) return observedInitAck();
    if (url.pathname.endsWith("/read-observed")) {
      ackedIds.push((JSON.parse(String(init?.body)) as { message_ids: string[] }).message_ids);
      return observedMessageAck(init);
    }
    if (init?.method === "POST" && url.pathname.endsWith("/messages")) {
      return Response.json({
        message: makeMessage(15, {
          content: "My local message",
          sender: { ap_id: me, preferred_username: "me", name: "Me" },
        }),
      });
    }
    if (phase === "initial") {
      return Response.json({
        messages: [makeMessage(1), makeMessage(2), makeMessage(3)],
        has_more: false,
      });
    }
    if (phase === "fail-reopen") {
      return Response.json({ error: "temporary outage" }, { status: 503 });
    }
    return Response.json({
      messages: Array.from({ length: 50 }, (_, i) => makeMessage(15 + i)),
      has_more: true,
    });
  }) as typeof fetch;

  const c = createTalkController({
    session,
    actorApId: me,
    refreshHome: async () => {},
    observedMessageIds: () => c.state().messages.map((m) => m.id),
    receive: { isForeground: () => true, schedule: () => () => {} },
  });
  controllers.push(c);

  await c.open(alice);
  const acksBeforeBurst = ackedIds.length;
  c.setDraft("My local message");
  await c.send();
  expect(c.state().messages.map((m) => m.id)).toEqual(["msg-001", "msg-002", "msg-003", "msg-015"]);

  // Reopen fails with 503 -> must preserve msg-015 in entry.confirmed so it is NOT treated as a contiguous server anchor.
  phase = "fail-reopen";
  await c.open(alice);
  expect(c.state().error).not.toBe("");

  // Foreground recovery returns msgs 15..64 -> MUST create a gap before msg-015 and NOT ACK past the gap!
  phase = "burst";
  c.foregroundChanged();
  for (let i = 0; i < 60 && c.state().messages.length < 53; i += 1) {
    await Promise.resolve();
  }
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
  expect(c.state().gaps).toEqual([{ beforeId: "msg-015", canLoad: true }]);
  expect(ackedIds.length).toBe(acksBeforeBurst);
});

test("R4-P2b: failed reopen after init on a previously opened conversation still sends observed read receipts on foreground recovery", async () => {
  let pageStatus = 200;
  let visible: string[] = ["msg-001"];
  const ackBatches: string[][] = [];

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input)).pathname;
    if (path.endsWith("/read-observed/init")) return observedInitAck();
    if (path.endsWith("/read-observed")) {
      ackBatches.push((JSON.parse(String(init?.body)) as { message_ids: string[] }).message_ids);
      return observedMessageAck(init);
    }
    if (pageStatus !== 200) {
      return Response.json({ error: "outage" }, { status: pageStatus });
    }
    return Response.json({ messages: [makeMessage(1), makeMessage(2)], has_more: false });
  }) as typeof fetch;

  const c = createTalkController({
    session,
    actorApId: me,
    refreshHome: async () => {},
    observedMessageIds: () => visible,
    receive: { isForeground: () => true, schedule: () => () => {} },
  });
  controllers.push(c);

  // First open succeeds (sets recoveryRead=true, acknowledges msg-001).
  await c.open(alice);
  expect(ackBatches).toEqual([["msg-001"]]);

  // Reopen succeeds at init, fails GET /messages (503).
  pageStatus = 503;
  await c.open(alice);
  expect(c.state().error).not.toBe("");

  // Foreground recovery returns the SAME message IDs [msg-001, msg-002] (arrived=false, recoveryRead already true).
  // Unacknowledged visible rows MUST still be acknowledged, and later readVisible() must acknowledge newly visible rows.
  pageStatus = 200;
  c.foregroundChanged();
  for (let i = 0; i < 60 && (ackBatches.length < 2 || c.state().refreshing); i += 1) {
    await Promise.resolve();
  }
  expect(ackBatches).toEqual([["msg-001"], ["msg-001"]]);

  visible = ["msg-001", "msg-002"];
  c.readVisible();
  for (let i = 0; i < 60 && ackBatches.length < 3; i += 1) {
    await Promise.resolve();
  }
  expect(ackBatches).toEqual([["msg-001"], ["msg-001"], ["msg-002"]]);
});

// --- Round 4 P2(a): Authoritative latest-page GET sets recoveryRead even when init already succeeded ---
test("R4-P2: foreground retry after open() init succeeded and GET /messages failed 503 unlocks canConfirmReview", async () => {
  const values = new Map<string, string>();
  const store: MobileSecureStore = {
    kind: "secure",
    async get(key) { return values.get(key); },
    async set(key, value) { values.set(key, value); },
    async delete(key) { values.delete(key); },
  };
  const recovery = createTalkRecoveryStore({
    store,
    scope: { product: "yurume", hostUrl: session.hostUrl, actorApId: me },
  });
  await recovery.save([
    {
      contact: { type: "user", apId: alice.ap_id },
      content: "restored after crash",
      attachments: [],
      sendState: "uncertain",
      intent: { attemptId: "attempt-r4-p2", content: "restored after crash", attachments: [] },
    },
  ]);

  let initCalls = 0;
  let pageStatus = 503;
  let homeRefreshes = 0;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input)).pathname;
    if (path.endsWith("/read-observed/init")) {
      initCalls += 1;
      return observedInitAck();
    }
    if (path.endsWith("/read-observed")) return observedMessageAck(init);
    if (pageStatus !== 200) {
      return Response.json({ error: "messages unavailable" }, { status: pageStatus });
    }
    return Response.json({ messages: [makeMessage(1)], has_more: false });
  }) as typeof fetch;

  const c = createTalkController({
    session,
    actorApId: me,
    recovery,
    refreshHome: async () => { homeRefreshes += 1; },
    observedMessageIds: () => c.state().messages.map((m) => m.id),
    receive: { isForeground: () => true, schedule: () => () => {} },
  });
  controllers.push(c);

  // open() succeeds at read-observed/init (setting readObservedInitialized=true) but fails GET /messages (503).
  await c.open(alice);
  expect(initCalls).toBe(1);
  expect(c.state().uncertain).toBe(true);
  expect(c.state().recovery?.canConfirmReview).toBe(false);
  expect(c.state().error).not.toBe("");

  // Foreground retry skips init (already initialized) and succeeds at GET /messages -> MUST unlock canConfirmReview!
  pageStatus = 200;
  c.foregroundChanged();
  for (let i = 0; i < 60 && homeRefreshes < 1; i += 1) {
    await Promise.resolve();
  }
  expect(initCalls).toBe(1);
  expect(c.state().error).toBe("");
  expect(c.state().messages).toHaveLength(1);
  expect(c.state().recovery?.canConfirmReview).toBe(true);

  await c.confirmRecoveryReview();
  expect(c.state().uncertain).toBe(false);
});
