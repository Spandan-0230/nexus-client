import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join, resolve } from "node:path";

const repoRoot = resolve(import.meta.dirname, "..");
const releasesDir = join(repoRoot, "releases");
mkdirSync(releasesDir, { recursive: true });

const pkg = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"));
const version = pkg.version;
const tag = `v${version}`;
const repo = "Spandan-0230/nexus-client";

const args = process.argv.slice(2);
const notesIdx = args.indexOf("--notes");
const notes =
  notesIdx >= 0 && args[notesIdx + 1]
    ? args[notesIdx + 1]
    : `Nexus ${tag} release with performance improvements and fixes.`;
const publish = args.includes("--publish");

function sha256File(path) {
  const hash = createHash("sha256");
  hash.update(readFileSync(path));
  return hash.digest("hex");
}

// Stage build outputs into single gitignored `releases/` folder
const exeSources = [
  join(repoRoot, "src-tauri", "target", "release", "nexus-client.exe"),
  join(releasesDir, "nexus-client.exe"),
];
const apkSources = [
  join(repoRoot, "src-tauri", "gen", "android", "app", "build", "outputs", "apk", "universal", "release", "app-universal-release.apk"),
  join(repoRoot, "nexus-client.apk"),
  join(releasesDir, "nexus-client.apk"),
];

const exeDst = join(releasesDir, "nexus-client.exe");
const apkDst = join(releasesDir, "nexus-client.apk");

const foundExe = exeSources.find((p) => existsSync(p));
if (foundExe && foundExe !== exeDst) copyFileSync(foundExe, exeDst);

const foundApk = apkSources.find((p) => existsSync(p));
if (foundApk && foundApk !== apkDst) copyFileSync(foundApk, apkDst);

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
  const checkTag = spawnSync("gh", ["release", "view", tag, "--repo", repo], { stdio: "ignore" });
  const ghArgs =
    checkTag.status === 0
      ? ["release", "upload", tag, "--repo", repo, "--clobber", ...uploadFiles, manifestPath]
      : [
          "release",
          "create",
          tag,
          "--repo",
          repo,
          "--title",
          `Nexus ${tag}`,
          "--notes",
          notes,
          "--latest",
          ...uploadFiles,
          manifestPath,
        ];
  console.log(`Running: gh ${ghArgs.join(" ")}`);
  const res = spawnSync("gh", ghArgs, { cwd: repoRoot, stdio: "inherit" });
  if (res.status !== 0) process.exit(res.status || 1);
  console.log(`Published release ${tag}!`);
}
