# 回合台账迁移策略 · 内存到同机 SQLite

2026-12-12 修订 · 待验证设计。当前 `createTurnLedger()` 仅驻留内存，`responses-store-worker.js` 存储的是响应历史。两者的数据、保留期与恢复能力不同。[方案 B 复核](SCHEME-B-COMPLETE-PLAN.md) · [主修复计划](REPAIR-PLAN-turn-boundary-20261206.md)

## 前提与限制

- 当前 Map 在闭包中，未公开 `_store`，原稿的启动迁移读不到旧进程内存。只支持明确导出的带版本快照或排空旧会话后切换。无法恢复未导出的确认和执行结果，不能承诺零丢失。
- 每个会话分支只允许一份权威状态决定是否发布。请求固定到明确的版本，禁止写入失败时自动改读过时的 Map。选择点、预算、动作预留与响应绑定需一起切换。旧数据缺字段时保留不确定性。
- SQLite 只评估同机本地文件。优先复用内置模块与 worker 模式，明确超时、队列上限和清理策略。持续保存用户原文与参数需要独立的保留策略，默认不新增此类持久化。

## 切换步骤

| 阶段 | 执行方式 | 退出条件 |
| --- | --- | --- |
| 准备 | 修复内存版后冻结事件格式与版本，记录每个分支的状态版本、父响应、未决选择、已消费决定、剩余额度。定义旧会话排空或重新确认流程 | 通过跨轮回放、无选择点写入、同一会话多回合、外键及重复初始化测试 |
| 影子验证 | 仅内存版产生业务决定。将同一输入事件按序送给 SQLite，比对决定和版本。影子结果禁止再次发布工具 | 对等待、重复发布、预算和状态丢失逐项解释差异。无未解决的关键差异，性能在目标磁盘实测达标 |
| 小范围启用 | 只分配新会话，按稳定主体与会话标识固定分组。正在执行的会话不随灰度比例变化。无稳定身份的会话不参与灰度 | 通过并发同一确认、父分支重放、进程重启、磁盘不可写、客户端重连及回退演练 |
| 扩大使用 | 分协议和客户端统计成功完成、早停、重复动作、等待中发布、阻塞、延迟与存储增长。比例与窗口由样本量决定 | 未决记录可解释，确认和去重保留期覆盖重放窗口，维护者确认回退可用后再停止旧读写 |

## 故障回退

1. 发现重复发布、未选先发布、分支状态错配或存储失效时，停止给新会话分配新版本，暂停受影响分支自动推进。日志只保留匿名标识、版本和原因。
2. 对已迁移会话，核对最后提交版本与客户端回执。提交前失败可以按同一请求身份重试。提交后无法证明是否送达时标记“结果未知”，保留已消费记录，禁止自动再发。不能清空数据库后重新开始。
3. 只有经过校验且能读到最新决定的兼容版本才能接管。若旧版本不能识别新记录，则排空或显式要求用户确认，再开启新回合。演练恢复后重跑等待、断线重放和重复失败用例。
4. 存储切换与停用 HTML 声明分别决策。原稿中固定的淘汰日期已失效，控制工具的兼容性需要单独验证。

---

<details>
<summary>2026-12-06 原稿存档（已被上文取代，示例和命令未经验证）</summary>

# 迁移策略文档 - v1 → v2 (内存 Map → SQLite 持久化)

> **目的**：无缝升级，0 数据丢失，快速回滚
> **时间线**：3 个月内完成旧 API 淘汰
> **风险等级**：中等（需要灰度升级）

---

## 一、策略概览

### 核心原则

| 原则 | 含义 |
|:---|:---|
| **向下兼容** | 旧客户端不升级也能工作 |
| **灰度上线** | 新用户走 v2，老用户保持 v1，可随时切换 |
| **平滑恢复** | 旧数据自动迁移，进程重启不丢数据 |
| **快速回滚** | 发现问题立即关闭 v2，无需修复 |

