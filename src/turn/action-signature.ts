/**
 * 动作身份。
 *
 * 一个"动作"在这里有两层口径，但只能有**一处**生成，任何调用点都不许自己拼字符串：
 *   - canonical：**语义**等值的稳定序列化。对象按键排序、丢掉 undefined、null 写成
 *     'null'，用于"两个参数是不是同一个参数"的比对（选择点绑定、待确认动作去重）。
 *   - actionSignature：动作身份的唯一出口，`工具名\0canonical(input)`。请求内去重
 *     （dispatchedActions / dispatchedByRequest / 选择点已下发记录）与发布白名单
 *     （allowedCalls）全部从它取键；keepSignatures 是判定结果的派生投影，不是
 *     去重键的消费者（见 docs/architecture.md §2.3）。
 *
 * 为什么收敛到一处：这里曾经是两种口径并存——canonical 按键排序，而 callSignature
 * 沿用 JSON.stringify 的原始字节（键序敏感）。同一个动作换个键序就成了"另一个动作"：
 * 去重放行、绑定对不上、重放被执行。现在只有一条实现，键序不敏感；旧名字
 * callSignature 保留为同一个函数的别名（AGENTS.md §6.8 兼容面），不是第二份实现，
 * 也不允许再长出第二份。
 *
 * 因此本文件之外不该再手写 `工具名 + NUL + 参数` 这样的拼接：本文件是动作身份，
 * identity.ts 里同样用 NUL 拼的那个是回合身份（回合键），两者不是一回事（§4.11）。
 */

/** 协议侧最小的调用形状。 */
export interface SignatureCall {
  name?: unknown;
  input?: unknown;
}

/** 稳定序列化：对象按键排序，便于做"这一个具体动作"的等值比较。 */
export function canonical(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return '{' + Object.keys(record).sort()
      .filter((key) => record[key] !== undefined)
      .map((key) => JSON.stringify(key) + ':' + canonical(record[key]))
      .join(',') + '}';
  }
  return JSON.stringify(value) ?? 'null';
}

/**
 * 动作签名：`工具名\0规范参数`。去重键、允许发布列表、选择点下发记录都用它。
 *
 * 为什么参数走 canonical 而不是 JSON.stringify：键序不是动作的一部分。模型这一轮给
 * `{a,b}`、下一轮给 `{b,a}`，是同一个动作，签名必须相同；而只带一个参数的对象
 * （真实调用里最常见）两者逐字节相同，所以这次收敛对常见形态一个字节都没改。
 */
export function actionSignature(call: SignatureCall | null | undefined): string {
  const name = String(call?.name ?? '');
  const input = call?.input ?? {};
  return `${name}\u0000${canonical(input)}`;
}

/** 兼容名：callSignature 是 actionSignature 的旧称呼，绑同一个函数（不是第二份实现）。 */
export const callSignature = actionSignature;

/** 两个动作是不是同一个（语义等值）。 */
export function sameAction(a: SignatureCall | null | undefined, b: SignatureCall | null | undefined): boolean {
  return String(a?.name ?? '') === String(b?.name ?? '')
    && canonical(a?.input ?? {}) === canonical(b?.input ?? {});
}
