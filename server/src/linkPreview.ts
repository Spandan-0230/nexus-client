import dns from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import net from "node:net";

export interface LinkPreviewResult {
  url: string;
  domain: string;
  title: string;
  description?: string;
  image?: string;
  siteName?: string;
}

export interface LinkPreviewImageResult {
  buffer: Buffer;
  contentType: string;
}

export interface PinnedTarget {
  url: URL;
  hostname: string;
  pinnedAddress: string;
  pinnedFamily: 4 | 6;
}

export class LinkPreviewError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LinkPreviewError";
  }
}

export const MAX_HOPS = 3;
export const MAX_BODY_BYTES = 512 * 1024;
export const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
const TIMEOUT_MS = 4000;
const IMAGE_TIMEOUT_MS = 8000;

const ALLOWED_IMAGE_TYPES = new Set([
  "image/jpeg",
  "image/jpg",
  "image/png",
  "image/webp",
  "image/gif",
  "image/avif",
  "image/bmp",
  "image/x-icon",
  "image/vnd.microsoft.icon",
]);

export function isPrivateIpv4(ip: string): boolean {
  const parts = ip.split(".").map((p) => Number(p));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a === 169 && b === 254) return true; // link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 192 && b === 0) return true;
  if (a === 192 && b === 88 && parts[2] === 99) return true; // deprecated 6to4 relay
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 198 && b === 51 && parts[2] === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && parts[2] === 113) return true; // TEST-NET-3
  if (a >= 224) return true; // multicast / reserved
  return false;
}

function parseIpv6Hextets(ip: string): number[] | null {
  const zoneStripped = ip.split("%")[0].toLowerCase();
  const halves = zoneStripped.split("::");
  if (halves.length > 2) return null;

  const parseSide = (side: string): number[] | null => {
    if (!side) return [];
    const tokens = side.split(":");
    const out: number[] = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const tok = tokens[i];
      if (!tok) return null;
      if (tok.includes(".")) {
        if (i !== tokens.length - 1 || !net.isIPv4(tok)) return null;
        const octets = tok.split(".").map((n) => Number(n));
        out.push((octets[0] << 8) | octets[1]);
        out.push((octets[2] << 8) | octets[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(tok)) return null;
        out.push(parseInt(tok, 16));
      }
    }
    return out;
  };

  const left = parseSide(halves[0]);
  if (!left) return null;
  if (halves.length === 1) {
    return left.length === 8 ? left : null;
  }
  const right = parseSide(halves[1]);
  if (!right) return null;
  const missing = 8 - left.length - right.length;
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function hextetsToIpv4(hi: number, lo: number): string {
  return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
}

export function isPrivateIpv6(ip: string): boolean {
  const h = parseIpv6Hextets(ip);
  if (!h) return true;
  const [h0, h1, h2, h3, h4, h5, h6, h7] = h;

  // ::/96 (unspecified ::, loopback ::1, deprecated IPv4-compatible IPv6)
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0) {
    return true;
  }
  // ::ffff:0:0/96 (IPv4-mapped IPv6)
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0xffff) {
    return isPrivateIpv4(hextetsToIpv4(h6, h7));
  }
  // ::ffff:0:0:0/96 (IPv4-translated IPv6)
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0xffff && h5 === 0) {
    return true;
  }
  // 64:ff9b::/96 (NAT64 well-known prefix)
  if (h0 === 0x0064 && h1 === 0xff9b && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0) {
    return true;
  }
  // 64:ff9b:1::/48 (NAT64 local-use prefix)
  if (h0 === 0x0064 && h1 === 0xff9b && h2 === 0x0001) {
    return true;
  }
  // 0100::/64 (discard-only)
  if (h0 === 0x0100 && h1 === 0 && h2 === 0 && h3 === 0) {
    return true;
  }
  // 2001::/32 (Teredo tunneling)
  if (h0 === 0x2001 && h1 === 0x0000) {
    return true;
  }
  // 2001:10::/28 (ORCHID) and 2001:20::/28 (ORCHIDv2)
  if (h0 === 0x2001 && ((h1 & 0xfff0) === 0x0010 || (h1 & 0xfff0) === 0x0020)) {
    return true;
  }
  // 2001:db8::/32 (documentation)
  if (h0 === 0x2001 && h1 === 0x0db8) {
    return true;
  }
  // 2002::/16 (6to4)
  if (h0 === 0x2002) {
    return true;
  }
  // fc00::/7 (unique local)
  if ((h0 & 0xfe00) === 0xfc00) {
    return true;
  }
  // fe80::/10 (link-local)
  if ((h0 & 0xffc0) === 0xfe80) {
    return true;
  }
  // fec0::/10 (deprecated site-local)
  if ((h0 & 0xffc0) === 0xfec0) {
    return true;
  }
  // ff00::/8 (multicast)
  if ((h0 & 0xff00) === 0xff00) {
    return true;
  }
  return false;
}

