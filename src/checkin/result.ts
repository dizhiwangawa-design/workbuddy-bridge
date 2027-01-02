/**
 * 签到响应的纯函数归一化。
 *
 * 为什么不写在 client.ts：海外客户端与运营后台各自维护过一份「业务码→状态」
 * 映射，两边漂移过一次（1001 在一侧被当成失败，导致每日首次领取提示错误）。
 * 这里只有唯一一份映射，网络与磁盘都不许进来，方便直接单测。
 */

export type CheckinOutcome =
  | 'claimed'
  /** 只查了状态、当日尚未领取（--no-claim / dryRun）。与 claimed 必须分开：
   *  否则「没领」会被显示成「已领」，看板上就是一句假话。 */
  | 'preview'
  | 'already_claimed'
  | 'not_eligible'
  | 'event_ended'
  | 'inactive'
  | 'auth_required'
  | 'unsupported_account'
  | 'failed';

export interface CheckinRawResponse {
  status: number;
  body: any;
}

export interface CheckinStatus {
  active: boolean;
  todayCheckedIn: boolean;
  streakDays: number;
  dailyCredit: number;
  todayCredit: number;
  totalCredits?: number;
  checkinDates?: string[];
  startTime?: string;
  endTime?: string;
  themeName?: string;
  activityName?: string;
  claimButtonText?: string;
}

export interface StatusClassification {
  ok: boolean;
  outcome: CheckinOutcome;
  status?: CheckinStatus;
  code?: number;
  message?: string;
}

export interface ClaimClassification {
  ok: boolean;
  outcome: CheckinOutcome;
  credit?: number;
  streakDays?: number;
  code?: number;
  message?: string;
}

function num(value: any, fallback = 0): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function str(value: any): string | undefined {
  return typeof value === 'string' && value ? value : undefined;
}

function isAuthFailure(raw: CheckinRawResponse): boolean {
  return raw.status === 401 || num(raw.body?.code, -1) === 401;
}

function businessCode(raw: CheckinRawResponse): number {
  const code = raw.body?.code;
  if (Number.isFinite(Number(code))) return Number(code);
  // 没有 JSON 体时退回 HTTP 状态码：客户端归一化也是这个优先级
  return raw.status;
}

function businessMessage(raw: CheckinRawResponse): string | undefined {
  return str(raw.body?.msg);
}

/**
 * 状态查询的成功判定是「HTTP 200 且 code===0 且 data 存在」。
 * 三者缺一，客户端一律当作「没有状态」静默降级，而不是抛错——签到入口
 * 消失是可接受的，把用户顶到错误弹窗才是不可接受的。
 */
export function classifyStatus(raw: CheckinRawResponse): StatusClassification {
  if (isAuthFailure(raw)) {
    return { ok: false, outcome: 'auth_required', code: 401, message: businessMessage(raw) };
  }
  if (raw.status !== 200) {
    return { ok: false, outcome: 'failed', code: raw.status, message: businessMessage(raw) };
  }
  const data = raw.body?.data;
  if (num(raw.body?.code, -1) !== 0 || !data || typeof data !== 'object') {
    return { ok: false, outcome: 'failed', code: businessCode(raw), message: businessMessage(raw) };
  }
  const status: CheckinStatus = {
    active: data.active === true,
    todayCheckedIn: data.today_checked_in === true,
    streakDays: num(data.streak_days),
    dailyCredit: num(data.daily_credit),
    todayCredit: num(data.today_credit),
    totalCredits: Number.isFinite(Number(data.total_credits)) ? Number(data.total_credits) : undefined,
    checkinDates: Array.isArray(data.checkin_dates)
      ? data.checkin_dates.filter((item: any) => typeof item === 'string')
      : undefined,
    startTime: str(data.start_time),
    endTime: str(data.end_time),
    themeName: str(data.theme_name),
    activityName: str(data.activity_name),
    claimButtonText: str(data.claim_button_text),
  };
  // active=false 是「活动没开」，与「查询失败」必须分开：前者不重试，后者值得重试
  return { ok: true, outcome: status.active ? 'claimed' : 'inactive', status };
}

/** 已领取的判定只看「data 里有 credit」，这是渲染层 isClaimSuccess 的原始口径。 */
function hasCredit(data: any): boolean {
  return Boolean(data) && typeof data === 'object' && Object.hasOwn(data, 'credit');
}

export function classifyClaim(raw: CheckinRawResponse): ClaimClassification {
  if (isAuthFailure(raw)) {
    return { ok: false, outcome: 'auth_required', code: 401, message: businessMessage(raw) };
  }
  const code = businessCode(raw);
  const message = businessMessage(raw);
  const data = raw.body?.data;

  // 线上实测：当日已签到时 daily-checkin 返回的是 HTTP 400 + code 10001
  // 「今天已签到，请明天再来」，而不是文档里写的 1001。这个分支必须在
  // 「HTTP 非 200 → failed」之前判，否则已签到的号会被当成失败（看板标红），
  // 而它其实是一个正常终态。10001 的归类也只认这一处业务含义。
  if (code === 1001 || code === 10001) {
    return { ok: true, outcome: 'already_claimed', code, message };
  }
  if (raw.status !== 200) {
    // 实测：短时间连打领取接口会被限流成 HTTP 429（无 JSON body）。
    // 这是「稍后再试」而不是业务失败，给一句能照做的文案，别让用户去猜 429。
    const fallback = raw.status === 429 ? '请求过于频繁，请稍后重试' : undefined;
    return { ok: false, outcome: 'failed', code: raw.status, message: message || fallback };
  }
  if (code === 0 && hasCredit(data)) {
    return {
      ok: true,
      outcome: 'claimed',
      credit: num(data.credit),
      streakDays: num(data.streak_days),
      code: 0,
      message,
    };
  }
  if (code === 1002) return { ok: false, outcome: 'not_eligible', code, message };
  if (code === 1003) return { ok: false, outcome: 'event_ended', code, message };
  return { ok: false, outcome: 'failed', code, message };
}
