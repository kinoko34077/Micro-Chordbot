import assert from "node:assert/strict";
import {execFile} from "node:child_process";
import {cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {promisify} from "node:util";
import vm from "node:vm";
import {fileURLToPath} from "node:url";

const execFileAsync = promisify(execFile);
const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const codeRoot = path.join(repoRoot, "code");
const generator = path.join(codeRoot, "tools", "generate-pwa-cache.mjs");

async function walkRuntimeModules(root, relative = "") {
  const entries = await readdir(path.join(root, relative), {withFileTypes: true});
  const files = [];
  for (const entry of entries) {
    const next = path.join(relative, entry.name);
    if (entry.isDirectory()) {
      files.push(...await walkRuntimeModules(root, next));
    } else if (entry.isFile() && /\.(?:mjs|js)$/.test(entry.name)) {
      files.push(next.split(path.sep).join("/"));
    }
  }
  return files;
}

async function readManifest(siteRoot) {
  const source = await readFile(path.join(siteRoot, "pwa-cache-manifest.js"), "utf8");
  const context = {self: {}};
  vm.runInNewContext(source, context);
  return context.self.__MU_CHORDBOT_PWA_CACHE__;
}

async function runGenerator(siteRoot) {
  const {stdout} = await execFileAsync(process.execPath, [generator, "--site", siteRoot]);
  return JSON.parse(stdout.trim());
}

function staticImports(source) {
  return [...source.matchAll(/from\s+["'](\.\.?\/[^"']+\.(?:mjs|js))["']/g)].map((match) => match[1]);
}

test("generated precache manifest covers the complete static runtime module graph", async () => {
  const manifest = await readManifest(codeRoot);
  const assets = new Set(manifest.assets);
  for (const directory of ["src", "ratio-mode"]) {
    const modules = await walkRuntimeModules(path.join(codeRoot, directory));
    for (const module of modules) {
      const asset = `./${directory}/${module}`;
    assert.ok(assets.has(asset), `missing runtime module from precache: ${asset}`);

    const source = await readFile(path.join(codeRoot, directory, module), "utf8");
    for (const specifier of staticImports(source)) {
      const resolved = path.posix.normalize(path.posix.join(`./${directory}`, path.posix.dirname(module), specifier));
      const normalized = resolved.startsWith(".") ? resolved : `./${resolved}`;
      assert.ok(assets.has(normalized), `missing imported module from precache: ${normalized}`);
    }
    }
  }

  for (const required of [
    "./",
    "./index.html",
    "./styles.css",
    "./manifest.webmanifest",
    "./default_project.mcb",
    "./icons/apple-touch-icon.png",
    "./icons/icon-192.png",
    "./icons/icon-512.png",
    "./ratio-mode/",
    "./ratio-mode/index.html",
    "./ratio-mode/style.css",
    "./ratio-mode/app.js",
    "./ratio-mode/model.mjs",
    "./ratio-mode/loudness.mjs",
    "./pwa-version.js",
    "./pwa-cache-manifest.js",
  ]) {
    assert.ok(assets.has(required), `missing offline asset: ${required}`);
  }
});

test("generator is deterministic and a default-project-only change advances the cache version", async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "mcb-pwa-"));
  const tempCode = path.join(tempRoot, "code");
  try {
    await cp(codeRoot, tempCode, {recursive: true});

    const first = await runGenerator(tempCode);
    const firstVersionSource = await readFile(path.join(tempCode, "pwa-version.js"), "utf8");
    const firstManifestSource = await readFile(path.join(tempCode, "pwa-cache-manifest.js"), "utf8");

    const second = await runGenerator(tempCode);
    assert.equal(second.version, first.version);
    assert.equal(await readFile(path.join(tempCode, "pwa-version.js"), "utf8"), firstVersionSource);
    assert.equal(await readFile(path.join(tempCode, "pwa-cache-manifest.js"), "utf8"), firstManifestSource);

    const defaultPath = path.join(tempCode, "default_project.mcb");
    const before = await readFile(defaultPath);
    await writeFile(defaultPath, Buffer.concat([before, Buffer.from("\nissue-10-version-probe\n")]));

    const changed = await runGenerator(tempCode);
    assert.notEqual(changed.version, first.version);
    assert.deepEqual(changed.assets, first.assets);

    const ratioModule = path.join(tempCode, "ratio-mode", "loudness.mjs");
    await writeFile(ratioModule, (await readFile(ratioModule, "utf8")) + "\n// cache-version-probe\n");
    const ratioChanged = await runGenerator(tempCode);
    assert.notEqual(ratioChanged.version, changed.version);
    assert.deepEqual(ratioChanged.assets, changed.assets);
  } finally {
    await rm(tempRoot, {recursive: true, force: true});
  }
});

