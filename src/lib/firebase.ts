import { initializeApp, getApps, getApp } from "firebase/app";
import { getAuth, GithubAuthProvider, GoogleAuthProvider } from "firebase/auth";
import { getFirestore } from "firebase/firestore";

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

// Default in-memory Firestore cache avoids @firebase/firestore@4.20.0 persistentLocalCache
// `fromDbTimestamp` crashes ("reading 'seconds'") on WebView2/Android while keeping instant
// frame-1 boot via `nexus_cached_profile_v1` and our own E2EE IndexedDB keystore.
export const db = getFirestore(firebaseApp);

export const googleProvider = new GoogleAuthProvider();
googleProvider.setCustomParameters({ prompt: "select_account" });

export const githubProvider = new GithubAuthProvider();
githubProvider.addScope("user:email");