export function isDisallowedIp(addr: string): boolean {
  const kind = net.isIP(addr);
  if (kind === 4) return isPrivateIpv4(addr);
  if (kind === 6) return isPrivateIpv6(addr);
  return true;
}

function lookupWithTimeout(
  host: string,
  options: { all: true; verbatim: true; family?: number },
  timeoutMs: number
): Promise<Array<{ address: string; family: number }>> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    dns.lookup(host, options),
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new LinkPreviewError("Host lookup timed out."));
      }, Math.max(100, timeoutMs));
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

export async function resolveSafeUrl(raw: string, timeoutMs: number = TIMEOUT_MS): Promise<PinnedTarget> {
  if (!raw || raw.length > 2048) {
    throw new LinkPreviewError("Invalid URL.");
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new LinkPreviewError("Invalid URL.");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new LinkPreviewError("Only http and https URLs are supported.");
  }
  if (
    (url.protocol === "http:" && url.port !== "" && url.port !== "80") ||
    (url.protocol === "https:" && url.port !== "" && url.port !== "443")
  ) {
    throw new LinkPreviewError("Only standard HTTP and HTTPS ports are allowed.");
  }
  if (url.username || url.password) {
    throw new LinkPreviewError("Authenticated URLs are not allowed.");
  }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (
    !host ||
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal")
  ) {
    throw new LinkPreviewError("Private hosts are blocked.");
  }
  const literalKind = net.isIP(host);
  if (literalKind === 4 || literalKind === 6) {
    if (isDisallowedIp(host)) {
      throw new LinkPreviewError("Private IP addresses are blocked.");
    }
    return {
      url,
      hostname: host,
      pinnedAddress: host,
      pinnedFamily: literalKind,
    };
  }
  const deadline = Date.now() + Math.max(100, timeoutMs);
  let records: Array<{ address: string; family: number }> = [];
  try {
    records = await lookupWithTimeout(host, { all: true, verbatim: true }, deadline - Date.now());
  } catch (err) {
    if (err instanceof LinkPreviewError) throw err;
    records = [];
  }
  if (!records || records.length === 0) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw new LinkPreviewError("Host lookup timed out.");
    }
    try {
      records = await lookupWithTimeout(
        host,
        { all: true, verbatim: true, family: 4 },
        remaining
      );
    } catch (err) {
      if (err instanceof LinkPreviewError) throw err;
      throw new LinkPreviewError("Host could not be resolved.");
    }
  }
  if (!records || records.length === 0) {
    throw new LinkPreviewError("Host could not be resolved.");
  }
  for (const r of records) {
    if (isDisallowedIp(r.address)) {
      throw new LinkPreviewError("Private IP addresses are blocked.");
    }
  }
  const first = records[0];
  const pinnedFamily: 4 | 6 = first.family === 6 ? 6 : 4;
  return {
    url,
    hostname: host,
    pinnedAddress: first.address,
    pinnedFamily,
  };
}

export async function validatePublicHttpUrl(raw: string): Promise<URL> {
  const target = await resolveSafeUrl(raw);
  return target.url;
}

