import { createHash } from "node:crypto";
import { closeSync, copyFileSync, existsSync, mkdirSync, openSync, readFileSync, readSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join, resolve } from "node:path";

const repoRoot = resolve(import.meta.dirname, "..");
const releasesDir = join(repoRoot, "releases");
mkdirSync(releasesDir, { recursive: true });

const pkg = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"));
const tauriConf = JSON.parse(readFileSync(join(repoRoot, "src-tauri", "tauri.conf.json"), "utf8"));
const cargoToml = readFileSync(join(repoRoot, "src-tauri", "Cargo.toml"), "utf8");
const cargoPkgSection = (cargoToml.split(/^\[package\]\r?\n/m)[1] || "").split(/^\[/m)[0];
const updaterSrc = readFileSync(join(repoRoot, "src", "services", "updaterService.ts"), "utf8");
const cargoVerMatch = cargoPkgSection.match(/^version\s*=\s*"([^"]+)"/m);
const updaterVerMatch = updaterSrc.match(/APP_VERSION_FALLBACK\s*=\s*"([^"]+)"/);
const version = pkg.version;
const versionChecks = [
  ["package.json", version],
  ["src-tauri/tauri.conf.json", tauriConf.version],
  ["src-tauri/Cargo.toml", cargoVerMatch?.[1] || ""],
  ["src/services/updaterService.ts", updaterVerMatch?.[1] || ""],
];
if (!version || typeof version !== "string" || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) {
  console.error(`Invalid version in package.json: "${version}"`);
  process.exit(1);
}
const mismatches = versionChecks.filter(([, v]) => v !== version);
if (mismatches.length > 0) {
  console.error(
    `Version mismatch detected: ${versionChecks.map(([k, v]) => `${k}=${v}`).join(", ")}`
  );
  process.exit(1);
}
const tag = `v${version}`;
const githubRefName = (process.env.GITHUB_REF_NAME || "").trim();
if (process.env.GITHUB_REF_TYPE === "tag" && githubRefName && githubRefName !== tag) {
  console.error(`Git tag "${githubRefName}" does not match package version "${tag}".`);
  process.exit(1);
}
const isPrerelease = version.includes("-");
const repo = "Spandan-0230/nexus-client";

const args = process.argv.slice(2);
let notes = `Nexus ${tag} release with performance improvements and fixes.`;
let publish = false;
let allowPartial = false;
for (let i = 0; i < args.length; i += 1) {
  const arg = args[i];
  if (arg === "--publish") {
    publish = true;
  } else if (arg === "--allow-partial") {
    allowPartial = true;
  } else if (arg === "--notes") {
    const next = args[i + 1];
    if (next === undefined || next.startsWith("--") || !next.trim()) {
      console.error("Flag --notes requires a non-empty value (use --notes=... if text starts with --).");
      process.exit(1);
    }
    notes = next;
    i += 1;
  } else if (arg.startsWith("--notes=")) {
    const val = arg.slice("--notes=".length);
    if (!val.trim()) {
      console.error("Flag --notes= requires a non-empty value.");
      process.exit(1);
    }
    notes = val;
  } else {
    console.error(`Unknown argument: "${arg}"`);
    process.exit(1);
  }
}

function sha256File(path) {
  const hash = createHash("sha256");
  const buf = Buffer.allocUnsafe(64 * 1024);
  const fd = openSync(path, "r");
  try {
    let bytesRead = 0;
    do {
      bytesRead = readSync(fd, buf, 0, buf.length, null);
      if (bytesRead > 0) hash.update(buf.subarray(0, bytesRead));
    } while (bytesRead > 0);
  } finally {
    closeSync(fd);
  }
  return hash.digest("hex");
}

// Always consolidate release binaries into one canonical gitignored `releases/` folder
const exeSources = [
  join(repoRoot, "src-tauri", "target", "release", "nexus-client.exe"),
  join(releasesDir, "nexus-client.exe"),
];
const apkSources = [
  join(repoRoot, "src-tauri", "gen", "android", "app", "build", "outputs", "apk", "universal", "release", "app-universal-release.apk"),
  join(releasesDir, "nexus-client.apk"),
];

const exeDst = join(releasesDir, "nexus-client.exe");
const apkDst = join(releasesDir, "nexus-client.apk");

function moveIntoReleases(sources, dst) {
  const found = sources.find((p) => existsSync(p));
  if (!found || found === dst) return;
  copyFileSync(found, dst);
  try {
    unlinkSync(found);
  } catch (err) {
    console.warn(`WARN: Could not remove duplicate ${found}: ${err?.message || err}`);
  }
}

moveIntoReleases(exeSources, exeDst);
moveIntoReleases(apkSources, apkDst);

const platforms = {};
const uploadFiles = [];

if (existsSync(exeDst)) {
  platforms["windows-x86_64"] = {
    url: `https://github.com/${repo}/releases/download/${tag}/nexus-client.exe`,
    sha256: sha256File(exeDst),
    size: statSync(exeDst).size,
  };
  uploadFiles.push(exeDst);
} else {
  console.warn(`WARN: Missing ${exeDst}`);
}