### 升级时间线

```
第一阶段（1 周）: 功能开关 + 兼容层
  ├─ 实现 feature flag (turnStatePersistent)
  ├─ 双写：同时写 v1 (内存 Map) + v2 (SQLite)
  ├─ 旧读：优先读 SQLite，降级到内存 Map
  └─ 验证：确保两边数据一致

第二阶段（2 周）: 灰度升级
  ├─ 新用户路由到 v2 (randomUUID % 100 < 10)
  ├─ 监控：关键指标、错误率、性能
  ├─ 扩容：10% → 50% → 100%
  └─ 验证：每个阶段收集反馈

第三阶段（1 周）: 完全迁移
  ├─ 100% 用户迁移到 v2
  ├─ 关闭 v1 写入（只读模式）
  ├─ 归档旧数据
  └─ 文档更新

第四阶段（3 个月）: 淘汰旧 API
  ├─ 发布 deprecation notice（1 个月）
  ├─ 移除 HTML 注释支持（1 个月后）
  ├─ 仅保留 SQLite 存储
  └─ 文档更新
```

---

## 二、技术实现细节

### 阶段 1: 功能开关 + 兼容层

#### 1.1 配置

```javascript
// config/bridge.yml
turnLedger:
  # 功能开关（默认 false，只有 v1）
  enablePersistent: false

  # SQLite 存储路径
  storagePath: ~/.workbuddy-bridge/turn-ledger.db

  # 双写模式（阶段 1 用）
  dualWrite: true  # 同时写 v1 + v2

  # 旧数据迁移
  migration:
    enabled: true
    batchSize: 100
    delayBetweenBatches: 100  # ms
```

#### 1.2 TurnLedger 包装层

```javascript
// src/turn-ledger-unified.js
/**
 * 统一接口：自动在 v1 (Map) 和 v2 (SQLite) 之间切换
 */

export class UnifiedTurnLedger {
  constructor(v1Ledger, v2Ledger, config = {}) {
    this.v1 = v1Ledger;  // 旧的内存 Map
    this.v2 = v2Ledger;  // 新的 SQLite Checkpointer
    this.config = {
      enablePersistent: false,
      dualWrite: true,
      preferV2: false,
      ...config,
    };
    this.stats = {
      v1Writes: 0,
      v2Writes: 0,
      v1Reads: 0,
      v2Reads: 0,
      conflicts: 0,
    };
  }

  /**
   * 写入操作：根据配置同时或选择性写入
   */
  observe(turnKey, data = {}) {
    let result = null;

    // 优先写 v2（如果启用了持久化）
    if (this.config.enablePersistent) {
      try {
        result = this.v2.checkpoint(turnKey, data);
        this.stats.v2Writes++;
      } catch (error) {
        console.error(`[UnifiedLedger] v2 写入失败: ${error.message}`);
        // 降级到 v1
        result = this.v1.observe(turnKey, data);
        this.stats.v1Writes++;
      }
    }

    // 双写模式：同时写 v1（阶段 1 用）
    if (this.config.dualWrite) {
      try {
        const v1Result = this.v1.observe(turnKey, data);
        result = result || v1Result;
        this.stats.v1Writes++;

        // 检查一致性
        this._checkConsistency(turnKey);
      } catch (error) {
        console.error(`[UnifiedLedger] v1 写入失败: ${error.message}`);
      }
    } else if (!this.config.enablePersistent) {
      // 纯 v1 模式（默认）
      result = this.v1.observe(turnKey, data);
      this.stats.v1Writes++;
    }

    return result;
  }

  /**
   * 读取操作：根据配置优先级读取
   */
  query(turnKey) {
    let result = null;

    // 如果启用 v2 且用户配置优先 v2，先读 v2
    if (this.config.enablePersistent && this.config.preferV2) {
      try {
        const v2Result = this.v2.checkpoint(turnKey);
        if (v2Result) {
          this.stats.v2Reads++;
          return v2Result;
        }
      } catch (error) {
        console.warn(`[UnifiedLedger] v2 读取失败: ${error.message}`);
      }
    }

    // 降级到 v1（或者直接读 v1）
    try {
      result = this.v1.query(turnKey);
      if (result) this.stats.v1Reads++;
    } catch (error) {
      console.error(`[UnifiedLedger] v1 读取失败: ${error.message}`);
    }

    return result;
  }

  /**
   * 一致性检查（双写模式）
   */
  _checkConsistency(turnKey) {
    if (!this.config.dualWrite) return;

    try {
      const v1Data = this.v1.query(turnKey);
      const v2Data = this.v2.checkpoint(turnKey);

      // 简单的一致性检查：都存在 or 都不存在
      const v1Exists = v1Data !== null;
      const v2Exists = v2Data !== null;

      if (v1Exists !== v2Exists) {
        this.stats.conflicts++;
        console.warn(
          `[UnifiedLedger] 一致性冲突: ${turnKey}` +
            ` (v1=${v1Exists}, v2=${v2Exists})`
        );

        // 如果配置了自动修复，同步数据
        if (this.config.autoRepair) {
          if (v1Exists && !v2Exists) {
            // v1 有数据，v2 没有，同步到 v2
            this.v2.checkpoint(turnKey, v1Data);
          } else if (v2Exists && !v1Exists) {
            // v2 有数据，v1 没有，同步到 v1
            this.v1.observe(turnKey, v2Data);
          }
        }
      }
    } catch (error) {
      console.error(`[UnifiedLedger] 一致性检查失败: ${error.message}`);
    }
  }

  /**
   * 获取统计信息（用于监控）
   */
  getStats() {
    return {
      ...this.stats,
      conflictRate:
        this.stats.v1Writes > 0
          ? ((this.stats.conflicts / this.stats.v1Writes) * 100).toFixed(2)
          : "0",
    };
  }
}

export function createUnifiedLedger(v1, v2, config) {
  return new UnifiedTurnLedger(v1, v2, config);
}
```

