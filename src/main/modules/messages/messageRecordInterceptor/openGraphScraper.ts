import { webContents } from "electron";
import ogs from "open-graph-scraper";
import { configManager } from "@/main/modules/configManager";
import { createLogger } from "@/main/utils/createLogger";
import { fetchPage, getFxEmbedUrl, parsePageUrl, resolveUserAgent } from "./fetchPage";
import type { MessageProcessResult } from "./index";

export type OGData = Readonly<{
  title: string;
  description: string;
  image: string;
}>;

type CacheEntry = {
  data?: OGData;
  cachedAt: number;
  expiresAt: number;
  finalUrl?: string;
  failureReason?: string;
  useProxy: boolean;
};
type MessageFallbacks = { signature: string; byLink: Map<number, LinkInfo> };
type PendingMessage = MessageFallbacks & { waiting: Set<string>; windows: Map<number, Message> };
type Preview = OGData | "loading" | undefined;
const updateEvents = ["nodeIKernelMsgListener/onActiveMsgInfoUpdate", "nodeIKernelMsgListener/onMsgInfoListUpdate"];
const pendingMessages = new Map<string, PendingMessage>();
const log = createLogger("openGraphScraper");
const MAX_CACHE_SIZE = 500;
const MAX_CONCURRENT = 4;
const CACHE_TTL = 30 * 60_000;
const RETRY_DELAY = 30_000;
const urlCache = new Map<string, CacheEntry>();
const messageUrls = new Map<string, string>();
// QQ 预览只属于当前消息的对应文本元素，不参与 URL 缓存和重试判断。
const qqFallbacks = new Map<string, MessageFallbacks>();
const generatedPreviews = new WeakSet<LinkInfo>();
const queue = new Map<string, URL>();
const running = new Map<string, AbortController>();
let resetting = false;

