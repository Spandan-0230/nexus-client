# Nexus

Cross-platform **Desktop + Android** E2EE client built with **Tauri v2**, **Rust**, **React/TypeScript**, **Firebase**, and **Vercel**.

## Repository Structure

```text
src/            # Shared React UI, Desktop theme (src/styles/theme.css), Auth & E2EE services
src-tauri/      # Tauri v2 Rust backend & desktop config (src-tauri/gen/ is gitignored)
android/        # Single-place Android config, mobile CSS, USB runner scripts, and guide
server/         # Vercel auth/OTP/recovery backend
hosting/        # Firebase Hosting OAuth & account recovery pages
docs/           # Cross-platform specs (e.g. docs/E2EE_SYNC_SPEC.md)
```

## Quick Start

- **Web / UI dev**: `npm install` → `npm run dev`
- **Typecheck + production build**: `npm run build`
- **Build server + run unit/guard tests**: `npm test`
- **Desktop (Tauri)**: `npm run tauri dev` *(requires MSVC Desktop C++ tools on Windows)*
- **Android (USB device)**: see [android/README.md](./android/README.md) (`npm run android:init` → `npm run android:dev`)

## Branch Workflow

- `master` is the shared integration branch for both Desktop and Android.
- Use focused branches (`feat/desktop-*`, `feat/android-*`, `feat/shared-*`) and open PRs into `master`.
- Never commit `.env*`, service-account JSONs, APKs/keystores, `src-tauri/gen/`, or nested `.git` directories.
