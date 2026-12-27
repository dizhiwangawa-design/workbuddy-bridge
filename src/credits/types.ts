/**
 * 积分域公共类型。这里只定义跨模块共享的形状，不放网络、磁盘或 DOM 逻辑。
 */

export interface CreditCredentials {
  accessToken: string;
  uid: string;
  enterpriseId?: string;
  domain?: string;
  accountType?: string;
}

export interface CreditRequestContext {
  fetchImpl?: typeof fetch;
  baseUrl?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface CreditRawResponse {
  status: number;
  body: any;
}

export interface CreditPackage {
  id: string;
  packageCode: string;
  name: string;
  status: number;
  isDaily: boolean;
  total: number;
  used: number;
  left: number;
  expireAt?: number;
  refreshAt?: number;
}

export interface AccountCredits {
  account: string;
  ok: boolean;
  /** 查询成功且明确为不限量时为 null；失败时也为 null，必须用 ok/unlimited 区分。 */
  usageLeft: number | null;
  usageTotal: number | null;
  usageUsed: number | null;
  refreshAt: number | null;
  expireAt: number | null;
  packages: CreditPackage[];
  kind: 'personal' | 'enterprise';
  unlimited: boolean;
  /** 供界面判断是否来自缓存；服务层填充。 */
  stale?: boolean;
  message?: string;
}

export interface CreditsSnapshot {
  ok: boolean;
  updatedAt: number;
  total: number | null;
  complete: boolean;
  accounts: AccountCredits[];
  failedAccounts: string[];
  /** 自动停用默认关闭；快照带上实际开关供 UI 说明，不提供一键开启。 */
  autoDisableOnZero: boolean;
  ttlMs: number;
}

export interface CreditRefreshOptions {
  accounts?: string[];
  concurrency?: number;
  timeoutMs?: number;
  now?: () => number;
  fetchImpl?: typeof fetch;
  baseUrl?: string;
  refreshClient?: { refresh: (credentials: any) => Promise<any> };
  /** 默认关闭。只有显式开启时，成功查询的个人账号余额严格为 0 才停用。 */
  autoDisableOnZero?: boolean;
  disableAccount?: (account: string) => void | Promise<void>;
  cacheTtlMs?: number;
  force?: boolean;
}