export function decodeHtmlEntities(raw: string): string {
  const decodeCodePoint = (code: number): string => {
    if (!Number.isInteger(code) || code < 0x20 || code > 0x10ffff) return " ";
    if (code >= 0x7f && code <= 0x9f) return " "; // DEL + C1 controls
    if (code >= 0xd800 && code <= 0xdfff) return " "; // UTF-16 surrogates
    try {
      return String.fromCodePoint(code);
    } catch {
      return " ";
    }
  };
  return raw
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#x([0-9a-f]{1,6});/gi, (_, hex) => decodeCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d{1,7});/g, (_, n) => decodeCodePoint(Number(n)))
    .replace(/\s+/g, " ")
    .trim();
}

function decodeEntities(raw: string): string {
  return decodeHtmlEntities(raw);
}

function extractMeta(html: string, keys: string[], maxLen = 240): string | undefined {
  const tags = html.match(/<meta\s+[^>]{1,2400}>/gi) || [];
  for (const tag of tags) {
    const keyMatch = tag.match(/(?:property|name)\s*=\s*(["'])([^"']+)\1/i);
    if (!keyMatch) continue;
    if (!keys.includes(keyMatch[2].toLowerCase())) continue;
    const valMatch = tag.match(/content\s*=\s*(["'])([\s\S]{1,2000}?)\1/i);
    if (valMatch && valMatch[2].trim()) {
      return decodeEntities(valMatch[2]).slice(0, maxLen);
    }
  }
  return undefined;
}

function getCanonicalYoutubeWatchUrl(rawUrl: string): string | null {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== "https:" && u.protocol !== "http:") return null;
    const host = u.hostname.toLowerCase().replace(/^www\./, "");
    let videoId: string | null = null;
    if (host === "youtu.be") {
      videoId = u.pathname.split("/").filter(Boolean)[0] ?? null;
    } else if (host === "youtube.com" || host === "m.youtube.com") {
      if (u.pathname === "/watch") {
        videoId = u.searchParams.get("v");
      } else if (u.pathname.startsWith("/shorts/") || u.pathname.startsWith("/embed/")) {
        videoId = u.pathname.split("/").filter(Boolean)[1] ?? null;
      }
    }
    if (!videoId || !/^[A-Za-z0-9_-]{11}$/.test(videoId)) return null;
    return `https://www.youtube.com/watch?v=${videoId}`;
  } catch {
    return null;
  }
}

async function tryFetchYoutubeOembed(
  rawUrl: string,
  timeoutMs: number
): Promise<LinkPreviewResult | null> {
  const watchUrl = getCanonicalYoutubeWatchUrl(rawUrl);
  if (!watchUrl) return null;
  try {
    const oembedUrl = `https://www.youtube.com/oembed?url=${encodeURIComponent(watchUrl)}&format=json`;
    const res = await fetchPinnedUrl(oembedUrl, {
      headers: {
        "User-Agent": "NexusPreviewBot/1.0 (+https://nexus-client-eta.vercel.app)",
        Accept: "application/json",
        "Accept-Encoding": "identity",
      },
      timeoutMs: Math.max(250, timeoutMs),
      maxBytes: 32 * 1024,
      maxHops: 2,
      truncateOnLimit: false,
      httpsOnly: true,
    });
    if (res.statusCode < 200 || res.statusCode >= 300) return null;
    const parsed = JSON.parse(res.body.toString("utf8")) as {
      title?: unknown;
      author_name?: unknown;
      thumbnail_url?: unknown;
    };
    const title = typeof parsed.title === "string" ? parsed.title.trim() : "";
    if (!title) return null;
    const author = typeof parsed.author_name === "string" ? parsed.author_name.trim() : "";
    let thumb: string | undefined;
    if (typeof parsed.thumbnail_url === "string") {
      try {
        const u = new URL(parsed.thumbnail_url);
        const host = u.hostname.toLowerCase();
        if (
          u.protocol === "https:" &&
          !u.username &&
          !u.password &&
          (host === "i.ytimg.com" || host === "img.youtube.com")
        ) {
          thumb = u.toString().slice(0, 1024);
        }
      } catch {
        thumb = undefined;
      }
    }
    return {
      url: watchUrl,
      domain: "youtube.com",
      title: title.slice(0, 140),
      ...(author ? { description: author.slice(0, 220) } : {}),
      ...(thumb ? { image: thumb } : {}),
      siteName: "YouTube",
    };
  } catch {
    return null;
  }
}

interface RawPinnedResponse {
  finalUrl: URL;
  statusCode: number;
  contentType: string;
  body: Buffer;
}

function performPinnedGet(
  target: PinnedTarget,
  headers: Record<string, string>,
  timeoutMs: number,
  maxBytes: number,
  truncateOnLimit: boolean
): Promise<
  | { kind: "redirect"; location: string }
  | { kind: "response"; statusCode: number; contentType: string; body: Buffer }
> {
  return new Promise((resolve, reject) => {
    const isHttps = target.url.protocol === "https:";
    const defaultPort = isHttps ? 443 : 80;
    const port = target.url.port ? Number(target.url.port) : defaultPort;
    const reqPath = `${target.url.pathname || "/"}${target.url.search || ""}`;
    let settled = false;
    let req: http.ClientRequest | null = null;

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      req?.destroy();
      reject(err);
    };

    const done = (
      val:
        | { kind: "redirect"; location: string }
        | { kind: "response"; statusCode: number; contentType: string; body: Buffer }
    ) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(val);
    };

    const timer = setTimeout(() => {
      fail(new LinkPreviewError("Preview request timed out."));
    }, Math.max(100, timeoutMs));

    const pinnedLookup: http.RequestOptions["lookup"] = (
      _host,
      options,
      callback
    ) => {
      if (typeof options === "object" && options?.all) {
        (callback as unknown as (
          err: NodeJS.ErrnoException | null,
          addresses: Array<{ address: string; family: number }>
        ) => void)(null, [{ address: target.pinnedAddress, family: target.pinnedFamily }]);
        return;
      }
      callback(null, target.pinnedAddress, target.pinnedFamily);
    };

    const baseOpts: http.RequestOptions & https.RequestOptions = {
      protocol: target.url.protocol,
      hostname: target.hostname,
      port,
      path: reqPath,
      method: "GET",
      agent: false,
      headers: {
        ...headers,
        Host: target.url.host,
      },
      lookup: pinnedLookup,
      ...(isHttps && !net.isIP(target.hostname) ? { servername: target.hostname } : {}),
    };

    const requester = isHttps ? https.request : http.request;
    req = requester(baseOpts, (res) => {
      const statusCode = res.statusCode ?? 0;
      if (statusCode >= 300 && statusCode < 400) {
        const locHeader = res.headers.location;
        const location = Array.isArray(locHeader) ? locHeader[0] : locHeader;
        res.destroy();
        req?.destroy();
        if (!location) {
          fail(new LinkPreviewError("Redirect missing location."));
          return;
        }
        done({ kind: "redirect", location });
        return;
      }

      const contentTypeHeader = res.headers["content-type"];
      const contentType = String(Array.isArray(contentTypeHeader) ? contentTypeHeader[0] : contentTypeHeader || "").toLowerCase();

      if (!truncateOnLimit) {
        const contentLenHeader = res.headers["content-length"];
        const declaredLen = Number(Array.isArray(contentLenHeader) ? contentLenHeader[0] : contentLenHeader);
        if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
          res.destroy();
          req?.destroy();
          fail(new LinkPreviewError("Image exceeds maximum allowed size."));
          return;
        }
      }

      const chunks: Buffer[] = [];
      let total = 0;

      res.on("data", (chunk: Buffer | string) => {
        if (settled) return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        if (truncateOnLimit) {
          const take = Math.min(buf.length, maxBytes - total);
          if (take > 0) {
            chunks.push(take === buf.length ? buf : buf.subarray(0, take));
            total += take;
          }
          if (total >= maxBytes) {
            res.destroy();
            req?.destroy();
            done({ kind: "response", statusCode, contentType, body: Buffer.concat(chunks) });
          }
          return;
        }
        total += buf.length;
        if (total > maxBytes) {
          res.destroy();
          req?.destroy();
          fail(new LinkPreviewError("Image exceeds maximum allowed size."));
          return;
        }
        chunks.push(buf);
      });

      res.on("end", () => {
        done({ kind: "response", statusCode, contentType, body: Buffer.concat(chunks) });
      });

      res.on("error", () => {
        if (truncateOnLimit && total >= maxBytes) {
          done({ kind: "response", statusCode, contentType, body: Buffer.concat(chunks) });
          return;
        }
        fail(new LinkPreviewError("Could not load preview."));
      });
    });

    req.on("error", () => {
      fail(new LinkPreviewError("Could not load preview."));
    });
    req.end();
  });
}

export async function fetchPinnedUrl(
  rawUrl: string,
  opts: {
    headers: Record<string, string>;
    timeoutMs: number;
    maxBytes: number;
    maxHops?: number;
    truncateOnLimit?: boolean;
    httpsOnly?: boolean;
  }
): Promise<RawPinnedResponse> {
  const maxHops = opts.maxHops ?? MAX_HOPS;
  const truncateOnLimit = opts.truncateOnLimit ?? false;
  const httpsOnly = opts.httpsOnly === true;
  const deadline = Date.now() + opts.timeoutMs;
  let target = await resolveSafeUrl(rawUrl, deadline - Date.now());
  if (httpsOnly && target.url.protocol !== "https:") {
    throw new LinkPreviewError("Only HTTPS URLs are allowed.");
  }

  for (let hop = 0; hop <= maxHops; hop += 1) {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      throw new LinkPreviewError("Preview request timed out.");
    }
    const step = await performPinnedGet(
      target,
      opts.headers,
      remainingMs,
      opts.maxBytes,
      truncateOnLimit
    );
    if (step.kind === "redirect") {
      if (hop >= maxHops) {
        throw new LinkPreviewError("Too many redirects.");
      }
      let nextUrl: string;
      try {
        nextUrl = new URL(step.location, target.url).toString();
      } catch {
        throw new LinkPreviewError("Invalid redirect URL.");
      }
      target = await resolveSafeUrl(nextUrl, deadline - Date.now());
      if (httpsOnly && target.url.protocol !== "https:") {
        throw new LinkPreviewError("HTTPS redirect downgrade blocked.");
      }
      continue;
    }
    return {
      finalUrl: target.url,
      statusCode: step.statusCode,
      contentType: step.contentType,
      body: step.body,
    };
  }
  throw new LinkPreviewError("Too many redirects.");
}

