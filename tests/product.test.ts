import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { expect, test } from "bun:test";
import {
  createTakosumiAppConnectHref,
  createDirectDeployHref,
  createFirstRunActions,
  createHostCenterHref,
  parseMobileConnectInput,
  parseTakosumiConnectCallback,
  takosumiAppHandoffFromSearch,
} from "@takosjp/mobile-kit";
import { productAdapter } from "../src/product.ts";
test("Yurumeet uses the yurume client on the shared Yurucommu server", () => {
  expect(productAdapter.product).toBe("yurume");
  expect(productAdapter.discoveryProduct).toBe("yurucommu");
  expect(productAdapter.requiredHostCapabilities).toEqual([
    "client.yurume.messages.v1",
  ]);
  expect(productAdapter.oidcScopes).toEqual(["openid", "profile", "email"]);
  expect(productAdapter.directDeployUrl).toContain(
    "deploy.workers.cloudflare.com",
  );
});

test("native chrome uses the Yurumeet accent", async () => {
  const html = await Bun.file(new URL("../index.html", import.meta.url)).text();
  expect(html).toContain(
    `<meta name="theme-color" content="${productAdapter.accentColor}" />`,
  );
});

test("Yurumeet exposes manual, Cloudflare, and Takosumi setup paths", () => {
  expect(createFirstRunActions(productAdapter).map((action) => action.id)).toEqual(
    ["url", "qr", "direct-deploy", "host"],
  );
  expect(new URL(createDirectDeployHref(productAdapter)).hostname).toBe(
    "deploy.workers.cloudflare.com",
  );
  const hostCenter = new URL(
    createHostCenterHref({
      adapter: productAdapter,
      returnUri: "yurume://connect",
      handoffNonce: "nonce_0123456789ABCDEF",
    }),
  );
  expect(hostCenter.origin + hostCenter.pathname).toBe(
    "https://app.takosumi.com/install",
  );
  expect(hostCenter.searchParams.get("git")).toBe(
    "https://github.com/takos-inc/yurumeet.git",
  );
  expect(hostCenter.searchParams.get("path")).toBe("deploy/takoform-edge-v1");
  expect(hostCenter.searchParams.get("product")).toBe("yurumeet");
  expect(hostCenter.searchParams.get("return_uri")).toBe("yurume://connect");
  expect(hostCenter.searchParams.get("handoff_nonce")).toBe(
    "nonce_0123456789ABCDEF",
  );
});

// Takosumi echoes back the catalog key it was handed, not the client key, so the
// return deep link carries `yurumeet` while the app's own product is `yurume`.
test("Yurumeet accepts the Host Center return deep link it asked for", () => {
  const handoff = takosumiAppHandoffFromSearch(
    new URL(
      createHostCenterHref({
        adapter: productAdapter,
        returnUri: "yurume://connect",
        handoffNonce: "nonce_0123456789ABCDEF",
      }),
    ).search,
  );
  expect(handoff).toBeDefined();
  const returnHref = createTakosumiAppConnectHref({
    handoff: handoff!,
    hostUrl: "https://meet.example",
    setupTicket: "ticket-1",
  });
  expect(returnHref).toBeDefined();

  const payload = parseMobileConnectInput(returnHref!);
  expect(payload.hostUrl).toBe("https://meet.example");
  expect(payload.setupTicket).toBe("ticket-1");
  expect(payload.handoffNonce).toBe("nonce_0123456789ABCDEF");
  expect(productAdapter.acceptedConnectProducts).toContain(payload.product!);

  const verified = parseTakosumiConnectCallback({
    callbackUrl: returnHref!,
    adapter: productAdapter,
    expectedNonce: "nonce_0123456789ABCDEF",
    requireVerifiedNonce: true,
  });
  expect(verified.roundtripVerified).toBe(true);
  expect(verified.payload.hostUrl).toBe("https://meet.example");
  expect(verified.payload.product).toBe("yurumeet");

  for (const spoofed of [
    "yurucommu://connect?host_url=https%3A%2F%2Fmeet.example&product=yurumeet&handoff_nonce=nonce_0123456789ABCDEF",
    "yurume://connect?host_url=https%3A%2F%2Fmeet.example&product=takos&handoff_nonce=nonce_0123456789ABCDEF",
    "yurume://connect?host_url=https%3A%2F%2Fmeet.example&host_url=https%3A%2F%2Fevil.example&handoff_nonce=nonce_0123456789ABCDEF",
    "yurume://connect?host_url=http%3A%2F%2F127.0.0.1%3A8787&product=yurumeet&handoff_nonce=nonce_0123456789ABCDEF",
  ]) {
    expect(
      () =>
        parseTakosumiConnectCallback({
          callbackUrl: spoofed,
          adapter: productAdapter,
          expectedNonce: "nonce_0123456789ABCDEF",
          requireVerifiedNonce: true,
        }),
      spoofed,
    ).toThrow();
  }
});

