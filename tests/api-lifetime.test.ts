import { expect, test } from "bun:test";
import { MobileApiError } from "@takosjp/mobile-kit";
import { sendUserMessage, loadUserMessages } from "../src/api.ts";
const session = {
  product: "yurume" as const,
  hostUrl: "https://body.example",
  accessToken: "synthetic-yurume-body",
  tokenType: "Bearer",
  createdAt: "2026-11-04T00:00:00Z",
};
test("a known HTTP rejection survives a stalled error body and caller cancellation", async () => {
  let headers = false;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 30,
    fetch() {
      headers = true;
      return new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(new TextEncoder().encode('{"error":'));
          },
        }),
        { status: 401, headers: { "content-type": "application/json" } },
      );
    },
  });
  const abort = new AbortController();
  try {
    const pending = sendUserMessage(
      { ...session, hostUrl: server.url.origin },
      "alice",
      "hello",
      abort.signal,
    );
    for (const end = Date.now() + 1000; !headers && Date.now() < end;)
      await Bun.sleep(1);
    expect(headers).toBe(true);
    await Bun.sleep(20);
    abort.abort(Error("closed owner"));
    try {
      await pending;
      throw Error("expected HTTP rejection");
    } catch (cause) {
      expect(cause).toBeInstanceOf(MobileApiError);
      expect(cause).toMatchObject({
        status: 401,
        path: "/api/dm/user/alice/messages",
      });
    }
  } finally {
    server.stop(true);
  }
});

test("actual HTTP successful send headers with a stalled JSON body expire once within 15s", async () => {
  let writes = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 30,
    fetch(req) {
      if (req.method === "POST") {
        writes++;
        return new Response(
          new ReadableStream({
            start(c) {
              c.enqueue(new TextEncoder().encode('{"message":'));
            },
          }),
          { status: 201, headers: { "content-type": "application/json" } },
        );
      }
      return Response.json({ messages: [] });
    },
  });
  const start = Date.now();
  try {
    try {
      await sendUserMessage(
        { ...session, hostUrl: server.url.origin },
        "alice",
        "Maybe committed",
      );
      throw Error("expected deadline");
    } catch (cause) {
      expect(cause).toMatchObject({
        name: "YurumeetResponseError",
        uncertainSend: true,
      });
    }
    expect(writes).toBe(1);
    expect(Date.now() - start).toBeGreaterThanOrEqual(14500);
    expect(Date.now() - start).toBeLessThan(19000);
  } finally {
    server.stop(true);
  }
}, 20000);
test("caller cancellation after successful read headers aborts the body", async () => {
  let started = false;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 30,
    fetch() {
      started = true;
      return new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(new TextEncoder().encode('{"messages":'));
          },
        }),
        { headers: { "content-type": "application/json" } },
      );
    },
  });
  const abort = new AbortController();
  try {
    const pending = loadUserMessages(
      { ...session, hostUrl: server.url.origin },
      "alice",
      abort.signal,
    );
    for (const end = Date.now() + 1000; !started && Date.now() < end;)
      await Bun.sleep(1);
    expect(started).toBe(true);
    await Bun.sleep(20);
    abort.abort(Error("retired reader"));
    await expect(pending).rejects.toThrow("retired reader");
  } finally {
    server.stop(true);
  }
});
test("preaborted send dispatches zero requests", async () => {
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async () => {
    calls++;
    return Response.json({});
  }) as unknown as typeof fetch;
  const abort = new AbortController();
  abort.abort(Error("retired"));
  try {
    await expect(
      sendUserMessage(session, "alice", "No dispatch", abort.signal),
    ).rejects.toThrow();
    expect(calls).toBe(0);
  } finally {
    globalThis.fetch = original;
  }
});

