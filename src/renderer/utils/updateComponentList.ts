import type { App, ComponentInternalInstance, VNode } from "vue";

declare global {
  interface HTMLElement {
    __VUE__?: ComponentInternalInstance[];
    __vue_app__?: App;
  }
}

const CLASS_NAME = "vue-component";

function resolveHostElement(component: ComponentInternalInstance): HTMLElement | null {
  let el: any = component.vnode?.el ?? null;
  while (el && !(el instanceof HTMLElement)) {
    el = el.parentElement ?? el.parentNode ?? null;
  }
  return el instanceof HTMLElement ? el : null;
}

function addToList(component: ComponentInternalInstance): boolean {
  const el = resolveHostElement(component);
  if (!el) return false;

  const list = el.__VUE__;
  if (list) {
    if (list.includes(component)) return false;
    list.push(component);
  } else {
    el.__VUE__ = [component];
  }
  el.classList.add(CLASS_NAME);
  return true;
}

function walk(
  vnode: VNode | null | undefined,
  visit: (c: ComponentInternalInstance) => void,
  seenComponents: Set<ComponentInternalInstance>,
  seenVNodes: Set<VNode>,
): void {
  if (!vnode || typeof vnode !== "object" || seenVNodes.has(vnode)) return;
  seenVNodes.add(vnode);

  const comp = vnode.component;
  if (comp && !seenComponents.has(comp)) {
    seenComponents.add(comp);
    visit(comp);
  }

  if (vnode.suspense) {
    walk(vnode.suspense.activeBranch, visit, seenComponents, seenVNodes);
    walk((vnode.suspense as any).pendingBranch, visit, seenComponents, seenVNodes);
  }

  const children = vnode.children;
  if (Array.isArray(children)) {
    for (const child of children) {
      if (child && typeof child === "object") {
        walk(child as VNode, visit, seenComponents, seenVNodes);
      }
    }
  }

  const dynamic = (vnode as any).dynamicChildren;
  if (Array.isArray(dynamic)) {
    for (const child of dynamic) {
      if (child && typeof child === "object") {
        walk(child as VNode, visit, seenComponents, seenVNodes);
      }
    }
  }
}

function updateComponentList(root: HTMLElement | null = document.getElementById("app")): number {
  if (!root) return 0;

  const app = root.__vue_app__ as any;
  const rootInstance: ComponentInternalInstance | undefined = app?._container?._vnode?.component;
  if (!rootInstance) return 0;

  let added = 0;
  const seenComponents = new Set<ComponentInternalInstance>();
  const seenVNodes = new Set<VNode>();

  const visit = (c: ComponentInternalInstance) => {
    if (addToList(c)) added++;
    walk(c.subTree, visit, seenComponents, seenVNodes);
  };

  seenComponents.add(rootInstance);
  visit(rootInstance);

  return added;
}
export { updateComponentList };