test("Yurumeet depends only on the standalone shared mobile foundation", async () => {
  const pkg = (await Bun.file(
    new URL("../package.json", import.meta.url),
  ).json()) as {
    dependencies?: Record<string, string>;
    scripts?: Record<string, string>;
  };
  expect(pkg.dependencies?.["@takosjp/mobile-kit"]).toBe(
    "file:../mobile-kit",
  );
  expect(pkg.dependencies?.["takosumi-contract"]).toBeUndefined();
  expect(pkg.scripts?.bootstrap).toBe("bun install --frozen-lockfile");
});

test("Yurumeet native identity, CSP, and secure-keystore floor are product-owned", async () => {
  const config = (await Bun.file(
    new URL("../src-tauri/tauri.conf.json", import.meta.url),
  ).json()) as {
    identifier: string;
    app: {
      security: {
        csp: string | null;
        devCsp: string | null;
        freezePrototype: boolean;
      };
    };
    bundle: {
      active: boolean;
      targets?: unknown;
      android: { minSdkVersion: number };
      iOS: { minimumSystemVersion: string };
    };
    plugins: {
      "deep-link": {
        mobile: Array<{ scheme: string[] }>;
        desktop?: unknown;
      };
    };
  };
  expect(config.identifier).toBe("com.yurumeet");
  expect(config.app.security.csp).toContain("default-src 'self'");
  expect(config.app.security.csp).toContain("object-src 'none'");
  expect(config.app.security.csp).toContain("img-src 'self' asset: http://asset.localhost");
  expect(config.app.security.csp).not.toContain("http://localhost:*");
  expect(config.app.security.csp).not.toContain("http://127.0.0.1:*");
  expect(config.app.security.csp).not.toContain(" ws:");
  expect(config.app.security.devCsp).toContain(" ws:");
  expect(config.app.security.freezePrototype).toBeTrue();
  expect(config.bundle.active).toBeFalse();
  expect(config.bundle.targets).toBeUndefined();
  expect(config.bundle.android.minSdkVersion).toBe(28);
  expect(config.bundle.iOS.minimumSystemVersion).toBe("15.4");
  expect(config.plugins["deep-link"].desktop).toBeUndefined();
  const pushGradle = await Bun.file(
    new URL(
      "../src-tauri/plugins/mobile-push/android/build.gradle.kts",
      import.meta.url,
    ),
  ).text();
  expect(pushGradle).toContain("androidx.appcompat:appcompat:1.7.1");
  expect(pushGradle).toContain("com.google.firebase:firebase-bom:34.19.0");
});