test("stalled fetch that ignores AbortSignal rejects immediately on abort and cancels late response body", async () => {
  const original = globalThis.fetch;
  let resolveStalled!: (res: Response) => void;
  let lateBodyCancelled = false;
  globalThis.fetch = (() =>
    new Promise<Response>((resolve) => {
      resolveStalled = resolve;
    })) as unknown as typeof fetch;

  const abort = new AbortController();
  try {
    const pending = loadUserMessages(session, "alice", abort.signal);
    await Bun.sleep(10);
    abort.abort(new Error("stalled fetch cancelled"));
    await expect(pending).rejects.toThrow("stalled fetch cancelled");

    // When the stalled native fetch finally resolves later, its unread body MUST be cancelled.
    const lateStream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"messages":[]}'));
      },
      cancel() {
        lateBodyCancelled = true;
      },
    });
    resolveStalled(
      new Response(lateStream, {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    for (let i = 0; i < 40 && !lateBodyCancelled; i += 1) {
      await Promise.resolve();
    }
    expect(lateBodyCancelled).toBe(true);
  } finally {
    globalThis.fetch = original;
  }
});

test("stalled send fetch ignoring AbortSignal surfaces uncertainSend on abort and cancels late response body", async () => {
  const original = globalThis.fetch;
  let resolveStalled!: (res: Response) => void;
  let lateBodyCancelled = false;
  globalThis.fetch = (() =>
    new Promise<Response>((resolve) => {
      resolveStalled = resolve;
    })) as unknown as typeof fetch;

  const abort = new AbortController();
  try {
    const pending = sendUserMessage(session, "alice", "hello", abort.signal);
    await Bun.sleep(10);
    abort.abort(new Error("stalled send cancelled"));
    await expect(pending).rejects.toMatchObject({
      name: "YurumeetResponseError",
      uncertainSend: true,
    });

    const lateStream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"message":{}}'));
      },
      cancel() {
        lateBodyCancelled = true;
      },
    });
    resolveStalled(
      new Response(lateStream, {
        status: 201,
        headers: { "content-type": "application/json" },
      }),
    );
    for (let i = 0; i < 40 && !lateBodyCancelled; i += 1) {
      await Promise.resolve();
    }
    expect(lateBodyCancelled).toBe(true);
  } finally {
    globalThis.fetch = original;
  }
});

test("stalled HTTP error body ignoring AbortSignal preserves MobileApiError and cancels body on abort", async () => {
  const original = globalThis.fetch;
  let errorBodyCancelled = false;
  globalThis.fetch = (async () => {
    const stalledErrorStream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"error":'));
      },
      cancel() {
        errorBodyCancelled = true;
      },
    });
    return new Response(stalledErrorStream, {
      status: 403,
      headers: { "content-type": "application/json" },
    });
  }) as unknown as typeof fetch;

  const abort = new AbortController();
  try {
    const pending = sendUserMessage(session, "alice", "hello", abort.signal);
    await Bun.sleep(15);
    abort.abort(new Error("abort while reading 403 error body"));
    try {
      await pending;
      throw new Error("expected MobileApiError");
    } catch (cause) {
      expect(cause).toBeInstanceOf(MobileApiError);
      expect(cause).toMatchObject({
        status: 403,
        path: "/api/dm/user/alice/messages",
      });
    }
    for (let i = 0; i < 40 && !errorBodyCancelled; i += 1) {
      await Promise.resolve();
    }
    expect(errorBodyCancelled).toBe(true);
  } finally {
    globalThis.fetch = original;
  }
});

test("frozen HTTP 403 Response preserves MobileApiError through Proxy fallback and cancels stalled body", async () => {
  const original = globalThis.fetch;
  let errorBodyCancelled = false;
  globalThis.fetch = (async () => {
    const stalledErrorStream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"error":'));
      },
      cancel() {
        errorBodyCancelled = true;
      },
    });
    return Object.freeze(
      new Response(stalledErrorStream, {
        status: 403,
        headers: { "content-type": "application/json" },
      }),
    );
  }) as unknown as typeof fetch;

  const abort = new AbortController();
  try {
    const pending = sendUserMessage(session, "alice", "hello", abort.signal);
    await Bun.sleep(15);
    abort.abort(new Error("abort frozen 403"));
    try {
      await pending;
      throw new Error("expected MobileApiError");
    } catch (cause) {
      expect(cause).toBeInstanceOf(MobileApiError);
      expect(cause).toMatchObject({ status: 403 });
    }
    for (let i = 0; i < 40 && !errorBodyCancelled; i += 1) {
      await Promise.resolve();
    }
    expect(errorBodyCancelled).toBe(true);
  } finally {
    globalThis.fetch = original;
  }
});

