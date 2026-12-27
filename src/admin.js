/**
 * 兼容入口：管理页已拆到 `src/admin/`。
 *
 * 页面模板与静态资源在 `src/admin/public/`（原生 ES Modules，无构建步骤），
 * 服务端只保留令牌注入与静态路由。
 */
export { adminPage, adminAsset } from './admin/index.ts';
