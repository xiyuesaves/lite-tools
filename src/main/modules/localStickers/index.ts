import fs from "node:fs";
import path from "node:path";
import { ipcMain } from "electron";
import chokidar from "chokidar";
import { createLogger } from "@/main/utils/createLogger";
import { globalBroadcast } from "@/main/utils/globalBroadcast";
import { stickerPacksManager } from "./stickerPacksManager";
import { tgStickerDownloader } from "./tgStickerDownloader";
import { recentStickersManager } from "./recentStickersManager";
import { createThrottledDispatcher } from "@/common/createThrottledDispatcher";
import { configManager } from "@/main/modules/configManager";

import type { FSWatcher } from "chokidar";
import type { StickerStore, StickerPack, Sticker } from "@/common/types/localStickers";

const log = createLogger("localStickers");

class LocalStickers {
  private initializedReady = false;
  private watcher: FSWatcher | null = null;
  private listenerVersion = 0;
  private currentListeningPath = "";
  private stickerStore = this.createStickerStoreResult("info", "初始化中...");

  constructor() {}

  public notifyStickerStoreUpdated = createThrottledDispatcher(() => {
    if (!this.initializedReady) return; // 避免因节流导致的 offListener 后状态被覆盖
    const stickerPacks = stickerPacksManager.getPackList(configManager.value.localStickers.sort);
    const stickerStore = this.createStickerStoreResult("success", stickerPacks);
    if (stickerStore.stickerPacks?.length) {
      // 插入常用贴纸
      if (configManager.value.localStickers.recentStickers.enabled) {
        log("插入常用贴纸集");
        const recentStickers = recentStickersManager.getRecentStickers();
        if (recentStickers.stickers.length) {
          stickerStore.stickerPacks.unshift(recentStickers);
        }
      }
      this.stickerStore = stickerStore;
    } else {
      this.stickerStore = this.createStickerStoreResult("failed", "路径下没有贴纸");
    }
    this.broadcastStickerStoreUpdated();
  }, 200);

  private broadcastStickerStoreUpdated() {
    log("通知更新", this.stickerStore);
    globalBroadcast("lite_tools.stickerStore.updated", this.stickerStore);
  }

  public setup() {
    this.bindIpcMain();
    this.update(configManager.value);
    configManager.onConfigUpdate((config) => this.update(config));
    log("初始化完成");
  }

  private bindIpcMain() {
    ipcMain.handle("lite_tools.stickerStore.get", async (): Promise<StickerStore> => {
      return this.stickerStore;
    });
    ipcMain.on("lite_tools.stickerPacksManager.updatePackConfig", (_, path, key, value) => {
      stickerPacksManager.updatePackConfig(path, key, value);
      this.notifyStickerStoreUpdated();
    });
    ipcMain.on("lite_tools.stickerPacksManager.deleteSticker", (_, stickerPath) => {
      if (!stickerPacksManager.deleteSticker(stickerPath)) return;
      recentStickersManager.deleteSticker(stickerPath);
      this.notifyStickerStoreUpdated();
    });
    ipcMain.on("lite_tools.stickerPacksManager.downloadTgSticker", (_, tgStickerUrl: string) => {
      tgStickerDownloader.getTgSticker(tgStickerUrl);
    });
    ipcMain.on("lite_tools.stickerStore.updateRecentStickers", (_, sticker: Sticker) => {
      recentStickersManager.updateRecentStickers(sticker);
      this.notifyStickerStoreUpdated();
    });
  }

  private async update(config: Config) {
    if (config.localStickers.enabled) {
      await this.addListener(config.localStickers.path);
      const some: Set<ConfigPath> = new Set([
        "localStickers.recentStickers.enabled",
        "localStickers.recentStickers.limit",
        "localStickers.stickersPerRow",
        "localStickers.sort",
      ]);
      if (configManager.lastUpdatedConfigs.some((key) => some.has(key))) {
        this.notifyStickerStoreUpdated();
      }
    } else {
      await this.offListener("功能未启用");
    }
  }