test("the release evidence template cannot be mistaken for completed evidence", async () => {
  const evidence = (await Bun.file(
    new URL(
      "../release/mobile-release-evidence.example.json",
      import.meta.url,
    ),
  ).json()) as {
    bundleId: string;
    nativeSecurity: Record<string, { result: string }>;
    mobileOidc: Record<string, { result: string }>;
    remotePush: Record<string, { result: string }>;
    signing: { android: { playAppSigning: boolean } };
    store: {
      appStore: { listingReviewed: boolean; privacyNutritionReviewed: boolean };
      googlePlay: {
        packageName: string;
        listingReviewed: boolean;
        dataSafetyReviewed: boolean;
      };
    };
    deviceSmoke: Array<{ result: string }>;
  };
  expect(evidence.bundleId).toBe("com.yurumeet");
  expect(evidence.store.googlePlay.packageName).toBe("com.yurumeet");
  expect([
    ...Object.values(evidence.nativeSecurity),
    ...Object.values(evidence.mobileOidc),
    ...Object.values(evidence.remotePush),
    ...evidence.deviceSmoke,
  ].every((entry) => entry.result === "not-run")).toBeTrue();
  expect(evidence.store.appStore.listingReviewed).toBeFalse();
  expect(evidence.store.appStore.privacyNutritionReviewed).toBeFalse();
  expect(evidence.store.googlePlay.listingReviewed).toBeFalse();
  expect(evidence.store.googlePlay.dataSafetyReviewed).toBeFalse();
  expect(evidence.signing.android.playAppSigning).toBeFalse();
});

test("authenticated host shortcuts stay native until a browser handoff exists", async () => {
  const main = await Bun.file(
    new URL("../src/mobile-app.tsx", import.meta.url),
  ).text();
  expect(main).toContain("hostActions: []");
  expect(main).not.toContain("defineMobileHostActions");
  // Route links are handed to a native-only handoff (tests/launch-links.test.ts).
  const handoff = await Bun.file(
    new URL("../src/host-route.ts", import.meta.url),
  ).text();
  expect(handoff).not.toContain("openExternalUrl");
  expect(main).not.toContain("openExternalUrl");
});

test("desktop launch and packaging fail closed", async () => {
  const pkg = (await Bun.file(
    new URL("../package.json", import.meta.url),
  ).json()) as { scripts: Record<string, string> };
  expect(pkg.scripts.doctor).toContain("--mobile-only");
  expect(pkg.scripts["release:native-check"]).toContain("--mobile-only");
  expect(pkg.scripts["tauri:dev"]).not.toContain("tauri dev");
  expect(pkg.scripts["tauri:build"]).not.toContain("tauri build");
  expect(
    await Bun.file(
      new URL("../src-tauri/capabilities/default.json", import.meta.url),
    ).exists(),
  ).toBeFalse();
  const cargo = await Bun.file(
    new URL("../src-tauri/Cargo.toml", import.meta.url),
  ).text();
  expect(cargo.split("[target.")[0]).not.toContain("tauri-plugin-");
  const rustEntry = await Bun.file(
    new URL("../src-tauri/src/lib.rs", import.meta.url),
  ).text();
  expect(rustEntry).toContain("#[cfg(mobile)]");
  expect(rustEntry).toContain("#[cfg(not(mobile))]");
  const mobileCapability = (await Bun.file(
    new URL("../src-tauri/capabilities/mobile.json", import.meta.url),
  ).json()) as { permissions: Array<string | { identifier: string }> };
  expect(mobileCapability.permissions).toContain("core:default");
});