// 省略协议时使用 HTTPS。避免把邮箱、其他协议或 URL 中间的一段当作域名。
const urlPattern =
  /(?<![\w.@:/-])(?:https?:\/\/[^\s<>"'，。！？；、【】（）]+|(?:[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?\.)+[a-z]{2,63}(?![\w.@-])(?::\d+)?(?:[/?#][^\s<>"'，。！？；、【】（）]*)?)/gi;

// 一个文本元素只有一个 linkInfo，选择其中第一个有效地址，不把 @ 昵称当作链接。
function findLinks(message: Message) {
  const links = new Map<number, URL | undefined>();
  for (const [index, element] of message.elements.entries()) {
    const text = element?.textElement;
    if (!text) continue;
    // 即使 QQ 已经填好了预览，也要在无有效地址时清空它。
    if (text.linkInfo) links.set(index, undefined);
    if (text.atType || typeof text.content !== "string") continue;
    for (const [match] of text.content.matchAll(urlPattern)) {
      let value = match.replace(/[.,!?;:\]}]+$/, "");
      if (value.endsWith(")") && !value.includes("(")) value = value.slice(0, -1);
      const url = parsePageUrl(/^https?:\/\//i.test(value) ? value : "https://" + value);
      links.set(index, url);
      if (url) break;
    }
  }
  return links;
}

function remember<T>(cache: Map<string, T>, key: string, value: T) {
  cache.delete(key);
  cache.set(key, value);
  if (cache.size > MAX_CACHE_SIZE) cache.delete(cache.keys().next().value!);
}

// cacheKey 始终使用规范化后的原始地址，重定向后的地址仅用于诊断。
function cacheLogFields(cacheKey: string, entry: CacheEntry) {
  return {
    cacheKey,
    finalUrl: entry.finalUrl,
    useProxy: entry.useProxy,
    cachedAt: entry.cachedAt,
    expiresAt: entry.expiresAt,
    remainingMs: Math.max(0, entry.expiresAt - Date.now()),
    failureReason: entry.failureReason,
  };
}

function readCache(key: string) {
  const entry = urlCache.get(key);
  if (!entry) return;
  if (entry.expiresAt <= Date.now()) {
    urlCache.delete(key);
    log("缓存过期", cacheLogFields(key, entry));
    return;
  }
  remember(urlCache, key, entry);
  return entry;
}

// 缓存只保存消息与 URL 的对应关系，多个消息共享一份预览和同一个过期时间。
export function getCachedOpenGraph(msgId: string): OGData | undefined {
  const key = messageUrls.get(msgId);
  return key ? readCache(key)?.data : undefined;
}

function isQQPreview(info: LinkInfo | null): info is LinkInfo {
  // 补发的 OG 结果也会经过拦截器，不能把它记录为 QQ 原生预览。
  return (
    info?.richStatus === 2 &&
    !generatedPreviews.has(info) &&
    [info.title, info.desc, info.icon].some((value) => typeof value === "string" && !!value.trim())
  );
}

function makeLinkInfo(preview: Preview, fallback?: LinkInfo): LinkInfo {
  if (!preview && fallback) return { ...fallback };
  const data = preview === "loading" ? undefined : preview;
  const info = {
    title: data?.title ?? "",
    icon: data?.image ?? "",
    desc: data?.description ?? "",
    richStatus: preview === "loading" ? 0 : 2,
    tencentDocType: null,
  };
  if (data) generatedPreviews.add(info);
  return info;
}

// 只复制需要修改的元素，保留 @、混合消息的其他标志及 Map、Uint8Array 等原始类型。
function withPreviews(
  message: Message,
  links: Map<number, URL | undefined>,
  resolve: (url: URL | undefined, index: number, linkIndex: number) => LinkInfo,
): Message {
  const elements = message.elements.slice();
  let subMsgType = message.subMsgType;
  // 同一消息在不同窗口可能多出 @ 等元素，按有效链接的出现顺序匹配，也能区分重复 URL。
  let linkIndex = 0;
  for (const [index, url] of links) {
    const element = elements[index];
    const text = element.textElement!;
    const linkInfo = resolve(url, index, url ? linkIndex++ : -1);
    const subElementType = url ? 1 : text.subElementType;
    if (url) subMsgType |= 129;
    elements[index] = { ...element, textElement: { ...text, subElementType, linkInfo } };
  }
  return { ...message, subMsgType, elements };
}

function sendPreview(webContentId: number, message: Message) {
  const target = webContents.fromId(webContentId);
  if (!target || target.isDestroyed()) {
    log("窗口已关闭，跳过补发", { webContentId, msgId: message.msgId });
    return;
  }
  for (const cmdName of updateEvents) {
    target.send(
      `RM_IPCFROM_MAIN${webContentId}`,
      { type: "request", eventName: "ntApi-emit", peerId: webContentId },
      { cmdName, cmdType: "emit", payload: { msgList: [message] } },
    );
    log("已补发预览", { webContentId, msgId: message.msgId, cmdName });
  }
}

// 补发也经过正常的消息处理链。先写缓存再发送，重入时直接取结果，不会触发第二轮抓取。
function finishPending(key?: string) {
  for (const [id, pending] of pendingMessages) {
    if (key && !pending.waiting.delete(key)) continue;
    if (!key) pending.waiting.clear();
    if (!pending.waiting.size) pendingMessages.delete(id);
    for (const [webContentId, message] of pending.windows) {
      try {
        if (message.lt_recall) continue;
        const links = findLinks(message);
        if (key && !Array.from(links.values()).some((url) => url?.href === key)) continue;
        const result = withPreviews(message, links, (url, _, linkIndex) => {
          if (!url) return makeLinkInfo(undefined);
          const preview = pending.waiting.has(url.href) ? "loading" : readCache(url.href)?.data;
          return makeLinkInfo(preview, pending.byLink.get(linkIndex));
        });
        sendPreview(webContentId, result);
      } catch (error) {
        log("更新链接预览失败", { webContentId, msgId: message.msgId }, error);
      }
    }
  }
}

async function parsePreview(page: Awaited<ReturnType<typeof fetchPage>>) {
  // 禁用普通标题、站点图标等回退，避免把没有 OG 信息的页面当作有效预览。
  const { result } = await ogs({ html: page.html, onlyGetOpenGraphInfo: true });
  if (!result.ogTitle && !result.ogDescription && !result.ogImage?.length) return;
  const title = (result.ogTitle || result.twitterTitle || "").trim().slice(0, 512);
  const description = (result.ogDescription || result.twitterDescription || "").trim().slice(0, 2048);
  const imageUrl = result.ogImage?.[0]?.url || result.twitterImage?.[0]?.url;
  const image = imageUrl ? (parsePageUrl(imageUrl, page.url)?.href ?? "") : "";
  if (title || description || image) return Object.freeze({ title, description, image });
}

async function requestPreview(url: URL, useProxy: boolean, signal: AbortSignal, userAgent: string) {
  let data: OGData | undefined;
  let finalUrl: string | undefined;
  let failureReason: string | undefined;
  let status = "抓取成功";
  try {
    const page = await fetchPage(url, useProxy, signal, userAgent);
    finalUrl = page.url.href;
    const hasContent = !!page.html.trim();
    if (hasContent) data = await parsePreview(page);
    signal.throwIfAborted();
    if (!data) {
      status = "未找到 OG 数据";
      failureReason = hasContent ? "页面没有可用的 OG 数据" : "页面内容为空";
    }
  } catch (error) {
    data = undefined;
    status = "抓取失败";
    const cause = error instanceof Error && error.cause instanceof Error ? error.cause : error;
    if (signal.aborted) failureReason = "请求超时";
    else if (finalUrl) failureReason = cause instanceof Error ? "OG 解析失败，" + cause.message : "OG 解析失败";
    else failureReason = cause instanceof Error ? cause.message : "页面请求失败";
  }
  return { data, finalUrl, failureReason, status };
}

async function loadPreview(url: URL, controller: AbortController) {
  const { useProxy, userAgent: configuredUA, useFxEmbed } = configManager.value.message.openGraphScraper;
  const userAgent = resolveUserAgent(configuredUA);
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]);
  const started = Date.now();
  const cacheKey = url.href;
  const source = { host: url.hostname, url: url.href, cacheKey, useProxy };
  // 只替换抓取目标。消息、缓存和等待队列始终使用原始 URL，重定向不再套用转换规则。
  const fxUrl = useFxEmbed ? getFxEmbedUrl(url) : undefined;
  log("开始抓取", { ...source, requestUrl: fxUrl?.href ?? cacheKey, userAgent, running: running.size, queued: queue.size });
  // 为原站回退预留时间，两个请求共用总超时和取消信号。
  const firstSignal = fxUrl ? AbortSignal.any([signal, AbortSignal.timeout(6_000)]) : signal;
  let result = await requestPreview(fxUrl ?? url, useProxy, firstSignal, userAgent);
  if (fxUrl && !result.data && !signal.aborted && result.finalUrl !== cacheKey) {
    log("FxEmbed 未获取到预览，尝试原站", { ...source, requestUrl: fxUrl.href, reason: result.failureReason });
    result = await requestPreview(url, useProxy, signal, userAgent);
  }
  if (controller.signal.aborted || running.get(cacheKey) !== controller) {
    log("抓取已取消", { ...source, elapsedMs: Date.now() - started });
    return;
  }
  const { data, finalUrl, failureReason, status } = result;
  const cachedAt = Date.now();
  const entry: CacheEntry = {
    data,
    finalUrl,
    failureReason,
    useProxy,
    cachedAt,
    expiresAt: cachedAt + (data ? CACHE_TTL : RETRY_DELAY),
  };
  remember(urlCache, cacheKey, entry);
  running.delete(cacheKey);
  log(status, {
    ...source,
    ...cacheLogFields(cacheKey, entry),
    reason: failureReason,
    elapsedMs: cachedAt - started,
    hasTitle: !!data?.title,
    hasDescription: !!data?.description,
    hasImage: !!data?.image,
  });
  finishPending(cacheKey);
}

