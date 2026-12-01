import { name } from "root/package.json";
import { getHash } from "@/renderer/utils/getHash";

const pluginPath = qwqnt.framework.plugins[name].meta.path;
const src = new URL(qwqnt.framework.protocol.pathToStorageUrl(`${pluginPath}/dist/renderer/index.qwq.js`));
src.searchParams.set("_rw", "lite-tools");
src.searchParams.set("_cjs", "t");

const script = document.createElement("script");
script.src = src.href;

(async () => {
  await getHash();
  setTimeout(() => {
    console.log("%c[lite-tools] 当前处于DEV模式", "background: #ffdc00;padding: 2px 6px;border-radius: 4px;");
    (document.head ?? document.documentElement).appendChild(script);
  });
})();