test("iOS MobilePushPlugin uses public APNs resolution and presents remote foreground pushes directly", async () => {
  const swift = await Bun.file(
    new URL(
      "../src-tauri/plugins/mobile-push/ios/Sources/MobilePushPlugin.swift",
      import.meta.url,
    ),
  ).text();
  expect(swift).not.toContain("import Security");
  expect(swift).not.toContain("SecTaskCreateFromSelf");
  expect(swift).not.toContain("SecTaskCopyValueForEntitlement");
  expect(swift).not.toMatch(/#\s*if\s+DEBUG\b/);
  expect(swift).toContain('forResource: "embedded", withExtension: "mobileprovision"');
  expect(swift).toContain('forInfoDictionaryKey: "TakosApnsEnvironment"');
  expect(swift).toContain("UNPushNotificationTrigger.self");
  const willPresentMatch = swift.match(
    /func userNotificationCenter\([\s\S]*?willPresent notification:[\s\S]*?\n    \}/,
  );
  expect(willPresentMatch).not.toBeNull();
  expect(willPresentMatch![0]).toMatch(
    /UNPushNotificationTrigger\.self[\s\S]*?completionHandler\(\[\.banner, \.list, \.sound, \.badge\]\)[\s\S]*?return/,
  );
});

test("Android MobilePushPlugin guards Firebase absence and tracks activation per plugin instance", async () => {
  const runtime = await Bun.file(
    new URL(
      "../src-tauri/plugins/mobile-push/android/src/main/java/MobilePushRuntime.kt",
      import.meta.url,
    ),
  ).text();
  const plugin = await Bun.file(
    new URL(
      "../src-tauri/plugins/mobile-push/android/src/main/java/MobilePushPlugin.kt",
      import.meta.url,
    ),
  ).text();
  expect(runtime).toContain("activatedEventsByPlugin");
  expect(runtime).toContain("suppressedEvents");
  expect(runtime).toContain("event in activatedEvents");
  expect(runtime).not.toContain("activeListeners");
  expect(runtime).not.toContain("if (plugin == null) plugin = current");
  expect(plugin).toContain("FirebaseApp.getApps(appContext).isNotEmpty()");
  expect(plugin).toContain("catch (_: IllegalStateException)");
  expect(plugin).toContain("MobilePushRuntime.deactivate(event, this)");
});

test("Tauri Rust crates and JavaScript @tauri-apps packages stay on matching major.minor versions", async () => {
  const cargoLock = Bun.TOML.parse(
    await Bun.file(new URL("../src-tauri/Cargo.lock", import.meta.url)).text(),
  ) as { package?: Array<{ name: string; version: string }> };
  const rustVersions = new Map<string, string>();
  for (const pkg of cargoLock.package ?? []) {
    if (pkg.name === "tauri" || pkg.name.startsWith("tauri-plugin-")) {
      rustVersions.set(pkg.name, pkg.version);
    }
  }
  const pairs: Array<[string, string]> = [
    ["tauri", "@tauri-apps/api"],
    ["tauri", "@tauri-apps/cli"],
    ["tauri-plugin-barcode-scanner", "@tauri-apps/plugin-barcode-scanner"],
    ["tauri-plugin-biometric", "@tauri-apps/plugin-biometric"],
    ["tauri-plugin-clipboard-manager", "@tauri-apps/plugin-clipboard-manager"],
    ["tauri-plugin-deep-link", "@tauri-apps/plugin-deep-link"],
    ["tauri-plugin-http", "@tauri-apps/plugin-http"],
    ["tauri-plugin-notification", "@tauri-apps/plugin-notification"],
    ["tauri-plugin-opener", "@tauri-apps/plugin-opener"],
    ["tauri-plugin-os", "@tauri-apps/plugin-os"],
    ["tauri-plugin-store", "@tauri-apps/plugin-store"],
    ["tauri-plugin-stronghold", "@tauri-apps/plugin-stronghold"],
  ];
  const majorMinor = (version: string) => version.split(".").slice(0, 2).join(".");
  for (const [crateName, jsName] of pairs) {
    const rustVersion = rustVersions.get(crateName);
    expect(rustVersion, `Cargo.lock must contain ${crateName}`).toBeDefined();
    const pkgJson = (await Bun.file(
      new URL(`../node_modules/${jsName}/package.json`, import.meta.url),
    ).json()) as { version: string };
    expect(
      majorMinor(pkgJson.version),
      `${crateName} (${rustVersion}) must match major.minor of ${jsName} (${pkgJson.version})`,
    ).toBe(majorMinor(rustVersion!));
  }
});

test("all checked-in iOS icons are opaque RGB PNGs and Android icon values do not clobber generated resources", () => {
  const iosDir = new URL("../src-tauri/icons/ios", import.meta.url).pathname;
  const pngs = readdirSync(iosDir).filter((name) => name.endsWith(".png"));
  expect(pngs.length).toBeGreaterThanOrEqual(18);
  const hasPngChunk = (buf: Buffer, chunkType: string): boolean => {
    let offset = 8;
    while (offset + 12 <= buf.length) {
      const len = buf.readUInt32BE(offset);
      const type = buf.subarray(offset + 4, offset + 8).toString("ascii");
      if (type === chunkType) return true;
      offset += 12 + len;
    }
    return false;
  };
  for (const name of pngs) {
    const bytes = readFileSync(path.join(iosDir, name));
    expect(bytes[25], `${name} must be PNG colorType=2 (RGB)`).toBe(2);
    expect(hasPngChunk(bytes, "tRNS"), `${name} must not have tRNS chunk`).toBe(false);
  }
  const androidValuesDir = new URL(
    "../src-tauri/icons/android/values",
    import.meta.url,
  ).pathname;
  expect(readdirSync(androidValuesDir).sort()).toEqual([
    "ic_launcher_background.xml",
  ]);
});

test("native bridge installs routed Tauri safe global fetch and wires biometric checkStatus", async () => {
  const nativeSource = await Bun.file(
    new URL("../src/native.ts", import.meta.url),
  ).text();
  expect(nativeSource).toContain("installTauriSafeGlobalFetch(tauriFetch)");
  expect(nativeSource).not.toContain("globalThis.fetch =");
  expect(nativeSource).toContain("checkStatus");
  expect(nativeSource).toContain("biometric: { authenticate, checkStatus }");
});

test("accent and unread badge meet WCAG AA contrast with white text", async () => {
  function contrastWithWhite(hex: string): number {
    const match = /^#([0-9a-f]{6})$/iu.exec(hex);
    if (!match) throw new Error(`Expected 6-digit hex color: ${hex}`);
    const rgb = [0, 2, 4].map((offset) => {
      const channel = parseInt(match[1]!.slice(offset, offset + 2), 16) / 255;
      return channel <= 0.03928
        ? channel / 12.92
        : ((channel + 0.055) / 1.055) ** 2.4;
    });
    const lum = 0.2126 * rgb[0]! + 0.7152 * rgb[1]! + 0.0722 * rgb[2]!;
    return (1 + 0.05) / (lum + 0.05);
  }
  expect(productAdapter.accentColor).toBe("#c92329");
  expect(contrastWithWhite(productAdapter.accentColor)).toBeGreaterThanOrEqual(4.5);
  const css = await Bun.file(new URL("../src/styles.css", import.meta.url)).text();
  const badgeBlock = css.match(/\.talk-meta\s+b\s*\{[^}]*\}/u)?.[0] ?? "";
  const badgeBg = badgeBlock.match(/background:\s*(#[0-9a-f]{6})\s*;/iu)?.[1];
  expect(badgeBg).toBe("#c92329");
  expect(contrastWithWhite(badgeBg!)).toBeGreaterThanOrEqual(4.5);
});

test("Takosumi cross-repo app-handoff contract roundtrips handoff_nonce when sibling checkout is present", async () => {
  const contractPath = new URL(
    "../../takosumi/contract/app-handoff.ts",
    import.meta.url,
  ).pathname;
  if (!existsSync(contractPath)) return;
  const takosumiContract = (await import(contractPath)) as {
    takosumiAppHandoffFromSearch: (search: string) => {
      product: string;
      returnUri: string;
      handoffNonce?: string;
    } | undefined;
    createTakosumiAppConnectHref: (input: {
      handoff: { product: string; returnUri: string; handoffNonce?: string };
      hostUrl: string;
      setupTicket?: string;
    }) => string | undefined;
  };
  const nonce = "nonce_crossrepo_0123456789";
  const launchUrl = new URL(
    createHostCenterHref({
      adapter: productAdapter,
      returnUri: "yurume://connect",
      handoffNonce: nonce,
    }),
  );
  const parsed = takosumiContract.takosumiAppHandoffFromSearch(launchUrl.search);
  expect(parsed).toEqual({
    product: "yurumeet",
    returnUri: "yurume://connect",
    handoffNonce: nonce,
  });
  const callbackUrl = takosumiContract.createTakosumiAppConnectHref({
    handoff: parsed!,
    hostUrl: "https://meet.example",
    setupTicket: "ticket-crossrepo",
  });
  expect(callbackUrl).toBeDefined();
  const verified = parseTakosumiConnectCallback({
    callbackUrl: callbackUrl!,
    adapter: productAdapter,
    expectedNonce: nonce,
    requireVerifiedNonce: true,
  });
  expect(verified.roundtripVerified).toBe(true);
  expect(verified.payload.handoffNonce).toBe(nonce);
  expect(verified.payload.hostUrl).toBe("https://meet.example");
});
