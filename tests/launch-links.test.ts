import { expect, test } from "bun:test";
import {
  createMobileClientController,
  loadMobileSession,
  mobileSessionStorageKey,
  type FetchLike,
  type MobileSession,
  type NativeBridge,
} from "@takosjp/mobile-kit";
import { productAdapter } from "../src/product.ts";
import {
  createHostRouteHandoff,
  hostRouteNoticeFor,
  type HostRouteNotice,
} from "../src/host-route.ts";

// TASK-0119 step 5: what Takosumi sends and what this app does with it.
// Takosumi fills the trusted templates for this app (scheme `yurume`,
// package/bundle `com.yurumeet`, catalog product `yurumeet`) with the screen
// URL's origin, URL-encoded:
//   yurume://connect?host_url={origin}
//   yurume://connect?host_url={origin}&product=yurumeet
const A = "https://a.talk.example";
const B = "https://b.talk.example";

function takosumiConnectLink(origin: string, withProduct: boolean): string {
  const link = `yurume://connect?host_url=${encodeURIComponent(origin)}`;
  return withProduct ? `${link}&product=yurumeet` : link;
}

test("both Takosumi connect templates find the server and stop before sign-in", async () => {
  for (const withProduct of [false, true]) {
    const { controller } = setup();
    await controller.handleLaunchPayload(takosumiConnectLink(A, withProduct));
    expect(controller.getState().discovery?.hostUrl).toBe(A);
    expect(controller.getState().session).toBeUndefined();
    controller.stop();
  }
});

test("a connect link for another product is refused", async () => {
  const { controller } = setup();
  await controller.handleLaunchPayload(
    `yurume://connect?host_url=${encodeURIComponent(A)}&product=takos`,
  );
  expect(controller.getState().discovery).toBeUndefined();
  expect(controller.getState().status).toContain("product mismatch");
  controller.stop();
});

test("a connect link for another server while signed in asks and keeps the current session", async () => {
  const { controller, bridge } = setup();
  await signIn(controller, A);

  await controller.handleLaunchPayload(takosumiConnectLink(B, true));
  // Nothing switched: A is still in use and B is offered.
  expect(controller.getState().session?.hostUrl).toBe(A);
  expect(controller.getState().session?.accessToken).toBe("a.talk.example-session");
  expect(controller.getState().discovery?.hostUrl).toBe(B);

  // Choosing to sign in adds B without losing A.
  await controller.signInWithPassword("pw");
  expect(controller.getState().session?.hostUrl).toBe(B);
  const accountA = controller.getState().accounts.find((a) => a.hostUrl === A)!;
  await controller.switchAccount(accountA.id);
  expect(controller.getState().session?.accessToken).toBe("a.talk.example-session");
  expect(bridge.opened).toEqual([]);
  controller.stop();
});

test("dismissing the prompt for another server keeps the current session", async () => {
  const { controller } = setup();
  await signIn(controller, A);
  await controller.handleLaunchPayload(takosumiConnectLink(B, false));
  controller.cancelAddAccount();
  expect(controller.getState().discovery).toBeUndefined();
  expect(controller.getState().session?.hostUrl).toBe(A);
  controller.stop();
});

test("a connect link for the server in use just opens the app", async () => {
  const { controller, requests } = setup();
  await signIn(controller, A);
  const before = requests.length;
  await controller.handleLaunchPayload(takosumiConnectLink(A, true));
  expect(controller.getState().discovery).toBeUndefined();
  expect(controller.getState().session?.hostUrl).toBe(A);
  expect(requests.length).toBe(before);
  controller.stop();
});

test("route links open on the talk screen and never in a browser", async () => {
  const { controller, bridge, notices } = setup();
  await signIn(controller, A);

  await controller.handleLaunchPayload(`yurume://open?path=%2F&host_url=${encodeURIComponent(A)}`);
  expect(notices.at(-1)).toBeUndefined();
  // A Takosumi screen URL (`{url}`) is the server's own origin.
  await controller.handleLaunchPayload(`yurume://open?url=${encodeURIComponent(`${A}/`)}`);
  expect(notices.at(-1)).toBeUndefined();
  // The web client's talk tab is the same root.
  await controller.handleLaunchPayload("yurume://open?path=%2F%3Ftab%3Dtalk");
  expect(notices.at(-1)).toBeUndefined();
  await controller.handleLaunchPayload("yurume://open?path=%2Fbookmarks");
  expect(notices.at(-1)).toEqual({ hostUrl: A, path: "/bookmarks" });

  await controller.handleLaunchPayload("yurume://open?path=%2Fstories%3Fid%3D1");
  expect(notices.at(-1)).toEqual({ hostUrl: A, path: "/stories" });
  expect(controller.getState().pendingRoute).toBeUndefined();
  expect(bridge.opened).toEqual([]);
  controller.stop();
});