if (existsSync(apkDst)) {
  platforms["android-universal"] = {
    url: `https://github.com/${repo}/releases/download/${tag}/nexus-client.apk`,
    sha256: sha256File(apkDst),
    size: statSync(apkDst).size,
  };
  uploadFiles.push(apkDst);
} else {
  console.warn(`WARN: Missing ${apkDst}`);
}

if (uploadFiles.length === 0) {
  console.error("No build artifacts found. Build nexus-client.exe and/or nexus-client.apk first.");
  process.exit(1);
}
if (publish && uploadFiles.length < 2 && !allowPartial) {
  console.error(
    "Refusing to publish partial release without both nexus-client.exe and nexus-client.apk. Pass --allow-partial to override."
  );
  process.exit(1);
}
for (const file of uploadFiles) {
  const st = statSync(file);
  console.log(`Artifact: ${file} (${st.size} bytes, modified ${st.mtime.toISOString()})`);
}

const manifest = {
  version,
  tag,
  publishedAt: new Date().toISOString(),
  notes,
  platforms,
};

const manifestPath = join(releasesDir, "latest.json");
writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
console.log(`Staged artifacts & manifest in ${releasesDir}:`);
console.log(JSON.stringify(manifest, null, 2));

if (publish) {
  const checkTag = spawnSync("gh", ["release", "view", tag, "--repo", repo], {
    encoding: "utf8",
  });
  const stderrLower = String(checkTag.stderr || "").toLowerCase();
  const isMissingRelease =
    checkTag.status !== 0 &&
    (stderrLower.includes("release not found") || stderrLower.includes("404"));
  if (checkTag.status !== 0 && !isMissingRelease) {
    console.error(`Failed checking existing release ${tag}: ${checkTag.stderr || "unknown error"}`);
    process.exit(1);
  }

  // If publishing partially onto an existing release, preserve existing platform manifest entries.
  if (allowPartial && checkTag.status === 0 && Object.keys(platforms).length < 2) {
    const dl = spawnSync(
      "gh",
      ["release", "download", tag, "--repo", repo, "--pattern", "latest.json", "--output", "-"],
      { encoding: "utf8" }
    );
    if (dl.status === 0 && dl.stdout) {
      try {
        const prev = JSON.parse(dl.stdout);
        if (prev?.platforms && typeof prev.platforms === "object") {
          for (const [k, v] of Object.entries(prev.platforms)) {
            if (!platforms[k] && v && typeof v === "object") {
              platforms[k] = v;
            }
          }
          manifest.platforms = platforms;
          writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
        }
      } catch {
        // leave current manifest untouched if existing latest.json is malformed
      }
    }
  }

  const shouldMarkLatest = !isPrerelease;
  if (checkTag.status === 0) {
    const uploadArgs = [
      "release",
      "upload",
      tag,
      "--repo",
      repo,
      "--clobber",
      ...uploadFiles,
      manifestPath,
    ];
    console.log(`Running: gh ${uploadArgs.join(" ")}`);
    const res = spawnSync("gh", uploadArgs, { cwd: repoRoot, stdio: "inherit" });
    if (res.status !== 0) process.exit(res.status || 1);
    const draftCheck = spawnSync(
      "gh",
      ["release", "view", tag, "--repo", repo, "--json", "isDraft"],
      { encoding: "utf8" }
    );
    if (draftCheck.status === 0 && draftCheck.stdout) {
      try {
        if (JSON.parse(draftCheck.stdout)?.isDraft === true) {
          const editArgs = [
            "release",
            "edit",
            tag,
            "--repo",
            repo,
            "--draft=false",
            ...(shouldMarkLatest ? ["--latest"] : []),
          ];
          console.log(`Running: gh ${editArgs.join(" ")}`);
          const pubRes = spawnSync("gh", editArgs, { cwd: repoRoot, stdio: "inherit" });
          if (pubRes.status !== 0) process.exit(pubRes.status || 1);
        }
      } catch {
        // leave release state as-is if JSON parse fails
      }
    }
  } else {
    // Create as draft first, then publish once all assets & latest.json are completely uploaded.
    const createArgs = [
      "release",
      "create",
      tag,
      "--repo",
      repo,
      "--draft",
      "--title",
      `Nexus ${tag}`,
      "--notes",
      notes,
      ...(isPrerelease ? ["--prerelease"] : []),
      ...uploadFiles,
      manifestPath,
    ];
    console.log(`Running: gh ${createArgs.join(" ")}`);
    const res = spawnSync("gh", createArgs, { cwd: repoRoot, stdio: "inherit" });
    if (res.status !== 0) process.exit(res.status || 1);
    const editArgs = [
      "release",
      "edit",
      tag,
      "--repo",
      repo,
      "--draft=false",
      ...(shouldMarkLatest ? ["--latest"] : []),
    ];
    console.log(`Running: gh ${editArgs.join(" ")}`);
    const pubRes = spawnSync("gh", editArgs, { cwd: repoRoot, stdio: "inherit" });
    if (pubRes.status !== 0) process.exit(pubRes.status || 1);
  }
  console.log(`Published release ${tag}!`);
}