export async function fetchSafeLinkPreview(rawUrl: string): Promise<LinkPreviewResult> {
  const deadline = Date.now() + TIMEOUT_MS;
  const yt = await tryFetchYoutubeOembed(rawUrl, Math.min(2500, TIMEOUT_MS));
  if (yt) return yt;
  const remainingMs = deadline - Date.now();
  if (remainingMs <= 100) {
    throw new LinkPreviewError("Preview request timed out.");
  }

  const response = await fetchPinnedUrl(rawUrl, {
    headers: {
      "User-Agent": "NexusPreviewBot/1.0 (+https://nexus-client-eta.vercel.app)",
      Accept: "text/html,application/xhtml+xml;q=0.9",
      "Accept-Encoding": "identity",
    },
    timeoutMs: remainingMs,
    maxBytes: MAX_BODY_BYTES,
    maxHops: MAX_HOPS,
    truncateOnLimit: true,
  });

  if (response.statusCode < 200 || response.statusCode >= 300) {
    throw new LinkPreviewError("Could not load preview.");
  }
  const pageBaseMime = response.contentType.split(";")[0].trim().toLowerCase();
  if (pageBaseMime !== "text/html" && pageBaseMime !== "application/xhtml+xml") {
    throw new LinkPreviewError("URL is not an HTML page.");
  }

  const html = response.body.toString("utf8");
  const current = response.finalUrl;
  let rawTitle = "";
  const titleOpenMatch = /<title(?:\s[^>]{0,200})?>/i.exec(html);
  if (titleOpenMatch) {
    const contentStart = titleOpenMatch.index + titleOpenMatch[0].length;
    const windowSlice = html.slice(contentStart, contentStart + 320);
    const titleCloseMatch = /<\/title\s*>/i.exec(windowSlice);
    if (titleCloseMatch && titleCloseMatch.index <= 300) {
      rawTitle = windowSlice.slice(0, titleCloseMatch.index);
    }
  }
  const title =
    extractMeta(html, ["og:title", "twitter:title"]) ||
    (rawTitle ? decodeEntities(rawTitle).slice(0, 140) : "") ||
    current.hostname;

  const description = extractMeta(html, [
    "og:description",
    "twitter:description",
    "description",
  ]);
  const siteName = extractMeta(html, ["og:site_name"]);

  let image: string | undefined;
  const rawImg = extractMeta(html, ["og:image", "twitter:image"], 1024);
  if (rawImg) {
    try {
      const imgUrl = new URL(rawImg, current);
      if (imgUrl.protocol === "https:" && !imgUrl.username && !imgUrl.password) {
        image = imgUrl.toString().slice(0, 1024);
      }
    } catch {
      image = undefined;
    }
  }

  return {
    url: current.toString(),
    domain: current.hostname.replace(/^www\./i, ""),
    title: title.slice(0, 140),
    ...(description ? { description: description.slice(0, 220) } : {}),
    ...(image ? { image } : {}),
    ...(siteName ? { siteName: siteName.slice(0, 60) } : {}),
  };
}

