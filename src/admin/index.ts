/**
 * 管理页模块边界：模板渲染 + 静态资源。
 *
 * 页面本体在 `public/`（原生 HTML/CSS/ES Modules，无构建步骤）；`src/admin.js`
 * 只是兼容再导出，老的 import 路径不受影响。
 */
export { adminPage } from './render.ts';
export { adminAsset } from './routes.ts';
export type { AdminAsset } from './routes.ts';
export { probeDirectAccount } from './probe.ts';