#### 1.3 启动时迁移

```javascript
// src/turn-ledger-migration.js
/**
 * 进程启动时：检查内存中的旧数据，迁移到 SQLite
 */

export async function migrateV1ToV2(v1Ledger, v2Checkpointer, config = {}) {
  const { batchSize = 100, delayBetweenBatches = 100 } = config;

  console.log(`[Migration] 开始检查 v1 数据...`);

  // 从 v1 (Map) 中提取所有键
  const v1Keys = Array.from(v1Ledger._store.keys() || []); // v1 是个 Map
  if (v1Keys.length === 0) {
    console.log(`[Migration] v1 中没有数据，跳过迁移`);
    return { migrated: 0 };
  }

  console.log(`[Migration] 发现 ${v1Keys.length} 个旧数据，准备迁移...`);

  let migrated = 0;
  let failed = 0;

  // 分批迁移（避免内存爆炸）
  for (let i = 0; i < v1Keys.length; i += batchSize) {
    const batch = v1Keys.slice(i, i + batchSize);

    for (const key of batch) {
      try {
        const data = v1Ledger.query(key);
        if (data) {
          v2Checkpointer.checkpoint(key, {
            conversationKey: data.conversationKey,
            scope: data.scope,
            userText: data.userText,
            state: data.state,
            steps: data.steps,
          });
          migrated++;
        }
      } catch (error) {
        console.error(`[Migration] 迁移 ${key} 失败:`, error.message);
        failed++;
      }
    }

    // 分批延迟，避免锁竞争
    if (i + batchSize < v1Keys.length) {
      await new Promise((resolve) => setTimeout(resolve, delayBetweenBatches));
    }
  }

  console.log(
    `[Migration] 完成: ${migrated} 成功, ${failed} 失败`
  );

  return { migrated, failed };
}
```

---

### 阶段 2: 灰度升级

#### 2.1 路由策略

