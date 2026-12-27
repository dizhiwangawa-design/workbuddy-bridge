/**
 * 兼容入口：账号池已拆到 `src/accounts/`。
 *
 * 外部（测试、脚本、老的 embedding）继续 import 这个路径即可，不需要改调用点；
 * 新代码请优先用租约：
 *
 *   const { lease } = acquire({ model, exclude });
 *   try { ... } finally { lease?.release(result); }
 */
export * from './accounts/index.ts';