  private async addListener(targetPath: string) {
    // 如果路径没变且正在监听，则跳过
    if (this.watcher && this.currentListeningPath === targetPath) {
      return;
    }

    log("更新监听目录:", targetPath);

    const version = await this.offListener();
    const isStale = () => version !== this.listenerVersion;
    if (isStale()) return;

    // 更新 rootPath
    stickerPacksManager.rootPath = targetPath;

    if (!targetPath) {
      this.stickerStore = this.createStickerStoreResult("failed", "请选择目录");
      this.broadcastStickerStoreUpdated();
      return;
    }

    try {
      // 必须使用异步的 stat 防止阻塞主进程
      const stat = await fs.promises.stat(targetPath);
      if (isStale()) return;
      if (!stat.isDirectory()) {
        this.stickerStore = this.createStickerStoreResult("failed", "路径无效");
        this.broadcastStickerStoreUpdated();
        return;
      }

      recentStickersManager.setRootPath(targetPath);

      this.currentListeningPath = targetPath;
      this.stickerStore = this.createStickerStoreResult("info", "扫描表情中...");
      this.broadcastStickerStoreUpdated();

      this.watcher = chokidar.watch(targetPath, {
        ignoreInitial: false,
        alwaysStat: true,
        depth: 10, // 限制目录深度，防止过度扫描子目录导致性能问题
        // 根目录删除后，chokidar 4 的异步清理可能在 close 后再次尝试监听父目录。
        ignored: isStale,
        // Windows 下子目录的 fs.watch 句柄会阻止父目录重命名。
        usePolling: process.platform === "win32",
        interval: 1000,
        binaryInterval: 5000, // 新增、删除由目录轮询发现，降低大量图片的轮询频率
      });
      // 监听 ready 事件来放行 IPC
      this.watcher.on("ready", () => {
        if (isStale()) return;
        log("首次扫描完成");
        this.initializedReady = true;
        this.notifyStickerStoreUpdated();
      });

      this.watcher.on("all", (event, filePath, stats) => {
        if (isStale()) return;
        if (event === "unlinkDir" && path.resolve(filePath) === path.resolve(targetPath)) {
          void this.offListener("贴纸目录已删除或移动，请重新选择目录");
          return;
        }
        // 初始扫描时避免疯狂日志刷屏卡顿
        if (this.initializedReady) {
          log("文件变化", event, filePath);
        }

        // 事件送达时路径可能已经失效，回调自身的异常不会触发 watcher 的 error 事件。
        try {
          stickerPacksManager.onEvent(event, filePath, stats);
          if (event === "unlink") {
            recentStickersManager.deleteSticker(filePath);
          }
        } catch (err) {
          log("处理贴纸文件变化失败", event, filePath, err);
        }

        if (this.initializedReady) {
          this.notifyStickerStoreUpdated();
        }
      });

      this.watcher.on("error", (err) => {
        if (!isStale()) void this.onWatcherError(err);
      });
    } catch (err) {
      if (!isStale()) await this.onWatcherError(err);
    }
  }

  private onWatcherError(err: unknown) {
    log("监听失败", err);
    return this.offListener(`监听文件夹失败: ${err instanceof Error ? err.message : String(err)}`);
  }

  private async offListener(message?: string) {
    const version = ++this.listenerVersion;
    this.initializedReady = false;
    const oldWatcher = this.watcher;
    this.watcher = null;
    this.currentListeningPath = ""; // 清空路径状态

    // 重置 stickerStore
    this.stickerStore = this.createStickerStoreResult("failed", message ?? "监听已关闭");
    stickerPacksManager.clear();
    if (message) this.broadcastStickerStoreUpdated();

    try {
      await oldWatcher?.close();
    } catch (err) {
      log("关闭监听失败", err);
    }
    return version;
  }

  private createStickerStoreResult(status: "success", stickerPacks: StickerPack[]): StickerStore;
  private createStickerStoreResult(status: "info" | "failed", msg: string): StickerStore;
  private createStickerStoreResult(status: "success" | "info" | "failed", arg: StickerPack[] | string): StickerStore {
    log("创建 stickerStore", status, arg);
    return {
      status,
      ...(status === "success" ? { stickerPacks: arg } : { msg: arg }),
    } as StickerStore;
  }
}

const localStickers = new LocalStickers();

export { localStickers };