```javascript
// src/turn-ledger-router.js
/**
 * 根据用户 ID 灰度路由到不同的实现
 */

export class GradualReleaseRouter {
  constructor(config = {}) {
    this.v1Ledger = config.v1Ledger;
    this.v2Ledger = config.v2Ledger;
    this.rolloutPercentage = config.rolloutPercentage || 0;  // 0 = 0%, 100 = 100%
  }

  /**
   * 根据用户 ID 判断是否应该使用 v2
   */
  shouldUseV2(userId) {
    if (this.rolloutPercentage >= 100) {
      return true; // 100% 灰度
    }

    // 基于 userId hash 的一致性路由
    const hash = this._hash(userId);
    return hash < this.rolloutPercentage;
  }

  /**
   * 获取应该使用的 ledger
   */
  getLedger(userId) {
    return this.shouldUseV2(userId) ? this.v2Ledger : this.v1Ledger;
  }

  /**
   * 简单的哈希函数（确保同一用户总是路由到相同版本）
   */
  _hash(userId) {
    let hash = 0;
    for (let i = 0; i < userId.length; i++) {
      hash = (hash << 5) - hash + userId.charCodeAt(i);
      hash = hash & hash; // Convert to 32bit integer
    }
    return Math.abs(hash) % 100;
  }

  /**
   * 更新灰度百分比
   */
  setRolloutPercentage(percentage) {
    if (percentage < 0 || percentage > 100) {
      throw new Error("百分比必须在 0-100 之间");
    }
    console.log(
      `[GradualRelease] 灰度百分比从 ${this.rolloutPercentage}% 更新到 ${percentage}%`
    );
    this.rolloutPercentage = percentage;
  }
}
```

#### 2.2 监控指标

```javascript
// src/migration-monitoring.js
/**
 * 监控升级质量
 */

import prometheus from "prom-client";

export const migrationMetrics = {
  // 计数器：v1 vs v2 使用量
  ledgerUsageV1: new prometheus.Counter({
    name: "wb_migration_ledger_v1_total",
    help: "v1 ledger 使用次数",
    labelNames: ["operation"],
  }),

  ledgerUsageV2: new prometheus.Counter({
    name: "wb_migration_ledger_v2_total",
    help: "v2 ledger 使用次数",
    labelNames: ["operation"],
  }),

  // 错误率
  v2ErrorRate: new prometheus.Gauge({
    name: "wb_migration_v2_error_rate",
    help: "v2 操作错误率",
  }),

  // 一致性冲突
  consistencyConflicts: new prometheus.Counter({
    name: "wb_migration_consistency_conflicts_total",
    help: "v1/v2 一致性冲突总数",
  }),

  // 灰度进度
  rolloutPercentage: new prometheus.Gauge({
    name: "wb_migration_rollout_percentage",
    help: "当前灰度百分比",
  }),
};

export function recordV1Usage(operation) {
  migrationMetrics.ledgerUsageV1.inc({ operation });
}

export function recordV2Usage(operation) {
  migrationMetrics.ledgerUsageV2.inc({ operation });
}

export function recordV2Error() {
  migrationMetrics.v2ErrorRate.set(
    Math.random() * 100  // TODO: 实际计算
  );
}

export function setRolloutPercentage(percentage) {
  migrationMetrics.rolloutPercentage.set(percentage);
}
```

---

### 阶段 3: 完全迁移

#### 3.1 只读模式

