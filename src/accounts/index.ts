/**
 * 号池模块的公开边界。
 *
 * 兼容入口在 `src/pool.js`（外部与测试继续用原路径），这里只做聚合再导出，
 * 让调用方可以直接 `import { acquire } from './accounts/index.ts'`。
 */
export * from './pool.ts';
