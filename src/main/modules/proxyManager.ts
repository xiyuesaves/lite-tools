import { fetch as u_fetch, ProxyAgent, Agent, type Dispatcher, type RequestInit } from "undici";
import { ipcMain } from "electron";
import { configManager } from "@/main/modules/configManager";
import { createLogger } from "@/main/utils/createLogger";
import { settingsWindow } from "@/main/utils/windowTracker";

const log = createLogger("proxyManager");

class ProxyManager {
  private currentProxyUrl?: string; // 当前底层实际正在生效的代理
  private targetProxyUrl?: string; // 配置中指定的目标代理
  private proxyReady?: Promise<void>;
  private isInitialized = false;
  public proxyIsValid = false;
  public dispatcher: Dispatcher = new Agent();

  async setup() {
    if (this.isInitialized) {
      log("代理管理器已初始化，跳过");
      return;
    }

    this.setupIpcEvent();
    this.setupConfigListener();

    // 初始化时读取配置项并自动检测、应用
    const initialProxy = configManager.value?.global?.httpProxy;
    this.targetProxyUrl = initialProxy;
    this.isInitialized = true;
    await this.checkAndApplyProxy(initialProxy);
    log("代理管理器初始化完成");
  }

  fetch = async (url: string | URL, options: RequestInit & { requireProxy?: boolean } = {}) => {
    const { requireProxy, ...init } = options;
    if (requireProxy) {
      const ready = this.proxyReady;
      await ready;
      if (ready !== this.proxyReady || !this.currentProxyUrl) throw new Error("代理未配置或不可用");
      init.signal?.throwIfAborted();
      init.dispatcher = this.dispatcher;
    }
    return u_fetch(url, { dispatcher: this.dispatcher, ...init });
  };

  private checkAndApplyProxy(proxyUrl?: string, mute = true) {
    // 只应用最后一次配置检测结果，避免旧代理的异步检测覆盖新配置。
    const check = proxyUrl ? this.checkProxy(proxyUrl, mute) : Promise.resolve(false);
    const ready = check.then((valid) => {
      if (this.proxyReady !== ready) return;
      this.proxyIsValid = valid;
      this.updateDispatcher(valid ? proxyUrl : undefined);
    });
    this.proxyReady = ready;
    return ready;
  }

  private setupConfigListener() {
    configManager.onConfigUpdate((newConfig) => {
      const newProxy = newConfig?.global?.httpProxy;
      // 只有修改了代理地址时，才触发重新检测和应用
      if (this.targetProxyUrl !== newProxy) {
        this.targetProxyUrl = newProxy;
        this.checkAndApplyProxy(newProxy);
      }
    });
  }

  private setupIpcEvent() {
    ipcMain.on("lite_tools.proxy.check", () => {
      // 启动检测失败后允许通过手动检测恢复，无需来回修改代理地址。
      if (this.targetProxyUrl && !this.proxyIsValid) this.checkAndApplyProxy(this.targetProxyUrl, false);
      else this.checkProxy(this.targetProxyUrl, false);
    });
  }

  private updateDispatcher(proxyUrl?: string): void {
    if (this.currentProxyUrl === proxyUrl) return;
    const previous = this.dispatcher;
    this.dispatcher = proxyUrl ? new ProxyAgent(proxyUrl) : new Agent();
    this.currentProxyUrl = proxyUrl;
    void previous.close().catch((err) => log("关闭旧连接失败", err));
    log(proxyUrl ? "代理已生效" : "代理已关闭，切换为直连");
  }

  private sendWindowMessage(content: string, type: "default" | "error" | "success", duration: number = 6000): void {
    if (!settingsWindow || !settingsWindow.webContents) return;
    this.clearWindowMessage();
    settingsWindow.webContents.send("lite_tools.toast", {
      content,
      type,
      duration,
    });
  }

  private clearWindowMessage(): void {
    if (!settingsWindow || !settingsWindow.webContents) return;
    settingsWindow.webContents.send("lite_tools.clearToast");
  }

  private async checkProxy(proxyUrl?: string, mute = true): Promise<boolean> {
    let testDispatcher: Dispatcher | undefined;
    const testType = proxyUrl ? "代理连接" : "直连";

    log(`开始测试网络: ${testType}`);

    try {
      testDispatcher = proxyUrl ? new ProxyAgent(proxyUrl) : new Agent();
      const res = await u_fetch("http://www.google.com/generate_204", {
        dispatcher: testDispatcher,
        signal: AbortSignal.timeout(10000),
      });

      await res.body?.cancel();

      if (res.status === 204) {
        log(`${testType} 测试通过`);
        !mute && this.sendWindowMessage(`${testType}有效`, "success");
        return true;
      } else {
        log(`${testType} 请求失败`, res.status);
        !mute && this.sendWindowMessage(`${testType}无效`, "error");
        return false;
      }
    } catch (err: any) {
      const isTimeout = err.name === "TimeoutError";
      log(`${testType} 异常`, err);
      !mute && this.sendWindowMessage(isTimeout ? "请求超时" : `请求失败`, "error");
      return false;
    } finally {
      await testDispatcher?.destroy().catch((err) => log("释放检测连接失败", err));
    }
  }
}

const proxyManager = new ProxyManager();
const fetch = proxyManager.fetch;

export { proxyManager, fetch };
