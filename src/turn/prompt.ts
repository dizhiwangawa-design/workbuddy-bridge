/**
 * 宿主生成的可见文本。
 *
 * 这里只放"要展示给用户/模型的一句话"：续跑指令前缀、待办阻塞说明、答非所选
 * 说明，以及把宿主说明接在正文之后的拼接函数。判定规则不在这里——改文案不该
 * 影响任何一条 decision。
 */

import type { ChoiceAction, TurnState, TurnStep } from './types.ts';

/** 续跑指令的固定开头，用于把桥接注入与用户原话分开。 */
export const CONTINUATION_INSTRUCTION_HEAD = '【回合续跑】';

/**
 * 把一段宿主生成的说明接在正文之后（换行分隔，不吞掉模型自己的收尾）。
 *
 * 空正文时说明就是全部内容；空说明时原样返回，避免多出两个空行。
 */
export function joinVisible(content: unknown, addition: unknown): string {
  const head = String(content ?? '').trim();
  const tail = String(addition ?? '').trim();
  if (!tail) return content as string;
  if (!head) return tail;
  return `${head}\n\n${tail}`;
}

/**
 * 上游答非所选时给用户看的一句话。
 *
 * 必须说清"我没有执行它"以及"你选的是什么"，否则用户只看到一轮空白，会以为
 * 桥接把请求丢了。
 */
export function choiceMismatchMessage(selected: string, confirmed: ChoiceAction[] | null = null): string {
  const lines = [
    '上游给出的下一步与你确认的动作不一致（你选的是 ' + selected + '），所以我没有执行它。',
  ];
  const shown = Array.isArray(confirmed) ? confirmed : [];
  if (shown.length) {
    for (const action of shown) {
      lines.push('你确认过的是：' + action.tool + ' ' + JSON.stringify(action.args || {}));
    }
    lines.push('等待状态还在，换成那个动作用一个请求就会下发。');
  } else {
    lines.push('请再确认一次要哪一步，我按你的选择重做。');
  }
  return lines.join('\n');
}

/**
 * 耗尽说明要用的两件事实：已完成步骤的标签，以及最近一次失败的归属。
 *
 * 只收标签与工具名——参数、工具输出、模型正文一个字都不进这里：这段文字会原样进终态
 * 正文，把动作参数写进去等于把用户数据贴上屏幕（REPAIR-PLAN:44 的"不许出现工具参数"）。
 */
export interface BlockingDetails {
  /** 已完成步骤的标签（按步骤顺序）。 */
  completed?: string[];
  /** 最近一条失败回执的归属：只有工具名与步骤标签。 */
  lastFailure?: { tool?: string; stepLabel?: string } | null;
}

/**
 * 从回合状态整理出"最后失败 / 已完成"这两块渲染事实（唯一的标签翻译处）。
 *
 * lastFailure 在台账里只存 { tool, stepId }（结构事实）；把 stepId 翻成标签必须按
 * **当前**步骤清单来，所以这一步只能发生在渲染侧。控制器与运行时都从这里取，两处各写
 * 一份就必然一处带参数一处不带。
 */
export function blockingDetailsOf(state: TurnState | null | undefined): BlockingDetails {
  if (!state) return { completed: [], lastFailure: null };
  const steps = Array.isArray(state.steps) ? state.steps : [];
  const completed = steps.filter((step) => step?.done).map((step) => String(step.label ?? ''));
  const failure = state.lastFailure || null;
  const stepId = String(failure?.stepId ?? '');
  const stepLabel = stepId ? String(steps.find((step) => step.id === stepId)?.label ?? '') : '';
  return {
    completed,
    lastFailure: failure ? { tool: String(failure.tool ?? ''), stepLabel } : null,
  };
}

/**
 * 预算耗尽时给用户看的话：四要素缺一不可——已完成内容、最后失败、剩余步骤、恢复方式
 * （REPAIR-PLAN:44）。用户读完这段必须能回答"做到哪了、卡在哪、还差什么、我怎么让它
 * 继续"，否则一次耗尽就等于把任务静默结案。
 *
 * 也是 Codex 的直接要求：它把未知 incomplete 原因当错误退出（exit 1），所以阻塞
 * 必须用正常 completed + 正文交付，不能用自定义 incomplete reason。
 */
export function blockingMessage(pending: TurnStep[], details: BlockingDetails = {}): string {
  const labels = (pending || []).map((step) => String(step?.label ?? '').trim()).filter(Boolean);
  const done = (details.completed || []).map((label) => String(label ?? '').trim()).filter(Boolean);
  const failure = details.lastFailure || null;
  const failedTool = String(failure?.tool ?? '').trim();
  const failedStep = String(failure?.stepLabel ?? '').trim();
  const list = labels.length ? labels.map((label) => `- ${label}`).join('\n') : '- （还有未完成的步骤）';
  const lines = ['这一回合还需要继续，但连续几轮没有拿到新的进展，我先停在这里。'];
  lines.push('已完成：');
  lines.push(done.length ? done.map((label) => `- ${label}`).join('\n') : '- （还没有已完成的步骤）');
  // 没有失败事实就整段省略：写一句"未知失败"等于替上游猜一个原因。
  if (failedTool || failedStep) {
    lines.push('最后失败：' + [failedTool ? `工具 ${failedTool}` : '', failedStep ? `步骤 ${failedStep}` : '']
      .filter(Boolean).join('，'));
  }
  lines.push('尚未完成（剩余步骤）：');
  // 没有声明清单不等于没有活儿没干完：R1 那种"同一动作反复发布"就停在这里，所以这句
  // 占位话必须仍然说"还有未完成的步骤"，不能写成"都做完了"。
  lines.push(labels.length ? list : '- （没有登记待办清单，但还有未完成的步骤）');
  lines.push('恢复方式：回复"继续"我就接着做；要换做法就直接说出新的做法（例如换个样本或换个命令），我按你的说法重做。');
  return lines.join('\n');
}