function processQueue() {
  while (running.size < MAX_CONCURRENT && queue.size) {
    const url = queue.values().next().value!;
    queue.delete(url.href);
    const controller = new AbortController();
    running.set(url.href, controller);
    loadPreview(url, controller).finally(processQueue);
  }
}

// 修改抓取 UA、代理设置或功能开关后，不复用旧请求和旧缓存。
configManager.onConfigUpdate(() => {
  const changed = configManager.lastUpdatedConfigs;
  if (!changed.some((key) => key.startsWith("message.openGraphScraper.") || key === "global.httpProxy")) return;
  log("配置变更，取消抓取并清空缓存", { running: running.size, queued: queue.size, pending: pendingMessages.size });
  queue.clear();
  for (const controller of running.values()) controller.abort();
  running.clear();
  // 清除加载状态期间，补发经过同一条处理链，不能重新启动刚取消的请求。
  resetting = true;
  try {
    finishPending();
  } finally {
    resetting = false;
    urlCache.clear();
    messageUrls.clear();
    qqFallbacks.clear();
  }
});

function resolvePreview(url: URL | undefined, canWait: boolean): { status: string; preview?: Preview; cached?: CacheEntry } {
  if (!url) return { status: "无有效链接" };
  const key = url.href;
  const cached = readCache(key);
  if (cached) return { status: cached.data ? "命中缓存" : "命中失败缓存", preview: cached.data, cached };
  if (resetting) return { status: "请求已取消" };
  const shared = running.has(key) || queue.has(key);
  if (!shared) {
    if (queue.size >= MAX_CACHE_SIZE) return { status: "抓取队列已满" };
    queue.set(key, url);
  }
  if (!canWait) return { status: "无法补发，仅缓存结果" };
  return { status: shared ? "复用请求" : "进入抓取队列", preview: "loading" };
}