test("committed precache manifest and version equal the generator output for the tracked source tree", async (t) => {
  // Compare the tracked (HEAD) source tree with itself. The working tree is
  // deliberately not used: CI regenerates it first, and the Pages workflow
  // replaces default_project.mcb with the published project before running
  // this suite, which legitimately yields a different digest.
  try {
    await execFileAsync("git", ["-C", codeRoot, "rev-parse", "--is-inside-work-tree"]);
  } catch {
    t.skip("not inside a git checkout");
    return;
  }
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "mcb-pwa-drift-"));
  const tempCode = path.join(tempRoot, "code");
  try {
    await mkdir(tempCode, {recursive: true});
    await execFileAsync("sh", ["-c", 'git -C "$1" archive --format=tar HEAD . | tar -x -C "$2"', "sh", codeRoot, tempCode]);
    const committed = {};
    for (const name of ["pwa-cache-manifest.js", "pwa-version.js"]) {
      committed[name] = await readFile(path.join(tempCode, name), "utf8");
    }
    await runGenerator(tempCode);
    for (const name of Object.keys(committed)) {
      assert.equal(
        committed[name],
        await readFile(path.join(tempCode, name), "utf8"),
        `${name} is stale: run node code/tools/generate-pwa-cache.mjs --site code and commit the result`,
      );
    }
  } finally {
    await rm(tempRoot, {recursive: true, force: true});
  }
});

test("clean-profile install set is sufficient for an offline module launch", async () => {
  const manifest = await readManifest(codeRoot);
  const cached = new Map();

  for (const asset of manifest.assets) {
    const relative = asset === "./" ? "index.html" :
      asset === "./ratio-mode/" ? "ratio-mode/index.html" : asset.replace(/^\.\//, "");
    cached.set(asset, await readFile(path.join(codeRoot, relative)));
  }

  const seen = new Set();
  const visit = async (asset) => {
    if (seen.has(asset)) return;
    seen.add(asset);
    assert.ok(cached.has(asset), `offline cache miss: ${asset}`);

    if (!/\.(?:mjs|js)$/.test(asset) ||
        !["./src/", "./ratio-mode/"].some(prefix=>asset.startsWith(prefix))) return;
    const source = cached.get(asset).toString("utf8");
    const importerDir = path.posix.dirname(asset);
    for (const specifier of staticImports(source)) {
      const resolved = path.posix.normalize(path.posix.join(importerDir, specifier));
      await visit(resolved.startsWith(".") ? resolved : `./${resolved}`);
    }
  };

  await visit("./src/app.js");
  await visit("./ratio-mode/app.js");
  assert.ok(seen.has("./ratio-mode/loudness.mjs"), "ratio loudness module not cached for offline startup");
  assert.ok(seen.size >= 12, "expected both app module graphs to be traversed");
});

test("service worker update replaces only versioned caches and never resets IndexedDB", async () => {
  const source = await readFile(path.join(codeRoot, "service-worker.js"), "utf8");
  assert.match(source, /cache:\s*"reload"/);
  assert.match(source, /key\.startsWith\(CACHE_PREFIX\)/);
  assert.match(source, /key !== CACHE_NAME/);
  assert.doesNotMatch(source, /indexedDB|deleteDatabase/i);
  assert.match(source, /cache\.match\(event\.request\)/);
});


test("APP-ICON-1 keeps the existing identity and provides raster icon fallbacks", async () => {
  const html = await readFile(path.join(codeRoot, "index.html"), "utf8");
  assert.ok(html.includes('<link rel="apple-touch-icon" sizes="180x180" href="./icons/apple-touch-icon.png">'));
  const manifest = JSON.parse(await readFile(path.join(codeRoot, "manifest.webmanifest"), "utf8"));
  assert.equal(manifest.id, "./");
  assert.equal(manifest.start_url, "./");
  assert.equal(manifest.scope, "./");
  assert.equal(manifest.display, "standalone");
  for (const size of [192, 512]) {
    assert.ok(manifest.icons.some(i => i.src === `./icons/icon-${size}.png` && i.sizes === `${size}x${size}` && i.type === "image/png" && i.purpose === "any"));
    assert.ok(manifest.icons.some(i => i.src === `./icons/icon-${size}.svg` && i.purpose === "maskable"));
  }
  for (const [name, size] of [["apple-touch-icon.png", 180], ["icon-192.png", 192], ["icon-512.png", 512]]) {
    const bytes = await readFile(path.join(codeRoot, "icons", name));
    assert.equal(bytes.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
    assert.equal(bytes.readUInt32BE(16), size);
    assert.equal(bytes.readUInt32BE(20), size);
  }
});