export function hasValidRasterImageMagic(buf: Buffer, contentType: string): boolean {
  const mime = contentType.split(";")[0].trim().toLowerCase();
  if (mime === "image/png") {
    return (
      buf.length >= 8 &&
      buf[0] === 0x89 &&
      buf[1] === 0x50 &&
      buf[2] === 0x4e &&
      buf[3] === 0x47 &&
      buf[4] === 0x0d &&
      buf[5] === 0x0a &&
      buf[6] === 0x1a &&
      buf[7] === 0x0a
    );
  }
  if (mime === "image/jpeg" || mime === "image/jpg") {
    return buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  }
  if (mime === "image/gif") {
    if (buf.length < 6) return false;
    const hdr = buf.subarray(0, 6).toString("ascii");
    return hdr === "GIF87a" || hdr === "GIF89a";
  }
  if (mime === "image/webp") {
    return (
      buf.length >= 12 &&
      buf.subarray(0, 4).toString("ascii") === "RIFF" &&
      buf.subarray(8, 12).toString("ascii") === "WEBP"
    );
  }
  if (mime === "image/bmp") {
    return buf.length >= 2 && buf[0] === 0x42 && buf[1] === 0x4d;
  }
  if (mime === "image/x-icon" || mime === "image/vnd.microsoft.icon") {
    return (
      buf.length >= 4 &&
      buf[0] === 0x00 &&
      buf[1] === 0x00 &&
      (buf[2] === 0x01 || buf[2] === 0x02) &&
      buf[3] === 0x00
    );
  }
  if (mime === "image/avif") {
    if (buf.length < 16) return false;
    const boxSize = buf.readUInt32BE(0);
    if (buf.subarray(4, 8).toString("ascii") !== "ftyp") return false;
    const boxEnd = boxSize === 0 ? buf.length : Math.min(buf.length, boxSize);
    if (boxEnd < 16) return false;
    const major = buf.subarray(8, 12).toString("ascii");
    if (major === "avif" || major === "avis") return true;
    if (major === "mif1" || major === "msf1") {
      for (let off = 16; off + 4 <= boxEnd; off += 4) {
        const compat = buf.subarray(off, off + 4).toString("ascii");
        if (compat === "avif" || compat === "avis") return true;
      }
    }
    return false;
  }
  return false;
}