export function openGraphScraper(msgList: Message[], webContentId: number, args: any[]): MessageProcessResult {
  let updated: Message[] | undefined;
  const canSend = args[0] === `RM_IPCFROM_MAIN${webContentId}`;
  const cmdName = args[2]?.cmdName;
  log("处理消息", { webContentId, cmdName, count: msgList.length });
  for (const [index, message] of msgList.entries()) {
    // 不完整的消息记录无法判断链接是否被编辑，保留上一次收到的完整消息。
    if (!message || (!message.lt_recall && (!Array.isArray(message.elements) || !message.elements.length))) continue;
    const { msgId, peerUid, chatType } = message;
    const id = JSON.stringify([chatType, peerUid, msgId]);
    const links = message.lt_recall ? new Map<number, URL | undefined>() : findLinks(message);
    if (!links.size) {
      messageUrls.delete(msgId);
      qqFallbacks.delete(id);
      if (pendingMessages.delete(id)) {
        log("消息已撤回或移除链接，取消旧预览", { msgId, webContentId });
      }
      continue;
    }
    const keys = Array.from(links.values()).flatMap((url) => (url ? [url.href] : []));
    // getCachedOpenGraph 保持按消息查询第一个有效链接的行为。
    if (msgId && keys.length) remember(messageUrls, msgId, keys[0]);
    else messageUrls.delete(msgId);

    let pending = pendingMessages.get(id);
    const signature = JSON.stringify(keys);
    if (pending && pending.signature !== signature) {
      log("消息链接变更，取消旧预览", { msgId, webContentId });
      pendingMessages.delete(id);
      pending = undefined;
    }

    const saved = pending ?? qqFallbacks.get(id);
    const byLink = saved?.signature === signature ? saved.byLink : new Map<number, LinkInfo>();
    const canWait = !!msgId && canSend && (!!pending || pendingMessages.size < MAX_CACHE_SIZE);
    const waiting = new Set<string>();
    const hasAt = message.elements.some((element) => !!element?.textElement?.atType);
    updated ??= msgList.slice();
    updated[index] = withPreviews(message, links, (url, elementIndex, linkIndex) => {
      const { status, preview, cached } = resolvePreview(url, canWait);
      if (url && preview === "loading") waiting.add(url.href);
      const original = message.elements[elementIndex].textElement!.linkInfo;
      // 后续状态更新可能只带空占位，保留最近一次有效的原生预览。
      if (url && isQQPreview(original)) byLink.set(linkIndex, { ...original });
      const fallback = byLink.get(linkIndex);
      const linkInfo = makeLinkInfo(preview, fallback);
      log("处理链接", {
        msgId,
        webContentId,
        cmdName,
        elementIndex,
        hasAt,
        host: url?.hostname,
        url: url?.href,
        ...(url && cached ? cacheLogFields(url.href, cached) : { cacheKey: url?.href }),
        status,
        subMsgType: message.subMsgType,
        originalStatus: original?.richStatus,
        originalHasImage: !!original?.icon,
        previewSource: preview === "loading" ? "loading" : preview ? "OG" : fallback ? "QQ" : "empty",
        richStatus: linkInfo.richStatus,
        hasTitle: !!linkInfo.title,
        hasImage: !!linkInfo.icon,
      });
      return linkInfo;
    });
    if (msgId && byLink.size) remember(qqFallbacks, id, { signature, byLink });
    else qqFallbacks.delete(id);
    if (waiting.size) {
      const windows = pending?.windows ?? new Map<number, Message>();
      windows.set(webContentId, message);
      pendingMessages.set(id, { signature, byLink, waiting, windows });
    }
  }
  processQueue();
  return updated ? { action: "replace", msgList: updated } : { action: "pass" };
}