test("a route link waits for sign-in and then opens on that server", async () => {
  const { controller, notices } = setup();
  await controller.handleLaunchPayload(
    `yurume://open?path=%2Fnotifications&host_url=${encodeURIComponent(A)}`,
  );
  expect(controller.getState().discovery?.hostUrl).toBe(A);
  expect(notices).toEqual([]);
  await controller.signInWithPassword("pw");
  expect(controller.getState().session?.hostUrl).toBe(A);
  expect(notices.at(-1)).toEqual({ hostUrl: A, path: "/notifications" });
  controller.stop();
});

test("a route link for another saved server asks before switching", async () => {
  const { controller, notices } = setup();
  await signIn(controller, A);
  await controller.handleLaunchPayload(takosumiConnectLink(B, true));
  await controller.signInWithPassword("pw");
  expect(controller.getState().session?.hostUrl).toBe(B);

  await controller.handleLaunchPayload(
    `yurume://open?path=%2Fstories&host_url=${encodeURIComponent(A)}`,
  );
  expect(controller.getState().session?.hostUrl).toBe(B);
  expect(controller.getState().discovery?.hostUrl).toBe(A);
  expect(notices).toEqual([]);

  const accountA = controller.getState().accounts.find((a) => a.hostUrl === A)!;
  await controller.switchAccount(accountA.id);
  expect(controller.getState().session?.hostUrl).toBe(A);
  expect(notices.at(-1)).toEqual({ hostUrl: A, path: "/stories" });
  controller.stop();
});

test("unsafe route links are refused before anything opens", async () => {
  const { controller, bridge, notices } = setup();
  await signIn(controller, A);
  for (const link of [
    "yurume://open?path=%2F%5Cevil.example",
    "yurume://open?path=%2F%2Fevil.example",
    "yurume://open?url=javascript%3Aalert(1)",
    "yurume://open?path=%2Foauth%2Fcallback%3Fcode%3Dattacker",
    "yurume://open?path=%2F%23access_token%3Dt",
    `yurume://open?path=%2F&host_url=${encodeURIComponent("http://evil.example")}`,
    `yurume://open?url=${encodeURIComponent("https://evil.example/x")}&host_url=${encodeURIComponent(A)}`,
  ]) {
    await controller.handleLaunchPayload(link);
    expect(controller.getState().session?.hostUrl, link).toBe(A);
    expect(controller.getState().discovery, link).toBeUndefined();
    expect(controller.getState().pendingRoute, link).toBeUndefined();
  }
  expect(notices).toEqual([]);
  expect(bridge.opened).toEqual([]);
  controller.stop();
});

test("the route handoff refuses a URL on another server", async () => {
  const handoff = createHostRouteHandoff(() => {});
  await expect(
    handoff({ session: session(A), path: "/", url: `${B}/` }),
  ).rejects.toThrow("接続中のサーバーではありません");
});

test("a notice is shown only for the server it came from", () => {
  const notice: HostRouteNotice = { hostUrl: A, path: "/stories" };
  expect(hostRouteNoticeFor(notice, { hostUrl: A })).toBe(notice);
  expect(hostRouteNoticeFor(notice, { hostUrl: B })).toBeUndefined();
});

