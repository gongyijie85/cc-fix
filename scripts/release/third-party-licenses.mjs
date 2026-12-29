// Collect license text from the exact JavaScript build inputs and locked Cargo
// packages. Do not substitute SPDX IDs or invent missing upstream notices.
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdir, readFile, readdir, realpath, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const defaultRoot = fileURLToPath(new URL("../../", import.meta.url));
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const readJson = async (file) => JSON.parse(await readFile(file, "utf8"));
const isWithin = (root, file) => {
  const rel = path.relative(root, file);
  return rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel);
};
const licenseName = /^(?:licen[cs]e|copying|notice|copyright|third[-_ ]?party[-_ ]?notices)(?:[._ -].*)?$/i;
const order = (a, b) => a.localeCompare(b, "en");

async function isFile(file) {
  try { return (await stat(file)).isFile(); } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

async function originalNotices(directory, explicitFile) {
  const files = new Set();
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (entry.isFile() && licenseName.test(entry.name)) files.add(entry.name);
    if (entry.isDirectory() && /^licenses$/i.test(entry.name)) {
      for (const nested of await readdir(path.join(directory, entry.name), { withFileTypes: true })) {
        if (nested.isFile()) files.add(path.join(entry.name, nested.name));
      }
    }
  }
  if (explicitFile) {
    const absolute = path.resolve(directory, explicitFile);
    if (!isWithin(directory, absolute) || !(await isFile(absolute))) {
      throw new Error("Declared license file is missing or outside its package: " + explicitFile);
    }
    files.add(path.relative(directory, absolute));
  }
  const notices = [];
  for (const relative of [...files].sort(order)) {
    const absolute = await realpath(path.join(directory, relative));
    if (!isWithin(directory, absolute)) throw new Error("License file leaves its package: " + relative);
    const bytes = await readFile(absolute);
    if (!bytes.length || bytes.includes(0)) throw new Error("Unreadable license text: " + relative);
    notices.push({ file: relative.split(path.sep).join("/"), sha256: sha256(bytes), text: bytes.toString("utf8") });
  }
  // A NOTICE by itself is not a substitute for a complete license.
  if (!notices.some(({ file }) => /^(?:licen[cs]e|copying|licenses[\/])/i.test(file)) && !explicitFile) {
    throw new Error("No upstream license text in " + directory);
  }
  return notices;
}

// Explicitly conservative: every declared alternative must be in the reviewed
// permissive set. Unknown/custom or copyleft expressions require review before
// a release, even if an upstream license file exists. This is a gate, not legal advice.
const reviewedLicenseIds = new Set([
  "MIT", "Apache-2.0", "ISC", "BSD-2-Clause", "BSD-3-Clause", "0BSD",
  "Unlicense", "CC0-1.0", "WTFPL", "Python-2.0", "Zlib", "BSL-1.0",
  "Unicode-3.0", "Unicode-DFS-2016", "LLVM-exception",
]);
function reviewedLicense(expression) {
  const tokens = expression.replace(/[()]/g, " ").trim().split(/\s+/);
  const identifiers = tokens.filter((token) => !["AND", "OR", "WITH"].includes(token));
  return identifiers.length > 0 && identifiers.every((token) => reviewedLicenseIds.has(token));
}

function record(type, metadata, notices) {
  const name = metadata.name, version = metadata.version;
  if (typeof name !== "string" || !name || typeof version !== "string" || !version) throw new Error("Missing package identity");
  const license = typeof metadata.license === "string" && metadata.license.trim()
    ? metadata.license.trim()
    : metadata.license_file ? "SEE LICENSE IN " + path.basename(metadata.license_file) : null;
  if (!license) throw new Error(`Missing license declaration: ${name}@${version}`);
  if (!reviewedLicense(license)) throw new Error(`Unreviewed bundled license; resolve before release: ${name}@${version}: ${license}`);
  return { name, version, license, purl: `pkg:${type}/${encodeURIComponent(name)}@${encodeURIComponent(version)}`,
    notices };
}