function readBmffBoxDimensions(
  buf: Buffer,
  start: number,
  end: number,
  depth: number,
  out: Array<{ w: number; h: number }>
): void {
  if (depth > 6 || out.length >= 16) return;
  let off = start;
  let boxes = 0;
  while (off + 8 <= end && boxes < 128 && out.length < 16) {
    boxes += 1;
    let size = buf.readUInt32BE(off);
    const type = buf.subarray(off + 4, off + 8).toString("ascii");
    let hdrSize = 8;
    if (size === 1) {
      if (off + 16 > end) return;
      const hi = buf.readUInt32BE(off + 8);
      const lo = buf.readUInt32BE(off + 12);
      if (hi !== 0) return;
      size = lo;
      hdrSize = 16;
    } else if (size === 0) {
      size = end - off;
    }
    if (size < hdrSize || off + size > end) return;
    const payloadStart = off + hdrSize;
    const boxEnd = off + size;
    if (type === "ispe") {
      if (boxEnd - payloadStart >= 12) {
        const w = buf.readUInt32BE(payloadStart + 4);
        const h = buf.readUInt32BE(payloadStart + 8);
        out.push({ w, h });
      }
    } else if (type === "meta") {
      // meta is a FullBox (4-byte version/flags header)
      if (payloadStart + 4 <= boxEnd) {
        readBmffBoxDimensions(buf, payloadStart + 4, boxEnd, depth + 1, out);
      }
    } else if (type === "iprp" || type === "ipco") {
      readBmffBoxDimensions(buf, payloadStart, boxEnd, depth + 1, out);
    }
    off = boxEnd;
  }
}

