import { useEffect, useState } from "react";
import { ExternalLink } from "lucide-react";
import { usePrivacyPrefs } from "../services/privacyService";
import { auth } from "../lib/firebase";
import { registerLogoutHook } from "../services/authBridge";

export interface LinkPreviewData {
  url: string;
  domain: string;
  title: string;
  description?: string;
  image?: string;
  siteName?: string;
}

const API_BASE =
  (import.meta.env.VITE_AUTH_API_URL as string | undefined)?.replace(/\/+$/, "") ||
  "https://nexus-client-eta.vercel.app";

const POSITIVE_CACHE_TTL_MS = 30 * 60 * 1000;
const NEGATIVE_CACHE_TTL_MS = 5 * 60 * 1000;
const MAX_CACHE_ENTRIES = 200;
const MAX_THUMB_CACHE_ENTRIES = 60;

interface CacheEntry {
  data: LinkPreviewData | null;
  expiresAt: number;
}

const previewCache = new Map<string, CacheEntry>();
const thumbBlobCache = new Map<string, { blob: Blob; expiresAt: number }>();
const inflight = new Map<string, Promise<LinkPreviewData | null>>();

function getCachedThumbBlob(url: string): Blob | null {
  const entry = thumbBlobCache.get(url);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    thumbBlobCache.delete(url);
    return null;
  }
  thumbBlobCache.delete(url);
  thumbBlobCache.set(url, entry);
  return entry.blob;
}

function setCachedThumbBlob(url: string, blob: Blob): void {
  if (thumbBlobCache.has(url)) thumbBlobCache.delete(url);
  while (thumbBlobCache.size >= MAX_THUMB_CACHE_ENTRIES) {
    const oldestKey = thumbBlobCache.keys().next().value;
    if (oldestKey === undefined) break;
    thumbBlobCache.delete(oldestKey);
  }
  thumbBlobCache.set(url, { blob, expiresAt: Date.now() + POSITIVE_CACHE_TTL_MS });
}

function getCachedPreview(url: string): { hit: true; data: LinkPreviewData | null } | { hit: false } {
  const entry = previewCache.get(url);
  if (!entry) return { hit: false };
  if (Date.now() > entry.expiresAt) {
    previewCache.delete(url);
    return { hit: false };
  }
  // Refresh insertion order for lightweight LRU eviction
  previewCache.delete(url);
  previewCache.set(url, entry);
  return { hit: true, data: entry.data };
}

function setCachedPreview(url: string, data: LinkPreviewData | null): void {
  if (previewCache.has(url)) {
    previewCache.delete(url);
  }
  while (previewCache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = previewCache.keys().next().value;
    if (oldestKey === undefined) break;
    previewCache.delete(oldestKey);
  }
  previewCache.set(url, {
    data,
    expiresAt: Date.now() + (data ? POSITIVE_CACHE_TTL_MS : NEGATIVE_CACHE_TTL_MS),
  });
}

registerLogoutHook(() => {
  previewCache.clear();
  thumbBlobCache.clear();
  inflight.clear();
});

