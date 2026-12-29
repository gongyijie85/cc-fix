import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import os from "node:os";
import { mkdtemp, mkdir, writeFile, rm, readFile, symlink } from "node:fs/promises";
import { createHash } from "node:crypto";
import { collectNpm, collectCargo, writeInventory, verifyInventory } from "./third-party-licenses.mjs";

const syntheticLicense = "Synthetic MIT license with copyright and permission notice.\n";
async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "cc-fix-license-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}
async function fakeNpm(root, name, { licenseText = syntheticLicense, license = "MIT" } = {}) {
  const dir = path.join(root, "node_modules", name);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, "package.json"), JSON.stringify({ name, version: "1.0.0", license }));
  await writeFile(path.join(dir, "index.js"), "export const n = 1;");
  if (licenseText !== null) await writeFile(path.join(dir, "LICENSE"), licenseText);
  return `node_modules/${name}/index.js`;
}
function metafile(inputs) {
  return { outputs: { "dist/index.js": { inputs: Object.fromEntries(inputs.map(([file, bytes]) => [file, { bytesInOutput: bytes }])) } } };
}

test("uses only npm packages actually represented in bundled output, including a transitive package", async (t) => {
  const root = await fixture(t);
  const first = await fakeNpm(root, "real-first");
  const transitive = await fakeNpm(root, "real-transitive");
  const unused = await fakeNpm(root, "not-bundled", { licenseText: null });
  const records = await collectNpm(root, metafile([[first, 5], [transitive, 4], [unused, 0]]));
  assert.deepEqual(records.map((p) => p.name), ["real-first", "real-transitive"]);
  assert.equal(records[0].notices[0].text, syntheticLicense);
});

test("canonicalizes a repository reached through a directory alias", async (t) => {
  const root = await fixture(t);
  const physical = path.join(root, "physical");
  await mkdir(physical);
  const file = await fakeNpm(physical, "aliased");
  const alias = path.join(root, "alias");
  await symlink(physical, alias, process.platform === "win32" ? "junction" : "dir");
  const records = await collectNpm(alias, metafile([[file, 7]]));
  assert.equal(records[0].name, "aliased");
});

test("rejects a package symlink escaping the canonical repository", async (t) => {
  const root = await fixture(t);
  const other = await fixture(t);
  await fakeNpm(other, "escaped");
  await mkdir(path.join(root, "node_modules"));
  await symlink(path.join(other, "node_modules", "escaped"), path.join(root, "node_modules", "escaped"), process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(collectNpm(root, metafile([["node_modules/escaped/index.js", 7]])), /outside repository/);
});

test("fails closed when a package declares MIT but omits the original license file", async (t) => {
  const root = await fixture(t);
  const missing = await fakeNpm(root, "missing", { licenseText: null });
  await assert.rejects(collectNpm(root, metafile([[missing, 4]])), /No upstream license text/);
});

test("fails closed when a real bundled package has no license declaration", async (t) => {
  const root = await fixture(t);
  const missing = await fakeNpm(root, "missing-metadata", { license: "" });
  await assert.rejects(collectNpm(root, metafile([[missing, 4]])), /Missing license declaration/);
});

test("a transitive GPL or unknown license demands manual review, even with full text", async (t) => {
  const root = await fixture(t);
  const file = await fakeNpm(root, "restricted-transitive", { license: "GPL-3.0-only" });
  await assert.rejects(collectNpm(root, metafile([[file, 5]])), /Unreviewed bundled license/);
});

test("reviewed permissive dual-license expressions are accepted together", async (t) => {
  const root = await fixture(t);
  const file = await fakeNpm(root, "dual", { license: "MIT OR Apache-2.0" });
  const records = await collectNpm(root, metafile([[file, 5]]));
  assert.equal(records[0].license, "MIT OR Apache-2.0");
});

test("original notice and build output integrity are verified; tampering fails", async (t) => {
  const root = await fixture(t);
  const a = await fakeNpm(root, "first");
  const records = await collectNpm(root, metafile([[a, 10]]));
  const dist = path.join(root, "dist");
  await mkdir(dist);
  const bytes = Buffer.from("fake JS");
  const hash = createHash("sha256").update(bytes).digest("hex");
  await writeFile(path.join(dist, "index.js"), bytes);
  await writeFile(path.join(dist, "sidecar.js"), bytes);
  await writeInventory(dist, "NPM", records, { "index.js": hash, "sidecar.js": hash });
  await verifyInventory(dist, "NPM", true);
  const notice = path.join(dist, "THIRD-PARTY-NPM-NOTICES.txt");
  assert.ok((await readFile(notice, "utf8")).includes(syntheticLicense));
  await writeFile(path.join(dist, "index.js"), "changed JS");
  await assert.rejects(verifyInventory(dist, "NPM", true), /Bundle changed/);
  await writeFile(path.join(dist, "index.js"), bytes);
  await writeFile(notice, "incomplete notice");
  await assert.rejects(verifyInventory(dist, "NPM", true), /digest mismatch/);
});

test("Cargo resolves normal/build transitive packages and excludes dev-only dependency", async (t) => {
  const root = await fixture(t);
  const pkgs = [];
  for (const name of ["app", "normal", "nested", "builddep", "dev"]) {
    const dir = path.join(root, name);
    await mkdir(dir);
    await writeFile(path.join(dir, "Cargo.toml"), "[package]");
    if (name !== "dev") await writeFile(path.join(dir, "LICENSE-MIT"), syntheticLicense);
    pkgs.push({ id: name, name, version: "1.0.0", license: "MIT", manifest_path: path.join(dir, "Cargo.toml") });
  }
  const dep = (pkg, kind) => ({ pkg, dep_kinds: [{ kind }] });
  const metadata = { packages: pkgs, resolve: { root: "app", nodes: [
    { id: "app", deps: [dep("normal", null), dep("builddep", "build"), dep("dev", "dev")] },
    { id: "normal", deps: [dep("nested", null)] },
    { id: "nested", deps: [] }, { id: "builddep", deps: [] }, { id: "dev", deps: [] },
  ] } };
  const records = await collectCargo(metadata);
  assert.deepEqual(records.map((p) => p.name), ["builddep", "nested", "normal"]);
  await rm(path.join(root, "nested", "LICENSE-MIT"));
  await assert.rejects(collectCargo(metadata), /No upstream license text/);
});
