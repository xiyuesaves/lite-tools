import { configManager } from "@/main/modules/configManager";
import { checkChatType } from "@/common/checkChatType";
import { findEvent } from "@/main/utils/findEvent";
import { createLogger } from "@/main/utils/createLogger";

import { deleteBubbleSkin } from "./deleteBubbleSkin";
import { convertMiniArkToWebArk } from "./convertMiniArkToWebArk";
import { convertMarketFaceToPic } from "./convertMarketFaceToPic";
import { interceptMessageRecalls } from "./antiRecall";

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
];

function handleRecvMessages(...args: any[]): InterceptResult | void {
  try {
    const channel = args[0] as string;
    const webContentId = parseInt(channel.split("RM_IPCFROM_MAIN")[1]) || 2;
    const data = args[2];
    let result: InterceptResult | undefined;
    if (checkChatType(data?.msgList?.[0])) {
      result = processMessages({ key: "msgList", data }, webContentId, args);
      if (result?.action === "block") return result;
    }
    const onRecvMsg = findEvent(args, [
      "nodeIKernelMsgListener/onRecvMsg",
      "nodeIKernelMsgListener/onRecvActiveMsg",
      "nodeIKernelMsgListener/onMsgInfoListUpdate",
      "nodeIKernelMsgListener/onActiveMsgInfoUpdate",
    ]);
    if (onRecvMsg && checkChatType(data?.payload?.msgList?.[0])) {
      return processMessages({ key: "msgList", data: data.payload }, webContentId, args) ?? result;
    }
    const onAddSendMsg = findEvent(args, "nodeIKernelMsgListener/onAddSendMsg");
    if (onAddSendMsg && checkChatType(data?.payload?.msgRecord)) {
      return processMessages({ key: "msgRecord", data: data.payload }, webContentId, args) ?? result;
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
