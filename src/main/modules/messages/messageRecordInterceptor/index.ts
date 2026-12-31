import { configManager } from "@/main/modules/configManager";
import { checkChatType } from "@/common/checkChatType";
import { createLogger } from "@/main/utils/createLogger";

import { deleteBubbleSkin } from "./deleteBubbleSkin";
import { convertMiniArkToWebArk } from "./convertMiniArkToWebArk";
import { convertMarketFaceToPic } from "./convertMarketFaceToPic";
import { interceptMessageRecalls } from "./antiRecall";
import { openGraphScraper } from "./openGraphScraper";

const log = createLogger("messageRecordInterceptor");

export type MessageProcessResult =
  | void
  | { action: "pass" }
  | { action: "replace"; msgList: Message[] }
  | { action: "block" };

interface MessageProcessor {
  name: string;
  enabled: (config: Readonly<Config>) => boolean;
  handle: (msgList: Message[], webContentId: number, args: any[]) => MessageProcessResult;
}

type MessageTarget =
  | { key: "msgList"; data: { msgList: Message[] } }
  | { key: "msgRecord"; data: { msgRecord: Message } };

const processors: MessageProcessor[] = [
  { name: "阻止撤回", enabled: (config) => config.message.preventRecall.enabled, handle: interceptMessageRecalls },
  { name: "删除气泡皮肤", enabled: (config) => config.interface.deleteBubbleSkin, handle: deleteBubbleSkin },
  { name: "替换小程序卡片", enabled: (config) => config.message.miniArkToWebArk, handle: convertMiniArkToWebArk },
  { name: "转换表情类型", enabled: (config) => config.message.marketFaceToPicElement, handle: convertMarketFaceToPic },
  // 在原地修改完成后生成预览，避免防撤回模块缓存临时加载状态。
  { name: "链接预览", enabled: (config) => config.message.openGraphScraper.enabled, handle: openGraphScraper },
];

function handleRecvMessages(...args: any[]): InterceptResult | void {
  try {
    const channel = args[0] as string;
    const webContentId = parseInt(channel.split("RM_IPCFROM_MAIN")[1]) || 2;
    const data = args[2];
    let result: InterceptResult | undefined;
    // 按数据结构处理历史记录、收发消息和后续更新，不依赖事件名。
    for (const source of [data, data?.payload]) {
      if (Array.isArray(source?.msgList) && source.msgList.some(checkChatType)) {
        result = processMessages({ key: "msgList", data: source }, webContentId, args) ?? result;
        if (result?.action === "block") return result;
      }
      if (checkChatType(source?.msgRecord)) {
        result = processMessages({ key: "msgRecord", data: source }, webContentId, args) ?? result;
        if (result?.action === "block") return result;
      }
    }
    return result;
  } catch (err) {
    log("出现错误", err);
  }
}

function processMessages({ key, data }: MessageTarget, webContentId: number, args: any[]): InterceptResult | undefined {
  const config = configManager.value;
  let msgList = key === "msgList" ? data.msgList : [data.msgRecord];
  let replaced = false;
  log("捕获到消息", msgList);

  for (const processor of processors) {
    if (!processor.enabled(config)) continue;
    try {
      log("执行", processor.name);
      const result = processor.handle(msgList, webContentId, args);
      if (result?.action === "block") return result;
      const next = result?.action === "replace" ? result.msgList : msgList;
      // msgRecord类型只能替换为一条消息，防止替换结构和原始结构不符
      if (key === "msgRecord" && next.length !== 1) {
        msgList = [data.msgRecord];
        continue;
      }
      // 单条消息使用临时数组，模块可能直接替换 msgList[0]
      if (result?.action === "replace" || (key === "msgRecord" && data.msgRecord !== next[0])) {
        msgList = next;
        if (key === "msgList") data.msgList = next;
        else data.msgRecord = next[0];
        replaced = true;
      }
    } catch (err) {
      log(processor.name, "出现错误", err);
    }
  }

  log("处理结束", msgList);
  if (replaced) return { action: "replace", args };
}

function setupMessageRecordInterceptor() {
  IpcInterceptor.interceptIpcSend(handleRecvMessages);
}

export { setupMessageRecordInterceptor };
