import { initializeApp, getApps, getApp } from "firebase/app";
import { getAuth, GithubAuthProvider, GoogleAuthProvider } from "firebase/auth";
import { getFirestore, initializeFirestore, type Firestore } from "firebase/firestore";

export const firebaseConfig = {
  apiKey: import.meta.env.VITE_FIREBASE_API_KEY || "AIzaSyByGMjJ3MTxujVWxinoZUFgV_-Wtw5wt4Y",
  authDomain: import.meta.env.VITE_FIREBASE_AUTH_DOMAIN || "studio-9065238273-1cb46.firebaseapp.com",
  projectId: import.meta.env.VITE_FIREBASE_PROJECT_ID || "studio-9065238273-1cb46",
  storageBucket: import.meta.env.VITE_FIREBASE_STORAGE_BUCKET || "studio-9065238273-1cb46.firebasestorage.app",
  messagingSenderId: import.meta.env.VITE_FIREBASE_MESSAGING_SENDER_ID || "802314776330",
  appId: import.meta.env.VITE_FIREBASE_APP_ID || "1:802314776330:web:57a919b4dce9cb8e3914f3",
};

export const firebaseApp = getApps().length ? getApp() : initializeApp(firebaseConfig);
export const auth = getAuth(firebaseApp);

// Android WebView processes frozen/resumed by OEM background freezers (e.g. moto_freezer)
// can trigger @firebase/firestore@4.20.0 PersistentWriteStream.onFirst assertion 0xda08
// over WebChannel streaming. Force HTTP long-polling with a 20s timeout on Android WebView
// (cannot be combined with experimentalAutoDetectLongPolling).
const isAndroidWebView =
  typeof window !== "undefined" &&
  ("NexusAndroidAuth" in window || /Android/i.test(navigator.userAgent || ""));

function createFirestore(): Firestore {
  // Default in-memory Firestore cache avoids @firebase/firestore persistentLocalCache
  // `fromDbTimestamp` crashes ("reading 'seconds'") on WebView2/Android while keeping instant
  // frame-1 boot via `nexus_cached_profile_v1` and our own E2EE IndexedDB keystore.
  // Android WebView OEM background freezers (e.g. moto_freezer) can trigger watch-stream
  // internal assertions (`ca9` -> cascading `b815`) over WebChannel streaming, so force
  // HTTP long-polling on Android WebView for rock-solid sync stability.
  if (isAndroidWebView) {
    try {
      return initializeFirestore(firebaseApp, {
        experimentalForceLongPolling: true,
        experimentalLongPollingOptions: { timeoutSeconds: 20 },
      });
    } catch {
      // Vite HMR or duplicate module evaluation: reuse already-initialized instance.
      return getFirestore(firebaseApp);
    }
  }
  return getFirestore(firebaseApp);
}

export function isFirestoreAssertionError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : typeof err === "string" ? err : "";
  return /INTERNAL ASSERTION FAILED|ID:\s*(ca9|b815)|0xda08/i.test(msg);
}

export const db = createFirestore();

export const googleProvider = new GoogleAuthProvider();
googleProvider.setCustomParameters({ prompt: "select_account" });

export const githubProvider = new GithubAuthProvider();
githubProvider.addScope("user:email");