```javascript
// src/turn-ledger-readonly.js
/**
 * v1 转为只读模式（不再写入，只读旧数据）
 */

export class ReadOnlyV1Ledger {
  constructor(v1Ledger) {
    this.v1 = v1Ledger;
    this.writeAttempts = 0;
  }

  /**
   * 读取允许
   */
  query(turnKey) {
    return this.v1.query(turnKey);
  }

  /**
   * 写入拦截
   */
  observe(turnKey, data) {
    this.writeAttempts++;
    console.warn(
      `[ReadOnlyV1] 尝试写入已被禁用的 v1 (${this.writeAttempts} 次)`
    );

    // 仅记录警告，不抛异常（防止服务崩溃）
    if (this.writeAttempts > 100) {
      // 记录到外部监控系统
      console.error(`[ReadOnlyV1] 写入尝试超过 100 次，可能有代码路径还在使用 v1`);
    }

    // 返回 null 或抛异常？—— 返回 null，让调用方处理
    return null;
  }

  /**
   * 获取统计
   */
  getStats() {
    return { writeAttempts: this.writeAttempts };
  }
}
```

#### 3.2 数据归档

```javascript
// src/turn-ledger-archive.js
/**
 * 将 SQLite 中的旧数据归档到 S3/本地
 */

export async function archiveOldData(db, options = {}) {
  const {
    keepDays = 30,
    batchSize = 1000,
    archivePath = "./archive",
  } = options;

  const cutoffDate = new Date(Date.now() - keepDays * 86400000);

  console.log(
    `[Archive] 准备归档 ${cutoffDate} 之前的数据...`
  );

  // 1. 查询旧数据
  const oldRecords = db
    .prepare(
      `
    SELECT * FROM turn_checkpoint
    WHERE accessed_at < ?
    AND state = 'final'
    ORDER BY accessed_at ASC
    LIMIT ?
  `
    )
    .all(cutoffDate, batchSize);

  if (oldRecords.length === 0) {
    console.log(`[Archive] 没有需要归档的数据`);
    return { archived: 0 };
  }

  // 2. 写入归档文件
  const archiveFile = path.join(
    archivePath,
    `archive-${Date.now()}.jsonl`
  );

  for (const record of oldRecords) {
    fs.appendFileSync(archiveFile, JSON.stringify(record) + "\n");
  }

  // 3. 删除原数据
  const ids = oldRecords.map((r) => r.id);
  db.prepare(
    `
    DELETE FROM turn_checkpoint WHERE id IN (${ids.map(() => "?").join(",")})
  `
  ).run(...ids);

  // 4. VACUUM 收缩数据库
  db.exec("VACUUM");

  console.log(
    `[Archive] 归档完成: ${oldRecords.length} 条记录 → ${archiveFile}`
  );

  return { archived: oldRecords.length, archiveFile };
}
```

---

## 三、回滚计划

### 快速回滚（发现 bug 时）

```javascript
// src/turn-ledger-rollback.js
/**
 * 快速回滚到 v1（无需修复 v2）
 */

export class RollbackManager {
  constructor(config = {}) {
    this.v1Ledger = config.v1Ledger;
    this.v2Ledger = config.v2Ledger;
    this.rollbackThreshold = config.rollbackThreshold || 0.05; // 5% 错误率
    this.errorCount = 0;
    this.totalCount = 0;
  }

  /**
   * 记录 v2 操作
   */
  recordV2Operation(success) {
    this.totalCount++;
    if (!success) {
      this.errorCount++;
    }

    const errorRate = this.errorCount / this.totalCount;
    if (errorRate > this.rollbackThreshold) {
      console.error(
        `[Rollback] v2 错误率过高 (${(errorRate * 100).toFixed(2)}%), ` +
        `触发自动回滚`
      );
      return this.triggerRollback();
    }

    return { autoRollback: false };
  }

  /**
   * 触发回滚
   */
  triggerRollback() {
    console.error(`[Rollback] 切换到 v1-only 模式`);

    // 1. 通知所有已连接的客户端
    // ... broadcastRollback()

    // 2. 禁用 v2 写入（但不删除 SQLite 数据）
    // ... 通过 feature flag 禁用

    // 3. 恢复 v1 写入
    // ... 重新启用 v1 Map

    return { autoRollback: true, reason: "high_error_rate" };
  }

  /**
   * 手动触发回滚（通过 API）
   */
  manualRollback(reason) {
    console.warn(`[Rollback] 手动回滚: ${reason}`);
    return this.triggerRollback();
  }
}
```