async function packageRoot(root, input) {
  const absolute = await realpath(path.resolve(root, input));
  if (!isWithin(root, absolute)) throw new Error("Bundled package input outside repository: " + input);
  let dir = path.dirname(absolute);
  while (isWithin(path.join(root, "node_modules"), dir)) {
    const manifest = path.join(dir, "package.json");
    if (await isFile(manifest)) {
      const data = await readJson(manifest);
      // Nested package.json files can set only module type.
      if (data.name && data.version) return { dir, data };
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error("Cannot locate package identity for bundled input: " + input);
}

export async function collectNpm(root, metafile) {
  // Windows temp paths can be short (8.3) names or directory junctions.
  // Compare resolved paths on both sides, not a lexical root to a realpath.
  root = await realpath(root);
  const packages = new Map();
  for (const output of Object.values(metafile.outputs ?? {})) {
    for (const [input, detail] of Object.entries(output.inputs ?? {})) {
      if (!/(^|[\\/])node_modules[\\/]/.test(input) || !(detail.bytesInOutput > 0)) continue;
      const { dir, data } = await packageRoot(root, input);
      if (packages.has(dir)) continue;
      const explicit = typeof data.license === "string" && data.license.startsWith("SEE LICENSE IN ")
        ? data.license.slice("SEE LICENSE IN ".length) : undefined;
      packages.set(dir, record("npm", data, await originalNotices(dir, explicit)));
    }
  }
  if (!packages.size) throw new Error("No bundled npm packages found in esbuild metafile");
  return [...packages.values()].sort((a, b) => order(a.purl, b.purl));
}

export async function collectCargo(metadata) {
  const byId = new Map(metadata.packages.map((pkg) => [pkg.id, pkg]));
  const nodes = new Map((metadata.resolve?.nodes ?? []).map((node) => [node.id, node]));
  const roots = metadata.resolve?.root ? [metadata.resolve.root] : metadata.workspace_members;
  if (!roots?.length || !nodes.size) throw new Error("Cargo metadata has no resolved dependency graph");
  const seen = new Set(), pending = [...roots], records = [];
  while (pending.length) {
    const id = pending.pop();
    if (seen.has(id)) continue;
    seen.add(id);
    const pkg = byId.get(id), node = nodes.get(id);
    if (!pkg || !node) throw new Error("Incomplete Cargo dependency metadata: " + id);
    if (!roots.includes(id)) {
      const directory = await realpath(path.dirname(pkg.manifest_path));
      records.push(record("cargo", pkg, await originalNotices(directory, pkg.license_file)));
    }
    for (const dep of node.deps ?? []) {
      // Conservative: include normal and build transitive packages, not dev-only.
      if (!dep.dep_kinds?.length || dep.dep_kinds.some((kind) => kind.kind !== "dev")) pending.push(dep.pkg);
    }
  }
  if (!records.length) throw new Error("No resolved third-party Cargo packages");
  return records.sort((a, b) => order(a.purl, b.purl));
}

export function renderNotices(records, title) {
  return [
    "# " + title,
    "Third-party code remains under the original license(s). The following texts are preserved from the installed, locked package sources.",
    ...records.flatMap((pkg) => [
      `\n## ${pkg.name}@${pkg.version} — ${pkg.license}`,
      ...pkg.notices.flatMap((notice) => [
        `\n--- ${notice.file} (SHA-256 ${notice.sha256}) ---\n`,
        notice.text,
      ]),
    ]),
    "",
  ].join("\n");
}

export async function writeInventory(outputDirectory, kind, records, bundleHashes = undefined) {
  await mkdir(outputDirectory, { recursive: true });
  const filename = `THIRD-PARTY-${kind}-NOTICES.txt`;
  const notice = renderNotices(records, `CC-Fix ${kind} third-party notices`);
  const components = records.map((pkg) => ({ type: "library", name: pkg.name, version: pkg.version,
    purl: pkg.purl, licenses: [pkg.license.startsWith("SEE LICENSE IN ") ? { license: { name: pkg.license } } : { expression: pkg.license }] }));
  const inventory = { schemaVersion: 1, noticeFile: filename, noticeSha256: sha256(Buffer.from(notice)),
    components, bundledFiles: bundleHashes, sources: records.map(({ name, version, purl, notices }) => ({
      name, version, purl, files: notices.map(({ file, sha256: digest }) => ({ file, sha256: digest })),
    })) };
  await writeFile(path.join(outputDirectory, filename), notice, "utf8");
  await writeFile(path.join(outputDirectory, `THIRD-PARTY-${kind}-INVENTORY.json`), JSON.stringify(inventory, null, 2) + "\n", "utf8");
}

async function bundleHashes(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = entries.filter((x) => x.isFile() && x.name.endsWith(".js")).map((x) => x.name).sort(order);
  if (!files.includes("index.js") || !files.includes("sidecar.js")) throw new Error("Expected CLI and sidecar bundle");
  return Object.fromEntries(await Promise.all(files.map(async (file) => [file, sha256(await readFile(path.join(directory, file)))])));
}

export async function verifyInventory(directory, kind, verifyBundle = false) {
  const inventory = await readJson(path.join(directory, `THIRD-PARTY-${kind}-INVENTORY.json`));
  const expectedName = `THIRD-PARTY-${kind}-NOTICES.txt`;
  if (inventory.schemaVersion !== 1 || inventory.noticeFile !== expectedName || !inventory.components?.length || !inventory.sources?.length) {
    throw new Error("Invalid third-party license inventory: " + kind);
  }
  const actual = sha256(await readFile(path.join(directory, expectedName)));
  if (actual !== inventory.noticeSha256) throw new Error("Third-party notice digest mismatch: " + kind);
  if (verifyBundle && JSON.stringify(await bundleHashes(typeof verifyBundle === "string" ? verifyBundle : directory)) !== JSON.stringify(inventory.bundledFiles)) {
    throw new Error("Bundle changed since third-party notices were collected: " + kind);
  }
  return inventory;
}

async function collectCargoManifest(root, manifest) {
  const proc = spawnSync("cargo", ["metadata", "--locked", "--format-version", "1", "--filter-platform", "x86_64-pc-windows-msvc", "--manifest-path", manifest],
    { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (proc.status !== 0) throw new Error("Cargo metadata failed: " + (proc.error?.message ?? proc.stderr));
  return collectCargo(JSON.parse(proc.stdout));
}

async function main() {
  const mode = process.argv[2], root = defaultRoot, dist = path.join(root, "dist");
  if (mode === "npm") {
    const metadata = await readJson(path.join(dist, "metafile-esm.json"));
    await writeInventory(dist, "NPM", await collectNpm(root, metadata), await bundleHashes(dist));
    await verifyInventory(dist, "NPM", true);
  } else if (mode === "verify-npm") {
    await verifyInventory(dist, "NPM", true);
  } else if (mode === "rust-installer") {
    const packages = [...await collectCargoManifest(root, "native-helper/Cargo.toml"), ...await collectCargoManifest(root, "src-tauri/Cargo.toml")];
    const unique = [...new Map(packages.map((pkg) => [pkg.purl, pkg])).values()].sort((a, b) => order(a.purl, b.purl));
    const output = path.join(root, "release", "payload", "licenses");
    await writeInventory(output, "RUST", unique);
    await verifyInventory(output, "RUST");
  } else if (mode === "rust-npm") {
    const nativeDir = path.join(root, "native");
    if (await isFile(path.join(nativeDir, "cc-fix-native-helper.exe"))) {
      await writeInventory(nativeDir, "RUST", await collectCargoManifest(root, "native-helper/Cargo.toml"));
      await verifyInventory(nativeDir, "RUST");
    }
  } else {
    throw new Error("Usage: third-party-licenses.mjs npm|verify-npm|rust-installer|rust-npm");
  }
  console.log("Third-party license inventory verified: " + mode);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => { console.error(error.message); process.exitCode = 1; });
}