const MAX_PREVIEW_IMAGE_DIM = 8192;
const MAX_PREVIEW_IMAGE_PIXELS = 36_000_000;

export function hasSafeRasterImageDimensions(buf: Buffer, contentType: string): boolean {
  const mime = contentType.split(";")[0].trim().toLowerCase();
  const check = (w: number, h: number) =>
    w > 0 && h > 0 && w <= MAX_PREVIEW_IMAGE_DIM && h <= MAX_PREVIEW_IMAGE_DIM && w * h <= MAX_PREVIEW_IMAGE_PIXELS;

  if (mime === "image/png") {
    if (buf.length < 24 || buf.subarray(12, 16).toString("ascii") !== "IHDR") return false;
    return check(buf.readUInt32BE(16), buf.readUInt32BE(20));
  }
  if (mime === "image/gif") {
    if (buf.length < 10) return false;
    return check(buf.readUInt16LE(6), buf.readUInt16LE(8));
  }
  if (mime === "image/bmp") {
    if (buf.length < 22) return false;
    const dibSize = buf.readUInt32LE(14);
    if (dibSize === 12) {
      return check(buf.readUInt16LE(18), buf.readUInt16LE(20));
    }
    if (dibSize >= 40 && buf.length >= 26) {
      return check(Math.abs(buf.readInt32LE(18)), Math.abs(buf.readInt32LE(22)));
    }
    return false;
  }
  if (mime === "image/webp") {
    if (buf.length < 21) return false;
    const chunk = buf.subarray(12, 16).toString("ascii");
    if (chunk === "VP8X" && buf.length >= 30) {
      return check(1 + buf.readUIntLE(24, 3), 1 + buf.readUIntLE(27, 3));
    }
    if (chunk === "VP8L" && buf.length >= 25) {
      const bits = buf.readUInt32LE(21);
      return check(1 + (bits & 0x3fff), 1 + ((bits >>> 14) & 0x3fff));
    }
    if (chunk === "VP8 " && buf.length >= 30) {
      return check(buf.readUInt16LE(26) & 0x3fff, buf.readUInt16LE(28) & 0x3fff);
    }
    return false;
  }
  if (mime === "image/jpeg" || mime === "image/jpg") {
    let offset = 2;
    while (offset + 4 <= buf.length) {
      if (buf[offset] !== 0xff) {
        offset += 1;
        continue;
      }
      while (offset < buf.length && buf[offset] === 0xff) offset += 1;
      if (offset >= buf.length) return false;
      const marker = buf[offset++];
      if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
        continue;
      }
      if (offset + 2 > buf.length) return false;
      const segLen = buf.readUInt16BE(offset);
      if (segLen < 2 || offset + segLen > buf.length) return false;
      if (
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf)
      ) {
        if (segLen < 7) return false;
        const h = buf.readUInt16BE(offset + 3);
        const w = buf.readUInt16BE(offset + 5);
        return check(w, h);
      }
      offset += segLen;
    }
    return false;
  }
  if (mime === "image/x-icon" || mime === "image/vnd.microsoft.icon") {
    if (buf.length < 6) return false;
    const count = Math.min(buf.readUInt16LE(4), 32);
    if (count === 0 || buf.length < 6 + count * 16) return false;
    for (let i = 0; i < count; i += 1) {
      const entryOff = 6 + i * 16;
      const w = buf[entryOff] || 256;
      const h = buf[entryOff + 1] || 256;
      if (!check(w, h)) return false;
      const imgSize = buf.readUInt32LE(entryOff + 8);
      const imgOff = buf.readUInt32LE(entryOff + 12);
      if (imgOff + 24 <= buf.length && imgSize >= 24 && imgOff + imgSize <= buf.length) {
        if (
          buf[imgOff] === 0x89 &&
          buf[imgOff + 1] === 0x50 &&
          buf[imgOff + 2] === 0x4e &&
          buf[imgOff + 3] === 0x47 &&
          buf[imgOff + 4] === 0x0d &&
          buf[imgOff + 5] === 0x0a &&
          buf[imgOff + 6] === 0x1a &&
          buf[imgOff + 7] === 0x0a
        ) {
          if (buf.subarray(imgOff + 12, imgOff + 16).toString("ascii") !== "IHDR") return false;
          if (!check(buf.readUInt32BE(imgOff + 16), buf.readUInt32BE(imgOff + 20))) return false;
        }
      }
    }
    return true;
  }
  if (mime === "image/avif") {
    const dims: Array<{ w: number; h: number }> = [];
    readBmffBoxDimensions(buf, 0, buf.length, 0, dims);
    if (dims.length === 0) return false;
    return dims.every((d) => check(d.w, d.h));
  }
  return false;
}

