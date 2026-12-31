import { lookup } from "node:dns";
import { BlockList, isIP, type LookupFunction } from "node:net";
import { Agent } from "undici";
import configTemplate from "@/config/main.template.json";
import { proxyManager } from "@/main/modules/proxyManager";

const MAX_HTML_BYTES = 2 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const REDIRECT_CODES = new Set([301, 302, 303, 307, 308]);

const defaultUserAgent = configTemplate.message.openGraphScraper.userAgent;

export function resolveUserAgent(value: string) {
  const ua = typeof value === "string" ? value.trim() : "";
  // 仅使用可打印的 ASCII 字符，避免无效请求头导致所有链接抓取失败。
  return /^[\x20-\x7e]+$/.test(ua) ? ua : defaultUserAgent;
}

// https://docs.fxembed.com/guide/getting-started/ 只转换支持的页面，不转发分享参数。
const twitterPost = /^\/(?:(?:\w+|i\/web)\/)?(?:status(?:es)?|article)\/\d+(?:\/(?:photos?|videos?)\/[1-9]\d*)?\/?$/;
const twitterProfile = /^\/\w{1,15}\/?$/;
const twitterPages = new Set([
  "home", "explore", "search", "notifications", "messages", "chat", "login", "logout", "signup", "settings",
  "compose", "intent", "share", "hashtag", "i", "tos", "privacy", "about", "help", "jobs", "download", "premium",
]);
const blueskyPost = /^\/profile\/[\w.:%-]+\/post\/[\w.-]+(?:\/photo\/[1-9]\d*)?\/?$/;

export function getFxEmbedUrl(url: URL): URL | undefined {
  if (url.port) return;
  const host = url.hostname.replace(/\.$/, "").replace(/^(?:www|mobile|m)\./, "");
  const path = url.pathname;
  if (host === "bsky.app" && blueskyPost.test(path)) return new URL(path, "https://fxbsky.app");
  if (host !== "x.com" && host !== "twitter.com") return;
  const isProfile = twitterProfile.test(path) && !twitterPages.has(path.split("/")[1].toLowerCase());
  if (isProfile || twitterPost.test(path)) {
    return new URL(path, host === "x.com" ? "https://fixupx.com" : "https://fxtwitter.com");
  }
}

// 仅允许公网地址。直连时在建立连接的 lookup 中检查实际使用的地址，避免二次解析。
const reserved = new BlockList();
for (const range of [
  "0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16", "172.16.0.0/12",
  "192.0.0.0/24", "192.0.2.0/24", "192.88.99.0/24", "192.168.0.0/16", "198.18.0.0/15",
  "198.51.100.0/24", "203.0.113.0/24", "224.0.0.0/3",
]) {
  const [address, prefix] = range.split("/");
  reserved.addSubnet(address, Number(prefix));
}
const globalIPv6 = new BlockList();
globalIPv6.addSubnet("2000::", 3, "ipv6");
reserved.addSubnet("2001::", 23, "ipv6");
reserved.addSubnet("2001:db8::", 32, "ipv6");
reserved.addSubnet("2002::", 16, "ipv6");
reserved.addSubnet("3fff::", 20, "ipv6");

const lookupPublic: LookupFunction = (hostname, options, callback) => {
  lookup(hostname, { ...options, all: true }, (error, addresses) => {
    if (error) return callback(error, "");
    const allowed = addresses.every(({ address, family }) =>
      family === 4 ? !reserved.check(address) : globalIPv6.check(address, "ipv6") && !reserved.check(address, "ipv6"),
    );
    if (!allowed || !addresses.length) return callback(new Error("域名未解析到公网地址"), "");
    if (options.all) callback(null, addresses);
    else callback(null, addresses[0].address, addresses[0].family);
  });
};
const directAgent = new Agent({ connect: { lookup: lookupPublic } });

// 聊天链接、重定向和相对图片地址均限定为 HTTP(S) 域名，拒绝凭据和 IP 字面量。
export function parsePageUrl(input: string, base?: URL): URL | undefined {
  if (!input || input.length > 4096) return;
  try {
    const url = new URL(input, base);
    const host = url.hostname.replace(/\.$/, "");
    if (url.protocol !== "https:" && url.protocol !== "http:") return;
    if (url.username || url.password || !host.includes(".") || isIP(host) || host.length > 253) return;
    if (!host.split(".").every((part) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(part))) return;
    if (/(?:^|\.)(?:localhost|local|internal|lan|home|arpa|onion)$/.test(host)) return;
    url.hash = "";
    return url;
  } catch {
    return;
  }
}

async function readHtml(response: Response | Awaited<ReturnType<typeof proxyManager.fetch>>) {
  const type = response.headers.get("content-type") ?? "";
  if (!response.ok || !response.body) throw new Error("HTTP " + response.status);
  if (type && !/^(?:text\/html|application\/xhtml\+xml)(?:\s*;|$)/i.test(type)) throw new Error("非 HTML 响应");
  if (Number(response.headers.get("content-length")) > MAX_HTML_BYTES) throw new Error("页面过大");

  // 分块响应及解压后的内容也要限制大小。
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > MAX_HTML_BYTES) throw new Error("页面过大");
    chunks.push(chunk);
  }
  const bytes = Buffer.concat(chunks, size);
  const charset = /charset\s*=\s*["']?([\w-]+)/i;
  const encoding = type.match(charset)?.[1] ?? bytes.toString("latin1", 0, 1024).match(charset)?.[1];
  try {
    return new TextDecoder(encoding).decode(bytes);
  } catch {
    return bytes.toString("utf8");
  }
}

export async function fetchPage(url: URL, useProxy: boolean, signal: AbortSignal, userAgent = defaultUserAgent) {
  const options = {
    signal,
    redirect: "manual",
    headers: { Accept: "text/html,application/xhtml+xml", "User-Agent": userAgent },
  } as const;
  // Node 的 undici-types 与项目 undici 版本不同，fetch 只使用兼容的 dispatch 接口。
  const directOptions = { ...options, dispatcher: directAgent as unknown as RequestInit["dispatcher"] };
  const visited = new Set<string>();
  let current = parsePageUrl(url.href);
  if (!current) throw new Error("无效的页面地址");
  while (true) {
    signal.throwIfAborted();
    if (visited.has(current.href) || visited.size > MAX_REDIRECTS) throw new Error("重定向循环或次数超限");
    visited.add(current.href);
    // 代理负责解析和限制目标地址，不在本地解析代理请求的域名。
    const response = useProxy
      ? await proxyManager.fetch(current.href, { ...options, requireProxy: true })
      : await globalThis.fetch(current.href, directOptions);
    try {
      if (!REDIRECT_CODES.has(response.status)) return { html: await readHtml(response), url: current };
      const next = parsePageUrl(response.headers.get("location") ?? "", current);
      if (!next) throw new Error("无效的重定向地址");
      current = next;
    } finally {
      if (!response.bodyUsed) await response.body?.cancel();
    }
  }
}