test("custom json() method on stalled Response cancels body on abort", async () => {
  const original = globalThis.fetch;
  for (const mode of ["custom-reader", "custom-untouched"] as const) {
    let bodyCancelled = false;
    globalThis.fetch = (async () => {
      const stalledStream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"messages":'));
        },
        cancel() {
          bodyCancelled = true;
        },
      });
      const res = new Response(stalledStream, {
        status: 200,
        headers: { "content-type": "application/json" },
      });
      if (mode === "custom-reader") {
        res.json = async () => {
          const reader = res.body!.getReader();
          for (;;) {
            const { done } = await reader.read();
            if (done) break;
          }
          return { messages: [] };
        };
      } else {
        res.json = () => new Promise<unknown>(() => {});
      }
      return res;
    }) as unknown as typeof fetch;

    const abort = new AbortController();
    try {
      const pending = loadUserMessages(session, "alice", abort.signal);
      await Bun.sleep(15);
      abort.abort(new Error(`abort ${mode}`));
      await expect(pending).rejects.toThrow(`abort ${mode}`);
      for (let i = 0; i < 40 && !bodyCancelled; i += 1) {
        await Promise.resolve();
      }
      expect(bodyCancelled).toBe(true);
    } finally {
      globalThis.fetch = original;
    }
  }
});

test("frozen Response with own bound json() and bound custom json() both decode cleanly", async () => {
  const original = globalThis.fetch;
  try {
    // 1) Frozen HTTP 200 Response with an own bound json() must not hit Proxy invariant TypeError.
    globalThis.fetch = (async () => {
      const res = Response.json({ messages: [] });
      res.json = res.json.bind(res);
      return Object.freeze(res);
    }) as unknown as typeof fetch;
    expect(await loadUserMessages(session, "alice")).toEqual([]);

    // 2) Bound custom method named "json" must be invoked rather than bypassed.
    let customCalls = 0;
    globalThis.fetch = (async () => {
      const res = Response.json({ envelope: { messages: [] } });
      const raw = res.json.bind(res);
      async function json() {
        customCalls += 1;
        return ((await raw()) as { envelope: { messages: unknown[] } }).envelope;
      }
      res.json = json.bind(res);
      return Object.freeze(res);
    }) as unknown as typeof fetch;
    expect(await loadUserMessages(session, "alice")).toEqual([]);
    expect(customCalls).toBe(1);

    // 3) Synchronous throw inside custom json() after acquiring reader restores getReader and cancels stream.
    let syncCancelled = false;
    let bodyRef: ReadableStream<Uint8Array> | null = null;
    let origGetReader: unknown;
    globalThis.fetch = (async () => {
      const res = new Response(
        new ReadableStream({
          cancel() {
            syncCancelled = true;
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
      bodyRef = res.body;
      origGetReader = res.body?.getReader;
      res.json = function json(this: Response) {
        this.body!.getReader();
        throw new Error("sync decode failed");
      }.bind(res);
      return Object.freeze(res);
    }) as unknown as typeof fetch;
    await expect(loadUserMessages(session, "alice")).rejects.toThrow("sync decode failed");
    for (let i = 0; i < 40 && !syncCancelled; i += 1) {
      await Promise.resolve();
    }
    expect(syncCancelled).toBe(true);
    expect(bodyRef!.getReader as unknown).toBe(origGetReader);
  } finally {
    globalThis.fetch = original;
  }
});

test("already-fulfilled HTTP 403 immediately before synchronous abort still preserves MobileApiError", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (() =>
    Promise.resolve(
      new Response('{"error":"forbidden"}', {
        status: 403,
        headers: { "content-type": "application/json" },
      }),
    )) as unknown as typeof fetch;

  const abort = new AbortController();
  try {
    const pending = sendUserMessage(session, "alice", "hello", abort.signal);
    abort.abort(new Error("synchronous abort right after fulfilled 403"));
    try {
      await pending;
      throw new Error("expected MobileApiError");
    } catch (cause) {
      expect(cause).toBeInstanceOf(MobileApiError);
      expect(cause).toMatchObject({ status: 403 });
    }
  } finally {
    globalThis.fetch = original;
  }
});