export async function fetchSafeLinkPreviewImage(rawUrl: string): Promise<LinkPreviewImageResult> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new LinkPreviewError("Invalid URL.");
  }
  if (parsed.protocol !== "https:") {
    throw new LinkPreviewError("Only HTTPS preview images are allowed.");
  }
  const response = await fetchPinnedUrl(rawUrl, {
    headers: {
      "User-Agent": "NexusPreviewBot/1.0 (+https://nexus-client-eta.vercel.app)",
      Accept: "image/avif,image/webp,image/png,image/jpeg,image/gif;q=0.9,*/*;q=0.1",
      "Accept-Encoding": "identity",
    },
    timeoutMs: IMAGE_TIMEOUT_MS,
    maxBytes: MAX_IMAGE_BYTES,
    maxHops: MAX_HOPS,
    truncateOnLimit: false,
    httpsOnly: true,
  });

  if (response.statusCode < 200 || response.statusCode >= 300) {
    throw new LinkPreviewError("Could not load preview image.");
  }

  const baseMime = response.contentType.split(";")[0].trim().toLowerCase();
  if (!ALLOWED_IMAGE_TYPES.has(baseMime)) {
    throw new LinkPreviewError("URL is not a supported image.");
  }
  if (response.body.length === 0) {
    throw new LinkPreviewError("Preview image is empty.");
  }
  if (!hasValidRasterImageMagic(response.body, baseMime)) {
    throw new LinkPreviewError("URL is not a valid raster image.");
  }
  if (!hasSafeRasterImageDimensions(response.body, baseMime)) {
    throw new LinkPreviewError("Preview image dimensions exceed safe limits.");
  }

  return {
    buffer: response.body,
    contentType: baseMime === "image/jpg" ? "image/jpeg" : baseMime,
  };
}
