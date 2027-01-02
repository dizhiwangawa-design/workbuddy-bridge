/**
 * 浏览器端静态模块的最小全局声明。
 *
 * tsconfig 面向 Node（lib: ES2023, types: node），这里只补管理页用到的
 * DOM 全局，避免为了前端再引入整套 DOM 类型或改主工程编译目标。
 */
declare const window: any;
declare const document: any;
declare const location: any;
declare const history: any;
declare const navigator: any;
declare const localStorage: any;
declare const confirm: (message?: string) => boolean;
declare const requestAnimationFrame: (cb: () => void) => number;
declare class CustomEvent<T = any> {
  constructor(type: string, options?: { detail?: T });
  detail: T;
}

interface Window {
  __WB_ADMIN__?: { token?: string };
  __wbStopLoginPoll?: () => void;
}