test("an install from before multi-account keeps its session after the update", async () => {
  const bridge = memoryBridge();
  const { fetch } = familyHosts();
  // The single-session shape and key that earlier releases stored.
  await bridge.secureStore!.set(
    mobileSessionStorageKey(productAdapter),
    JSON.stringify({
      hostUrl: A,
      product: "yurume",
      productEndpoints: { mobileLogout: "/api/auth/logout" },
      accessToken: "legacy-host-session",
      tokenType: "Bearer",
      createdAt: "2026-10-01T00:00:00.000Z",
      expiresAt: "2099-01-01T00:00:00.000Z",
    }),
  );
  const homes: string[] = [];
  const loadHome = async (current: MobileSession) => {
    homes.push(current.accessToken);
    return {};
  };
  const first = createMobileClientController({
    adapter: productAdapter, nativeBridge: bridge, fetch, loadHome,
  });
  await first.start();
  expect(first.getState().session?.accessToken).toBe("legacy-host-session");
  expect(first.getState().accounts.map((a) => a.hostUrl)).toEqual([A]);
  first.stop();

  // A second launch reads the migrated account, not the old key.
  const second = createMobileClientController({
    adapter: productAdapter, nativeBridge: bridge, fetch, loadHome,
  });
  await second.start();
  expect(second.getState().session?.accessToken).toBe("legacy-host-session");
  expect(homes).toEqual(["legacy-host-session", "legacy-host-session"]);
  second.stop();
});

function setup() {
  const bridge = memoryBridge();
  const { fetch, requests } = familyHosts();
  const notices: Array<HostRouteNotice | undefined> = [];
  const controller = createMobileClientController({
    adapter: productAdapter,
    nativeBridge: bridge,
    fetch,
    openHostRoute: createHostRouteHandoff((notice) => notices.push(notice)),
  });
  return { controller, bridge, requests, notices };
}

async function signIn(
  controller: ReturnType<typeof createMobileClientController>,
  hostUrl: string,
) {
  await controller.connectWithInput(hostUrl);
  await controller.signInWithPassword("pw");
  expect(controller.getState().session?.hostUrl).toBe(hostUrl);
}

function session(hostUrl: string): MobileSession {
  return {
    hostUrl,
    product: "yurume",
    accessToken: "t",
    tokenType: "Bearer",
    createdAt: "2026-10-30T00:00:00.000Z",
  };
}

/** Two Yurucommu family servers that each mint their own host session. */
function familyHosts(): { fetch: FetchLike; requests: string[] } {
  const requests: string[] = [];
  const fetch: FetchLike = async (input, init) => {
    const url = new URL(String(input));
    requests.push(`${init?.method ?? "GET"} ${url}`);
    if (url.pathname === "/.well-known/yurucommu") {
      return Response.json({
        product: "yurucommu",
        auth: { oidc: false, password: true },
        capabilities: ["client.yurume.messages.v1"],
        endpoints: {
          mobilePasswordLogin: "/api/auth/mobile/login",
          mobileLogout: "/api/auth/logout",
        },
      });
    }
    if (url.pathname === "/api/auth/mobile/login" && init?.method === "POST") {
      return Response.json({
        access_token: `${url.hostname}-session`,
        token_type: "Bearer",
        expires_in: 3600,
      });
    }
    return new Response(null, { status: 404 });
  };
  return { fetch, requests };
}

function memoryBridge(): NativeBridge & { readonly opened: string[] } {
  const secure = new Map<string, string>();
  const plain = new Map<string, string>();
  const opened: string[] = [];
  return {
    opened,
    capabilities: {
      launchPayload: true,
      launchPayloadEvents: false,
      externalBrowser: true,
      inAppBrowser: false,
      qrScanner: false,
      localNotifications: false,
      pushNotifications: false,
      biometricAuth: false,
      callIntent: false,
      clipboardText: false,
      secureStorage: true,
      persistentStorage: true,
    },
    storage: {
      kind: "device-persistent",
      get: async (key) => plain.get(key),
      set: async (key, value) => void plain.set(key, value),
      delete: async (key) => void plain.delete(key),
    },
    secureStore: {
      kind: "secure",
      get: async (key) => secure.get(key),
      set: async (key, value) => void secure.set(key, value),
      delete: async (key) => void secure.delete(key),
    },
    getLaunchPayload: async () => undefined,
    openExternalUrl: async (url) => void opened.push(url),
  };
}


