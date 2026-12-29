import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { verifyInventory } from "./third-party-licenses.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const packageJson = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));
const lock = JSON.parse(await readFile(path.join(root, "toolchain.lock.json"), "utf8"));
const evidenceRoot = path.join(root, "release", "evidence");
const installerName = `CC-Fix-Setup-${packageJson.version}-x64.exe`;
const installerPath = path.join(root, "release", "installer", installerName);
const payloadManifestBytes = await readFile(path.join(root, "release", "payload.sha256.json"));

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const run = (command, args) => {
  const result = spawnSync(command, args, { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (result.status !== 0) throw new Error(`${command} failed: ${result.stderr || result.stdout}`);
  return result.stdout.trim();
};
const gitCommit = run("git", ["rev-parse", "HEAD"]);
const dirty = run("git", ["status", "--porcelain"]).length > 0;
const installerSha256 = sha256(await readFile(installerPath));

const payloadRoot = path.join(root, "release", "payload");
const licenseRoot = path.join(payloadRoot, "licenses");
const npmInventory = await verifyInventory(licenseRoot, "NPM", path.join(payloadRoot, "core"));
const rustInventory = await verifyInventory(licenseRoot, "RUST");
const runtimeComponents = [
  { type: "application", name: "Node.js", version: lock.tools.node.version,
    licenses: [{ license: { name: "Node.js and bundled third-party license notices" } }],
    externalReferences: [{ type: "distribution", url: lock.tools.node.source }] },
  { type: "application", name: "Microsoft Edge WebView2 Runtime", version: lock.tools.webView2.version,
    licenses: [{ license: { name: "Microsoft Edge WebView2 Runtime redistribution terms" } }],
    externalReferences: [{ type: "distribution", url: lock.tools.webView2.source },
      { type: "documentation", url: "https://learn.microsoft.com/microsoft-edge/webview2/concepts/distribution" }] },
  { type: "file", name: "Noto Sans CJK SC subset", licenses: [{ license: { id: "OFL-1.1" } }] },
];
const components = [...npmInventory.components, ...rustInventory.components, ...runtimeComponents]
  .filter((component, index, all) => !component.purl || all.findIndex((candidate) => candidate.purl === component.purl) === index)
  .sort((left, right) => (left.purl ?? left.name).localeCompare(right.purl ?? right.name));

const sbom = {
  bomFormat: "CycloneDX",
  specVersion: "1.5",
  serialNumber: `urn:uuid:${randomUUID()}`,
  version: 1,
  metadata: {
    timestamp: new Date().toISOString(),
    component: { type: "application", name: "cc-fix", version: packageJson.version },
  },
  components,
};
const buildInfo = {
  schemaVersion: 1,
  product: "CC-Fix",
  version: packageJson.version,
  commit: gitCommit,
  sourceTreeDirty: dirty,
  platform: process.platform,
  architecture: process.arch,
  toolchain: lock.tools,
  installer: { file: installerName, sha256: installerSha256 },
  payloadManifestSha256: sha256(payloadManifestBytes),
  signing: {
    status: process.env.CC_FIX_SIGNING_STATUS === "signed" ? "signed" : "unsigned",
    warning: process.env.CC_FIX_SIGNING_STATUS === "signed" ? null : "此候选包未进行 Authenticode 签名，Windows SmartScreen 可能显示警告。",
  },
};
const fontNotice = await readFile(path.join(root, "assets", "fonts", "NOTICE.txt"), "utf8");
const fontLicense = await readFile(path.join(root, "assets", "fonts", "OFL-1.1.txt"), "utf8");
const notices = [
  "# Third-party notices",
  "",
  "CC-Fix bundles Node.js, Microsoft Edge WebView2 Runtime, Tauri and their transitive dependencies.",
  "The exact vendor artifacts and SHA-256 digests are recorded in toolchain.lock.json.",
  "",
  ...components.map((component) => `- ${component.name} ${component.version ?? ""} — ${component.licenses?.[0]?.expression ?? component.licenses?.[0]?.license?.id ?? component.licenses?.[0]?.license?.name ?? "see original notice"}`),
  "",
  "## Complete bundled npm license and copyright notices",
  "",
  await readFile(path.join(licenseRoot, npmInventory.noticeFile), "utf8"),
  "",
  "## Complete locked Rust dependency license and copyright notices",
  "",
  await readFile(path.join(licenseRoot, rustInventory.noticeFile), "utf8"),
  "",
  "## Node.js runtime original license",
  "",
  await readFile(path.join(payloadRoot, "runtime", "NODE-LICENSE.txt"), "utf8"),
  "",
  "## Microsoft Edge WebView2 Runtime",
  "",
  "The original Microsoft Evergreen installer is redistributed unmodified; its redistribution remains subject to applicable vendor terms. See https://learn.microsoft.com/microsoft-edge/webview2/concepts/distribution and the installer/license terms from Microsoft's official distribution. CC-Fix's MIT license does not apply to this runtime.",
  "",
  "## Noto Sans CJK SC subset (bundled font)",
  "",
  fontNotice.trim(),
  "",
  fontLicense.trim(),
  "",
].join("\n");

buildInfo.thirdPartyNoticesSha256 = sha256(Buffer.from(notices, "utf8"));
await mkdir(evidenceRoot, { recursive: true });
await writeFile(path.join(evidenceRoot, "sbom.cdx.json"), `${JSON.stringify(sbom, null, 2)}\n`);
await writeFile(path.join(evidenceRoot, "build-info.json"), `${JSON.stringify(buildInfo, null, 2)}\n`);
await writeFile(path.join(evidenceRoot, "THIRD-PARTY-NOTICES.md"), notices);
await writeFile(path.join(evidenceRoot, `${installerName}.sha256`), `${installerSha256}  ${installerName}\n`);
console.log(`Release evidence created for ${installerName} (${components.length} components)`);
