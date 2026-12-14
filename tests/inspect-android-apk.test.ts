import { afterEach, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { inspectAndroidApk } from "../scripts/inspect-android-apk.mjs";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

const iconsDir = new URL("../src-tauri/icons/android/mipmap-xxxhdpi", import.meta.url).pathname;
const launcherPng = readFileSync(path.join(iconsDir, "ic_launcher.png"));
const foregroundPng = readFileSync(path.join(iconsDir, "ic_launcher_foreground.png"));
const roundPng = readFileSync(path.join(iconsDir, "ic_launcher_round.png"));

const manifest = `E: manifest
  A: package="com.yurumeet"
  E: uses-feature
    A: android:name(0x01010003)="android.hardware.camera.any"
    A: android:required(0x0101028e)=(type 0x12)0x0
  E: uses-feature
    A: android:name(0x01010003)="android.hardware.camera"
    A: android:required(0x0101028e)=(type 0x12)0x0
  E: uses-feature
    A: android:name(0x01010003)="android.hardware.camera.autofocus"
    A: android:required(0x0101028e)=(type 0x12)0x0
  E: application
    A: android:allowBackup(0x01010280)=(type 0x12)0x0
    E: activity
      A: android:exported(0x01010010)=(type 0x12)0xffffffff
      E: intent-filter
        E: action
          A: android:name(0x01010003)="android.intent.action.VIEW"
        E: category
          A: android:name(0x01010003)="android.intent.category.BROWSABLE"
        E: category
          A: android:name(0x01010003)="android.intent.category.DEFAULT"
        E: data
          A: android:scheme(0x01010027)="yurume"
    E: service
      A: android:name(0x01010003)="jp.takos.mobile.push.TakosFirebaseMessagingService"
      A: android:exported(0x01010010)=(type 0x12)0x0
      E: intent-filter
        E: action
          A: android:name(0x01010003)="com.google.firebase.MESSAGING_EVENT"
`;

const defaultResources = [
  "spec resource 0x7f050000 com.yurumeet:color/ic_launcher_background: flags=0x00000000",
  "spec resource 0x7f070001 com.yurumeet:drawable/ic_launcher_foreground: flags=0x00000100",
  "spec resource 0x7f0c0001 com.yurumeet:mipmap/ic_launcher_foreground: flags=0x00000100",
].join("\n") + "\n";

const productAdaptiveIconXml = `E: adaptive-icon (line=2)
  E: background (line=3)
    A: android:drawable(0x01010199)=@0x7f050000
  E: foreground (line=4)
    A: android:drawable(0x01010199)=@0x7f0c0001
`;

const templateAdaptiveIconXml = `E: adaptive-icon (line=2)
  E: background (line=3)
    A: android:drawable(0x01010199)=@0x7f050000
  E: foreground (line=4)
    A: android:drawable(0x01010199)=@0x7f070001
`;

const defaultEntries = [
  "lib/arm64-v8a/libyurumeet_mobile_lib.so",
  "res/mipmap-anydpi-v26/ic_launcher.xml",
  "res/mipmap-xxxhdpi-v4/ic_launcher.png",
  "res/mipmap-xxxhdpi-v4/ic_launcher_foreground.png",
  "res/mipmap-xxxhdpi-v4/ic_launcher_round.png",
].join("\n") + "\n";

const elf64 = "  Machine: AArch64\n  LOAD 0x000000 0x000000 0x000000 0x001000 0x001000 R E 0x4000\n";
const elfArm32 = "  Machine: ARM\n  LOAD 0x000000 0x000000 0x000000 0x001000 0x001000 R E 0x1000\n";
type Reply = { status: number; stdout: string | Buffer; stderr?: string };

async function fixture(
  change: Partial<{
    manifest: string;
    entries: string;
    resources: string;
    adaptiveIconXml: string;
    elf: string | ((index: number) => string);
    signature: Reply;
    badging: string;
    align: number;
    allowDebuggable: boolean;
    iconOverride: Record<string, Buffer>;
  }> = {},
) {
  const root = await mkdtemp(path.join(tmpdir(), "yurumeet-apk-test-"));
  roots.push(root);
  const apk = path.join(root, "input.apk");
  await writeFile(apk, "portable process fixture; not an actual APK");
  const calls: string[][] = [];
  const extracted: string[] = [];
  let elfCall = 0;
  const run = (file: string, args: string[]): Reply => {
    calls.push([path.basename(file), ...args]);
    if (file.endsWith("aapt")) {
      if (args[0] === "list") return { status: 0, stdout: change.entries ?? defaultEntries };
      if (args[1] === "resources") return { status: 0, stdout: change.resources ?? defaultResources };
      if (args[1] === "xmltree") {
        const target = args.at(-1);
        if (target === "AndroidManifest.xml") return { status: 0, stdout: change.manifest ?? manifest };
        return { status: 0, stdout: change.adaptiveIconXml ?? productAdaptiveIconXml };
      }
      return {
        status: 0,
        stdout: change.badging ?? "package: name='com.yurumeet' versionCode='1' versionName='0.1.0'\nnative-code: 'arm64-v8a'\n",
      };
    }
    if (file.endsWith("apksigner")) {
      return change.signature ?? { status: 1, stdout: "DOES NOT VERIFY", stderr: "ERROR: Missing META-INF/MANIFEST.MF" };
    }
    if (file.endsWith("zipalign")) return { status: change.align ?? 0, stdout: "" };
    if (file === "unzip") {
      const entry = args[2]!;
      if (change.iconOverride?.[entry]) return { status: 0, stdout: change.iconOverride[entry]! };
      if (entry.endsWith("/ic_launcher.png")) return { status: 0, stdout: launcherPng };
      if (entry.endsWith("/ic_launcher_foreground.png")) return { status: 0, stdout: foregroundPng };
      if (entry.endsWith("/ic_launcher_round.png")) return { status: 0, stdout: roundPng };
      return { status: 0, stdout: Buffer.from("fixture native bytes") };
    }
    if (file === "readelf") {
      const output = args.at(-1)!;
      extracted.push(output);
      expect(readFileSync(output).toString()).toBe("fixture native bytes");
      const out = typeof change.elf === "function" ? change.elf(elfCall++) : (change.elf ?? elf64);
      return { status: 0, stdout: out };
    }
    throw new Error(`Unexpected process ${file}`);
  };
  return { apk, buildTools: root, allowDebuggable: change.allowDebuggable, run, calls, extracted };
}

test("static inspection verifies identity, scheme, backup/camera hardening, product icons, unused template drawables, and cleans extracted files", async () => {
  // Unused Tauri template drawable-v24/ic_launcher_foreground.xml in debug APK must not fail
  // when adaptive icon XML resolves to mipmap/ic_launcher_foreground.
  const input = await fixture({
    entries: defaultEntries + "res/drawable-v24/ic_launcher_foreground.xml\n",
  });
  const report = await inspectAndroidApk(input);
  expect(report.ok).toBe(true);
  expect(report.kind).toBe("yurumeet.android-apk-inspection@v1");
  expect(report.signature).toBe("unsigned");
  expect(report.icons).toHaveLength(3);
  expect(report.icons.every((icon) => icon.exactMatch)).toBe(true);
  expect(input.extracted.length).toBe(1);
  expect(input.extracted.every((file) => !existsSync(file))).toBe(true);
});

test("debuggable APK fails by default and passes only when --allow-debuggable is set", async () => {
  const debugManifest = manifest.replace(
    "E: application",
    "E: application\n    A: android:debuggable(0x0101000f)=(type 0x12)0xffffffff",
  );
  const strict = await inspectAndroidApk(await fixture({ manifest: debugManifest }));
  expect(strict.ok).toBe(false);
  expect(strict.issues.join(" ")).toContain("debuggable");

  const debugAllowed = await inspectAndroidApk(await fixture({ manifest: debugManifest, allowDebuggable: true }));
  expect(debugAllowed.ok).toBe(true);
});

test("allowBackup enabled, required camera feature, wrong scheme, missing product FCM service, or template launcher icons are rejected", async () => {
  const backupReport = await inspectAndroidApk(
    await fixture({ manifest: manifest.replace("A: android:allowBackup(0x01010280)=(type 0x12)0x0", "") }),
  );
  expect(backupReport.ok).toBe(false);
  expect(backupReport.issues.join(" ")).toContain("allowBackup");

  const cameraReport = await inspectAndroidApk(
    await fixture({
      manifest: manifest.replace(
        'A: android:name(0x01010003)="android.hardware.camera.any"\n    A: android:required(0x0101028e)=(type 0x12)0x0',
        'A: android:name(0x01010003)="android.hardware.camera.any"\n    A: android:required(0x0101028e)=(type 0x12)0xffffffff',
      ),
    }),
  );
  expect(cameraReport.ok).toBe(false);
  expect(cameraReport.issues.join(" ")).toContain("android.hardware.camera.any");

  const schemeReport = await inspectAndroidApk(
    await fixture({ manifest: manifest.replace('android:scheme(0x01010027)="yurume"', 'android:scheme(0x01010027)="other"') }),
  );
  expect(schemeReport.ok).toBe(false);
  expect(schemeReport.issues.join(" ")).toContain("scheme yurume");

  const fallbackFcmReport = await inspectAndroidApk(
    await fixture({
      manifest: manifest.replace(
        "jp.takos.mobile.push.TakosFirebaseMessagingService",
        "com.google.firebase.messaging.FirebaseMessagingService",
      ),
    }),
  );
  expect(fallbackFcmReport.ok).toBe(false);
  expect(fallbackFcmReport.issues.join(" ")).toContain("TakosFirebaseMessagingService");

  const templateIconReport = await inspectAndroidApk(
    await fixture({ adaptiveIconXml: templateAdaptiveIconXml }),
  );
  expect(templateIconReport.ok).toBe(false);
  expect(templateIconReport.issues.join(" ")).toContain("mipmap/ic_launcher_foreground");

  const modifiedIconReport = await inspectAndroidApk(
    await fixture({ iconOverride: { "res/mipmap-xxxhdpi-v4/ic_launcher.png": Buffer.from("not-the-product-icon") } }),
  );
  expect(modifiedIconReport.ok).toBe(false);
  expect(modifiedIconReport.issues.join(" ")).toContain("launcher icon");
});

test("16 KiB alignment is enforced on 64-bit ABIs while 32-bit ABIs allow 4 KiB LOAD alignment", async () => {
  const multiAbi = await inspectAndroidApk(
    await fixture({
      badging: "package: name='com.yurumeet' versionCode='1' versionName='0.1.0'\nnative-code: 'arm64-v8a' 'armeabi-v7a'\n",
      entries: defaultEntries + "lib/armeabi-v7a/libyurumeet_mobile_lib.so\n",
      elf: (index) => (index === 0 ? elf64 : elfArm32),
    }),
  );
  expect(multiAbi.ok).toBe(true);

  const bad64 = await inspectAndroidApk(
    await fixture({
      elf: "  Machine: AArch64\n  LOAD 0x000000 0x000000 0x000000 0x001000 0x001000 R E 0x1000\n",
    }),
  );
  expect(bad64.ok).toBe(false);
  expect(bad64.issues.join(" ")).toContain("16 KiB");
});
