import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const scriptsDir = dirname(fileURLToPath(import.meta.url));
export const androidDir = resolve(scriptsDir, "..");
export const repoRoot = resolve(androidDir, "..");

export function syncAndroidConfig() {
  const src = join(androidDir, "config");
  const gen = join(repoRoot, "src-tauri", "gen", "android", "app", "src", "main");

  if (!existsSync(gen)) {
    console.error(
      "Missing src-tauri/gen/android. Run `npm run android:init` first."
    );
    return false;
  }

  const copies = [
    [
      join(src, "MainActivity.kt"),
      join(gen, "java", "com", "spandan", "nexus", "MainActivity.kt"),
    ],
    [join(src, "AndroidManifest.xml"), join(gen, "AndroidManifest.xml")],
    [join(src, "themes.xml"), join(gen, "res", "values", "themes.xml")],
    [join(src, "themes.xml"), join(gen, "res", "values-night", "themes.xml")],
  ];

  for (const [from, to] of copies) {
    if (!existsSync(from)) {
      console.error(`Missing source file: ${from}`);
      return false;
    }
    mkdirSync(dirname(to), { recursive: true });
    copyFileSync(from, to);
    console.log(`Synced ${from} -> ${to}`);
  }
  return true;
}

if (resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1] || "")) {
  if (!syncAndroidConfig()) {
    process.exit(1);
  }
}