### 恢复（回滚后修复 v2）

```
1. 保留 SQLite 数据（不删除）
2. 在测试环境重现问题
3. 修复 bug
4. 验证修复（单元测试 + 集成测试）
5. 重新灰度升级（从 0% 开始）
```

---

## 四、客户端适配

### HTML 注释向下兼容（3 个月）

```javascript
// src/api-responses-v2.js
/**
 * 临时兼容层：支持旧的 HTML 注释 <!--wb-turn {...}-->
 *
 * 时间表：
 * - 现在至 2026-03-06：支持（发出 deprecation warning）
 * - 2026-03-06 至 2026-06-06：废弃（仍支持但无警告）
 * - 2026-06-06 以后：移除
 */

export function extractControlState(text) {
  const htmlCommentMatch = text.match(/<!--wb-turn\s*({.*?})\s*-->/);

  if (htmlCommentMatch) {
    console.warn(
      `[Deprecation] HTML 注释 <!--wb-turn {...}--> 已废弃。` +
      `请升级到使用结构化工具 __wb_yield_choice 和 __wb_report_done。` +
      `支持截止时间: 2026-06-06`
    );

    // 临时支持：解析旧格式
    try {
      return JSON.parse(htmlCommentMatch[1]);
    } catch (error) {
      console.error(`[ParseError] 无法解析旧格式:`, error);
      return null;
    }
  }

  // 新格式：从工具调用中提取
  return null;
}
```

### API 文档更新

````markdown
## 升级指南

### 旧 API（废弃）

```
<!--wb-turn {"state":"wait", "options":["A","B"]}-->
```

### 新 API（推荐）

```
<tool_call>__wb_yield_choice(
  choice_id="...",
  options=["A", "B"],
  actions={"A": {...}, "B": {...}}
)</tool_call>
```

**时间表**：
- 2026-03-06 前：两种方式都支持
- 2026-03-06-06-06：仅新方式支持
- 2026-06-06 后：移除旧支持
````

---

## 五、关键检查清单

### 阶段 1 检查

- [ ] 功能开关正常工作（灯火通明）
- [ ] 双写一致性：v1 和 v2 数据不偏离
- [ ] 迁移脚本：启动时成功迁移旧数据
- [ ] 降级路径：v2 失败时正确降级到 v1
- [ ] 监控：关键指标正确上报

### 阶段 2 检查

- [ ] 灰度路由：10% 用户正确路由到 v2
- [ ] 错误率：v2 错误率 < v1
- [ ] 性能：v2 延迟 < 50ms（P99）
- [ ] 自动回滚：触发机制正确
- [ ] 日志：有足够的诊断信息

### 阶段 3 检查

- [ ] 100% 灰度：所有用户迁移到 v2
- [ ] v1 只读：无新写入到 v1
- [ ] 数据归档：旧数据成功归档
- [ ] 文档：所有引用 v1 的文档已更新

### 阶段 4 检查

- [ ] 淘汰通知：发布到所有客户端
- [ ] HTML 注释移除：代码中不再支持
- [ ] 仅 SQLite：所有存储路径指向 SQLite
- [ ] 清理：移除所有 v1 代码（或归档）

---

## 六、风险与缓解

| 风险 | 影响 | 缓解 |
|:---|:---:|:---|
| 数据不一致 | 用户卡住 | 双写验证 + 自动修复 |
| v2 性能差 | 用户体验下降 | 灰度 + 自动回滚 |
| 旧客户端中断 | 功能不可用 | 向下兼容 3 个月 |
| SQLite 损坏 | 全量故障 | 备份 + WAL 日志 |

---

## 七、成功标志

✅ **完成迁移时**：
- 100% 用户使用 v2
- 0 数据丢失
- 性能与 v1 持平或更好
- 文档完整更新
- 至少 1 周无故障运行

</details>