export function extractFirstHttpUrl(text: string): string | null {
  if (!text) return null;
  const match = text.match(/https?:\/\/[^\s<>"'`]+/i);
  if (!match) return null;
  const urlMatch = match[0].match(/^(.*?)([.,;:!?)]*)$/);
  let cleanUrl = urlMatch ? urlMatch[1] : match[0];
  let trailing = urlMatch ? urlMatch[2] : "";
  // Keep balanced closing parentheses in URLs such as Wikipedia links.
  while (trailing.startsWith(")")) {
    const openCount = (cleanUrl.match(/\(/g) || []).length;
    const closeCount = (cleanUrl.match(/\)/g) || []).length;
    if (closeCount < openCount) {
      cleanUrl += ")";
      trailing = trailing.slice(1);
    } else {
      break;
    }
  }
  try {
    const u = new URL(cleanUrl);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    if (u.hostname === "localhost" || u.hostname.startsWith("127.")) return null;
    return u.toString();
  } catch {
    return null;
  }
}

async function fetchLinkPreview(url: string): Promise<LinkPreviewData | null> {
  const cached = getCachedPreview(url);
  if (cached.hit) return cached.data;
  const existing = inflight.get(url);
  if (existing) return existing;

  const task = (async () => {
    try {
      const token = await auth.currentUser?.getIdToken().catch(() => null);
      if (!token) return null;
      const res = await fetch(
        `${API_BASE}/api/link-preview?url=${encodeURIComponent(url)}`,
        {
          headers: { Authorization: `Bearer ${token}` },
        }
      );
      if (!res.ok) {
        // Do not permanently cache transient rate-limit or server errors
        if (res.status !== 429 && res.status < 500) {
          setCachedPreview(url, null);
        }
        return null;
      }
      const data = (await res.json()) as Partial<LinkPreviewData>;
      if (!data?.title || !data?.domain) {
        setCachedPreview(url, null);
        return null;
      }
      const safeHref =
        typeof data.url === "string" && /^https?:\/\//i.test(data.url) ? data.url : url;
      const clean: LinkPreviewData = {
        url: safeHref,
        domain: data.domain,
        title: data.title,
        description: typeof data.description === "string" ? data.description : undefined,
        image:
          typeof data.image === "string" && data.image.startsWith("https://")
            ? data.image
            : undefined,
        siteName: typeof data.siteName === "string" ? data.siteName : undefined,
      };
      setCachedPreview(url, clean);
      return clean;
    } catch {
      // Transient network failure — allow retrying later
      return null;
    } finally {
      inflight.delete(url);
    }
  })();

  inflight.set(url, task);
  return task;
}

export function LinkPreviewCard({ text }: { text: string }) {
  const { linkPreviewsEnabled } = usePrivacyPrefs();
  const url = linkPreviewsEnabled ? extractFirstHttpUrl(text) : null;
  const [data, setData] = useState<LinkPreviewData | null>(() => {
    if (!url) return null;
    const cached = getCachedPreview(url);
    return cached.hit ? cached.data : null;
  });
  const [thumbUrl, setThumbUrl] = useState<string | null>(null);

  useEffect(() => {
    if (!url) {
      setData(null);
      return;
    }
    const cached = getCachedPreview(url);
    if (cached.hit) {
      setData(cached.data);
      return;
    }
    setData(null);
    let alive = true;
    void fetchLinkPreview(url).then((res) => {
      if (alive) setData(res);
    });
    return () => {
      alive = false;
    };
  }, [url]);

  // Fetch thumbnail strictly through the authenticated Nexus proxy so client IP is never exposed
  useEffect(() => {
    const imageUrl = linkPreviewsEnabled ? data?.image : undefined;
    if (!imageUrl) {
      setThumbUrl(null);
      return;
    }
    let alive = true;
    let objectUrl: string | null = null;
    const cachedBlob = getCachedThumbBlob(imageUrl);
    if (cachedBlob) {
      objectUrl = URL.createObjectURL(cachedBlob);
      setThumbUrl(objectUrl);
      return () => {
        alive = false;
        setThumbUrl(null);
        if (objectUrl) URL.revokeObjectURL(objectUrl);
      };
    }

    const controller = new AbortController();

    void (async () => {
      try {
        const token = await auth.currentUser?.getIdToken().catch(() => null);
        if (!token || !alive) return;
        const res = await fetch(
          `${API_BASE}/api/link-preview-image?url=${encodeURIComponent(imageUrl)}`,
          {
            headers: { Authorization: `Bearer ${token}` },
            signal: controller.signal,
          }
        );
        if (!res.ok || !alive) return;
        const blob = await res.blob();
        if (!alive) return;
        if (!blob.type.startsWith("image/") || blob.type.toLowerCase().includes("svg")) {
          return;
        }
        setCachedThumbBlob(imageUrl, blob);
        objectUrl = URL.createObjectURL(blob);
        setThumbUrl(objectUrl);
      } catch {
        // Silently hide thumbnail on proxy failure — never fall back to direct third-party load
      }
    })();

    return () => {
      alive = false;
      controller.abort();
      setThumbUrl(null);
      if (objectUrl) {
        URL.revokeObjectURL(objectUrl);
      }
    };
  }, [linkPreviewsEnabled, data?.image]);

  if (!linkPreviewsEnabled || !data) return null;

  return (
    <a
      href={data.url}
      target="_blank"
      rel="noopener noreferrer"
      className="nx-link-preview"
      onClick={(e) => e.stopPropagation()}
    >
      <div className="nx-link-preview-copy">
        <span className="nx-link-preview-domain">
          <span>{data.siteName || data.domain}</span>
          <ExternalLink size={10.5} strokeWidth={2} aria-hidden="true" />
        </span>
        <span className="nx-link-preview-title">{data.title}</span>
        {data.description && (
          <span className="nx-link-preview-desc">{data.description}</span>
        )}
      </div>
      {thumbUrl && (
        <img
          src={thumbUrl}
          alt=""
          loading="lazy"
          className="nx-link-preview-img"
          onError={() => {
            setThumbUrl((prev) => {
              if (prev) URL.revokeObjectURL(prev);
              return null;
            });
          }}
        />
      )}
    </a>
  );
}