test("consumer startup retries launch input after restoring this product's session", async () => {
  const bridge=memoryBridge();let reads=0,registered=0,live=0;
  await bridge.secureStore!.set(mobileSessionStorageKey(productAdapter),JSON.stringify({
    hostUrl:"https://saved.example",product:productAdapter.product,accessToken:"synthetic-saved-session",
    tokenType:"Bearer",createdAt:"2026-11-12T00:00:00.000Z",
  }));
  const failure=new Error("synthetic launch read failure after restore");
  const client=createMobileClientController({adapter:productAdapter,
    nativeBridge:{...bridge,capabilities:{...bridge.capabilities,launchPayloadEvents:true},
      getLaunchPayload:async()=>{if(++reads===1)throw failure;return undefined;},
      onLaunchPayload:async()=>{registered++;live++;return async()=>{await Promise.resolve();live--;};}},
    fetch:async()=>{throw new Error("external fetch forbidden");},loadHome:async()=>({ready:true}),homeLabel:"fixture",
  });
  try {
    await expect(client.start()).rejects.toBe(failure);
    expect(client.getState().session?.product).toBe(productAdapter.product);
    await client.start();expect(reads).toBe(2);expect(registered).toBe(2);expect(live).toBe(1);
    expect((await loadMobileSession({adapter:productAdapter,nativeBridge:bridge}))?.accessToken).toBe("synthetic-saved-session");
  } finally {client.stop();}
});

test("Takosumi install roundtrip opens system URL, verifies one-time nonce, rejects replays and foreign schemes, and preserves nonce across retry", async () => {
  const systemOpened: string[] = [];
  const baseBridge = memoryBridge();
  const bridge: NativeBridge = {
    ...baseBridge,
    async openSystemUrl(url) {
      systemOpened.push(url);
    },
  };
  let online = false;
  const { fetch } = familyHosts();
  const controller = createMobileClientController({
    adapter: productAdapter,
    nativeBridge: bridge,
    fetch: (input, init) =>
      online
        ? fetch(input, init)
        : Promise.resolve(new Response(null, { status: 503 })),
  });

  await controller.openHostCenter();
  expect(systemOpened).toHaveLength(1);
  const installUrl = new URL(systemOpened[0]!);
  expect(installUrl.origin + installUrl.pathname).toBe(
    "https://app.takosumi.com/install",
  );
  expect(installUrl.searchParams.get("git")).toBe(
    "https://github.com/takos-inc/yurumeet.git",
  );
  expect(installUrl.searchParams.get("path")).toBe("deploy/takoform-edge-v1");
  expect(installUrl.searchParams.get("product")).toBe("yurumeet");
  expect(installUrl.searchParams.get("return_uri")).toBe("yurume://connect");
  const nonce = installUrl.searchParams.get("handoff_nonce")!;
  expect(nonce).toMatch(/^[A-Za-z0-9._-]{16,128}$/);

  // Foreign scheme is refused without consuming the pending roundtrip nonce.
  await controller.handleLaunchPayload(
    `yurucommu://connect?host_url=${encodeURIComponent(A)}&product=yurumeet&handoff_nonce=${nonce}`,
  );
  expect(controller.getState().discovery).toBeUndefined();
  expect(controller.getState().roundtripVerified).toBe(false);

  // Transient 503 right after deploy keeps retry host and nonce intact.
  await controller.handleLaunchPayload(
    `yurume://connect?host_url=${encodeURIComponent(A)}&product=yurumeet&handoff_nonce=${nonce}`,
  );
  expect(controller.getState().connectionRetryHost).toBe(A);
  expect(controller.getState().connectInput).toBe(A);
  expect(controller.getState().roundtripVerified).toBe(false);

  online = true;
  await controller.connectKnownHost(controller.getState().connectionRetryHost!);
  expect(controller.getState().discovery?.hostUrl).toBe(A);
  expect(controller.getState().roundtripVerified).toBe(true);
  expect(controller.getState().session).toBeUndefined();

  // Replaying the same nonce a second time does not verify.
  await controller.handleLaunchPayload(
    `yurume://connect?host_url=${encodeURIComponent(A)}&product=yurumeet&handoff_nonce=${nonce}`,
  );
  expect(controller.getState().roundtripVerified).toBe(false);

  // Self-hosted HTTPS Takosumi origin override works; http:// is rejected.
  await controller.openHostCenter({
    hostCenterOrigin: "https://takosumi.selfhost.example",
  });
  expect(new URL(systemOpened[1]!).origin + new URL(systemOpened[1]!).pathname).toBe(
    "https://takosumi.selfhost.example/install",
  );
  await expect(
    controller.openHostCenter({ hostCenterOrigin: "http://insecure.example" }),
  ).rejects.toThrow("must use https");
  controller.stop();
});
