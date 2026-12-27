import { createHash } from 'node:crypto';
import { parentPort, workerData } from 'node:worker_threads';
import { DatabaseSync } from 'node:sqlite';

function delay(milliseconds) {
  if (!milliseconds || milliseconds <= 0) return;
  const until = Date.now() + milliseconds;
  while (Date.now() < until) {
    // Test-only synchronous preemption probe.
  }
}

/** 真睡眠：忙等会在这 10–40ms 里白烧一个核，争用时更该让出 CPU。 */
function sleepSync(milliseconds) {
  const ms = Math.trunc(Number(milliseconds) || 0);
  if (ms <= 0) return;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * 锁争用的重试节奏（毫秒）：3 次重试、指数退避，退避总量 70ms。
 *
 * 为什么必须有：`PRAGMA journal_mode = WAL` 不走 busy_timeout（本机实测，两个连接
 * 同时打开一个新库 6/6 直接返回 SQLITE_BUSY），迁移事务的 BEGIN IMMEDIATE 也可能
 * 等满 busy_timeout。争用是瞬时的——实测 18ms 后必成功——但没有重试，一次同刻启动
 * 就把迁移判成永久失败，两个 store 指向同一个新库时必有一方起不来。
 *
 * 为什么必须有上限：无限重试会把故障藏进延迟里，「这次到底写没写进去」就永远等不到
 * 答案，而 S3b 的恢复判定完全依赖这个答案。第三个上界是总预算（见 retryBudgetMs）。
 */
const BUSY_RETRY_DELAYS = [10, 20, 40];

/**
 * 只认 SQLITE_BUSY(5) / "database is locked"。
 * 外键检查失败、DDL 冲突这类结构性错误重试多少次结果都一样，把它们当可重试只会把
 * 硬错误伪装成慢操作。
 */
function isBusyError(error) {
  if (Number(error?.errcode) === 5) return true;
  const message = typeof error?.message === 'string' ? error.message : '';
  return /database is locked|database table is locked/i.test(message);
}

/** 重试总预算以主线程写超时为上界：拖过它，主线程只会看到 ETIMEDOUT，errcode 也就丢了。 */
function retryBudgetMs() {
  const configured = Number(workerData.writeTimeoutMs) || Number(workerData.busyTimeoutMs);
  return configured > 0 ? configured : 2000;
}

function withBusyRetry(action) {
  const budgetMs = retryBudgetMs();
  const startedAt = Date.now();
  let attempt = 0;
  for (;;) {
    attempt += 1;
    try {
      return action();
    } catch (error) {
      const pause = BUSY_RETRY_DELAYS[attempt - 1];
      // 预算判断把「等满 busy_timeout 的那一次」也挡在重试之外：2000ms 的等待
      // 乘上重试次数就是「重试把一次迁移拖过写超时」的全部来源。
      const retryable = isBusyError(error)
        && pause !== undefined
        && Date.now() - startedAt + pause <= budgetMs;
      if (!retryable) {
        // attempts 只出现在错误上：它把「没重试」与「重试耗尽」变成可断言的事实，
        // 计时器证明不了这一点——10ms 的差别在真实盘上是噪声。
        try {
          error.attempts = attempt;
        } catch {
          // 冻结对象改不了属性就算了：attempts 是证据，不是控制流。
        }
        throw error;
      }
      sleepSync(pause);
    }
  }
}

/**
 * 启动预热的锁争用预算（毫秒）。
 *
 * 为什么必须与请求路径分开：请求路径被主线程的 writeTimeoutMs 卡着，多等只会把一次
 * 可判定的失败换成一次 ETIMEDOUT（errcode 也跟着丢）；启动时没有请求在等，
 * 多等几百毫秒远好过整个 Worker 起不来。取 max(busyTimeoutMs, 5000)：调用方显式把
 * busy_timeout 配得更长时沿用它，否则至少给 5s——实测两个新库同刻首启时，WAL 切换
 * 的 BUSY 会超过旧的 70ms 重试窗口。
 */
const STARTUP_BUSY_RETRY_MIN_MS = 5000;

/**
 * 启动退避表：指数增长、封顶 500ms，并叠加抖动。
 *
 * 抖动是必要的：两个 store 用同一张固定退避表会在同一毫秒再次撞车，退避就退成同步；
 * 封顶是为了在 5s 内保留足够多次重试，而不是把预算耗在一次长睡里。
 */
const STARTUP_RETRY_DELAYS = [25, 50, 100, 200, 400, 500];

function startupRetryBudgetMs() {
  const configured = Number(workerData.startupBusyRetryMs);
  if (configured > 0) return configured;
  const busyTimeout = Number(workerData.busyTimeoutMs);
  return Math.max(busyTimeout > 0 ? busyTimeout : 2000, STARTUP_BUSY_RETRY_MIN_MS);
}

/** 0.5x–1.5x 抖动：同刻启动的两个进程不再按同一节奏重试。 */
function jitteredDelay(baseMs) {
  return Math.max(1, Math.round(baseMs * (0.5 + Math.random())));
}

/**
 * 只给 openDatabase 用的有界重试。
 *
 * 与 withBusyRetry 的区别只有预算与退避：这里总预算至少 5s，且永远有上限——
 * 预算耗尽后照旧把 errcode 5 与 attempts 交回去，绝不把「打不开库」藏进无限重试。
 * 单次 action 自己最长会耗掉一个 busy_timeout，所以总时长是「预算 + 最后一次
 * busy_timeout」的有界量，不会随重试次数增长。
 */
function withStartupBusyRetry(action) {
  const budgetMs = startupRetryBudgetMs();
  const startedAt = Date.now();
  let attempt = 0;
  for (;;) {
    attempt += 1;
    try {
      return action();
    } catch (error) {
      const base = STARTUP_RETRY_DELAYS[Math.min(attempt - 1, STARTUP_RETRY_DELAYS.length - 1)];
      const pause = jitteredDelay(base);
      const retryable = isBusyError(error) && Date.now() - startedAt + pause <= budgetMs;
      if (!retryable) {
        try {
          error.attempts = attempt;
        } catch {
          // 冻结对象改不了属性就算了：attempts 是证据，不是控制流。
        }
        throw error;
      }
      sleepSync(pause);
    }
  }
}

function prune(database, { cutoff, maxRecords, maxBytes }) {
  database.prepare('DELETE FROM responses WHERE created_at < ?').run(cutoff);
  database.prepare(`
    DELETE FROM responses
    WHERE id IN (
      SELECT id FROM responses
      ORDER BY created_at ASC, rowid ASC
      LIMIT MAX(0, (SELECT COUNT(*) FROM responses) - ?)
    )
  `).run(maxRecords);
  let total = database.prepare('SELECT COALESCE(SUM(bytes), 0) AS n FROM responses').get().n;
  if (total <= maxBytes) return;
  const rows = database.prepare(
    'SELECT id, bytes FROM responses ORDER BY created_at ASC, rowid ASC',
  ).all();
  const remove = database.prepare('DELETE FROM responses WHERE id = ?');
  for (const row of rows) {
    remove.run(row.id);
    total -= row.bytes;
    if (total <= maxBytes) break;
  }
}

/**
 * 回合台账的迁移目标版本。改结构时只能「追加一步」，不许改写既有步骤，
 * 否则已经升到旧版本的库不会再走一遍，新旧库结构就会分叉。
 */
const TURN_SCHEMA_VERSION = 5;

/**
 * 分步 DDL。
 *
 * 为什么「版本化」和「每次重放」同时存在：原稿的实测缺陷是第二次执行同一段 DDL
 * 报 `index idx_conversation_key already exists`——索引没写 IF NOT EXISTS，
 * 于是「初始化」只能成功一次。这里改为：
 *   - 整个迁移（版本判断 + 每一步的语句 + 台账）放进**一个** BEGIN IMMEDIATE 事务；
 *   - 每个步骤每次 migrate 都重放，靠语句自身的 IF NOT EXISTS 保持幂等。
 * 两个理由：
 *   1. 版本台账记的是「哪一步做过」，不是「现在这张表一定对」。崩溃、旧代码路径、
 *      手工改库都可能留下一个台账说没事、结构却不全的库；重放才能收敛。
 *   2. 重放是幂等的唯一真凭据：只要有人写了裸 CREATE，第二次 migrate 立刻红。
 * 版本只增不减：台账用 INSERT OR IGNORE 写，重复重放不产生新行，max(version) 单调。
 *
 * 时间戳一律用 INTEGER 毫秒（方案 §3.3 的清单要求，「时间统一毫秒整数」）：
 * DATETIME 列在 node:sqlite 里绑定 `new Date()` 会直接失败，整数毫秒可以直接比较。
 */
const MIGRATIONS = [{
  version: 1,
  name: 'turn-conversation-and-checkpoint',
  statements: [`
    /*
     * 会话单独立表，是选择点与回合的共同父级。
     * 原稿把 conversation_choice.conversation_key 指向 turn_checkpoint(conversation_key)，
     * 而那一列既不是主键也不唯一，SQLite 因此拒绝一切引用该表的语句
     * （foreign key mismatch - conversation_choice referencing turn_checkpoint）；
     * 换成「会话表 + 主键」后，外键才有一个真实存在的唯一键可指。
     */
    CREATE TABLE IF NOT EXISTS turn_conversation (
      conversation_key TEXT PRIMARY KEY,
      session_scope TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )
  `, `
    CREATE TABLE IF NOT EXISTS turn_checkpoint (
      id TEXT PRIMARY KEY,
      conversation_key TEXT NOT NULL,
      session_scope TEXT NOT NULL,
      user_text TEXT,
      first_user_text TEXT,
      state TEXT CHECK (state IN ('working', 'wait', 'final')),
      steps TEXT,
      pending_choice TEXT,
      input_item_count INTEGER NOT NULL DEFAULT 0,
      completed_step_ids TEXT NOT NULL DEFAULT '[]',
      no_progress_budget_used INTEGER NOT NULL DEFAULT 0,
      dispatched_sigs TEXT NOT NULL DEFAULT '[]',
      choice_gate_budget_used INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      accessed_at INTEGER NOT NULL,
      FOREIGN KEY (conversation_key) REFERENCES turn_conversation(conversation_key)
        ON DELETE CASCADE
    )
  `, `
    CREATE TABLE IF NOT EXISTS conversation_choice (
      conversation_key TEXT PRIMARY KEY,
      choice_id TEXT,
      options TEXT,
      confirmed TEXT,
      shown_message TEXT,
      created_at INTEGER NOT NULL,
      expires_at INTEGER,
      FOREIGN KEY (conversation_key) REFERENCES turn_conversation(conversation_key)
        ON DELETE CASCADE
    )
  `, `
    CREATE INDEX IF NOT EXISTS idx_turn_checkpoint_conversation
      ON turn_checkpoint(conversation_key)
  `, `
    CREATE INDEX IF NOT EXISTS idx_turn_checkpoint_session
      ON turn_checkpoint(session_scope)
  `, `
    CREATE INDEX IF NOT EXISTS idx_turn_conversation_updated
      ON turn_conversation(updated_at)
  `, `
    CREATE INDEX IF NOT EXISTS idx_conversation_choice_expires
      ON conversation_choice(expires_at)
  `],
}, {
  version: 2,
  name: 'response-binding-audit-lock',
  statements: [`
    CREATE TABLE IF NOT EXISTS response_binding (
      response_id TEXT PRIMARY KEY,
      turn_key TEXT NOT NULL,
      conversation_key TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      FOREIGN KEY (turn_key) REFERENCES turn_checkpoint(id) ON DELETE CASCADE
    )
  `, `
    /*
     * 审计流水故意不建外键。
     * 它是 append-only 的诊断流水，键是**会话**而不是回合——原稿把调用方传的
     * conversationKey 写进指向 turn_checkpoint.id 的列，这正是 mismatch 的来源。
     * 更重要的是：外键指向会被 TTL 清理的业务行，会逼出「要么删掉历史、要么挡住清理」
     * 的两难。所以这里只留普通索引，裁剪按它自己的时间窗走。
     */
    CREATE TABLE IF NOT EXISTS turn_audit_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      conversation_key TEXT NOT NULL,
      event_type TEXT NOT NULL,
      event_data TEXT,
      at INTEGER NOT NULL
    )
  `, `
    CREATE TABLE IF NOT EXISTS turn_lock (
      lock_key TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      acquired_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      CONSTRAINT valid_ttl CHECK (expires_at > acquired_at)
    )
  `, `
    CREATE INDEX IF NOT EXISTS idx_response_binding_turn
      ON response_binding(turn_key)
  `, `
    CREATE INDEX IF NOT EXISTS idx_response_binding_conversation
      ON response_binding(conversation_key)
  `, `
    CREATE INDEX IF NOT EXISTS idx_turn_audit_log_conversation_at
      ON turn_audit_log(conversation_key, at)
  `, `
    CREATE INDEX IF NOT EXISTS idx_turn_lock_expires
      ON turn_lock(expires_at)
  `],
}, {
  version: 3,
  name: 'turn-shadow-snapshot',
  /*
   * 影子快照表只由迁移创建：schema 只有一个来源。
   * P2a 曾把这段 DDL 放在第一次影子写入的路径上，于是「表在不在」取决于有没有写过
   * 影子——同一个库的结构会随运行历史漂移，排查时分不清「没写过」和「没这张表」。
   *
   * 故意不建外键：影子写入可能迟到，权威会话那时已经被 cleanup 删掉；带外键会让这种
   * 「影子迟到」变成写入失败、污染 failed 计数，也会把影子行卷进 cleanup 的先子后父顺序。
   * state 也不加 CHECK：影子投影只记录调用方声明的状态，写入被约束挡掉等于丢掉一次观测。
   */
  statements: [`
    CREATE TABLE IF NOT EXISTS turn_shadow_snapshot (
      turn_key TEXT PRIMARY KEY,
      conversation_key TEXT NOT NULL,
      version INTEGER NOT NULL,
      state TEXT NOT NULL,
      steps_digest TEXT NOT NULL,
      pending_choice_digest TEXT NOT NULL,
      no_progress_budget_used INTEGER NOT NULL DEFAULT 0,
      dispatched_sigs_digest TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    )
  `],
}, {
  version: 4,
  name: 'turn-reservation-and-checkpoint-version',
  /*
   * 权威预留要两样结构：一张「消费记录」表（唯一键就是幂等与互斥凭据）和一列父版本
   * （CAS 的对象，S3b 的「校验父版本」没有它无处可比）。
   *
   * 这里故意不建外键：turn_reservation 能指的只有 turn_checkpoint(id)，而清理按会话删
   * 检查点——级联会把消费记录卷进清理顺序，也可能在检查点已被裁掉时让一次合法预留写失败。
   * §6 S3a 要求消费标记「至少覆盖可重放窗口」、不得被静默提前淘汰；保留期还没定，
   * 所以这一轮不把它的生命周期交给级联（清理策略留待容量与重放窗口定案后再加）。
   */
  /*
   * 版本列不能用幂等 DDL 建：SQLite 没有 ADD COLUMN IF NOT EXISTS，而这个迁移每次
   * migrate 都会重放（重放才是幂等的凭据）。所以先由 ensure 判断再改，判断与修改
   * 同在保存点内，失败只回滚这一步。
   */
  ensure(database) {
    const columns = database.prepare('PRAGMA table_info(turn_checkpoint)').all()
      .map((row) => String(row.name));
    if (columns.includes('version')) return;
    database.exec(
      'ALTER TABLE turn_checkpoint ADD COLUMN version INTEGER NOT NULL DEFAULT 0',
    );
  },
  statements: [`
    CREATE TABLE IF NOT EXISTS turn_reservation (
      operation_id TEXT PRIMARY KEY,
      turn_key TEXT NOT NULL,
      choice_id TEXT NOT NULL,
      slot TEXT NOT NULL,
      version INTEGER NOT NULL,
      delivery_state TEXT NOT NULL CHECK (delivery_state IN ('reserved','delivered','unknown')),
      at INTEGER NOT NULL
    )
  `, `
    /*
     * 共享确认槽只能被消费一次：这条唯一索引是互斥的**唯一**实现。
     * 应用层的「先查再插」在两条连接上都会各自读到「还没有」，只有唯一索引能让
     * 第二条写入失败——所以验收 9(b) 去掉它，第二次预留就必然变成成功。
     */
    CREATE UNIQUE INDEX IF NOT EXISTS idx_turn_reservation_slot
      ON turn_reservation(turn_key, choice_id, slot)
  `, `
    CREATE INDEX IF NOT EXISTS idx_turn_reservation_turn
      ON turn_reservation(turn_key)
  `],
}, {
  version: 5,
  name: 'turn-checkpoint-status-and-binding-scope',
  /*
   * 两张表各自缺一个写入方需要的结构：
   *
   * 1. turn_checkpoint.state 的 CHECK 是旧词表 ('working','wait','final')，而
   *    TurnState.status 是 'working'|'waiting'|'done'|'blocked'——blocked 无家可归，
   *    直接写会被 CHECK 拒绝。所以加 turn_status 存精确值（带同词表 CHECK）；
   *    state 继续按旧词表写，只为兼容旧读方，新代码只读 turn_status。
   * 2. response_binding 缺 scope / parent_id / parent_version：S1a 的内存绑定记录
   *    有这三个字段，不补就搬不过来。
   *
   * ALTER TABLE ADD COLUMN 没有 IF NOT EXISTS，而 migrate 每次都会重放（重放才是
   * 幂等的凭据），所以由 ensure 先查 PRAGMA table_info 再改；判断与修改同在一个
   * 保存点内，失败只回滚这一步。
   */
  ensure(database) {
    const checkpointColumns = database.prepare('PRAGMA table_info(turn_checkpoint)').all()
      .map((row) => String(row.name));
    if (!checkpointColumns.includes('turn_status')) {
      // 老行的这个事实确实未知：留 NULL 表示「迁移前没有记录」，不编一个默认状态。
      database.exec(`
        ALTER TABLE turn_checkpoint ADD COLUMN turn_status TEXT
          CHECK (turn_status IN ('working', 'waiting', 'done', 'blocked'))
      `);
    }
    const bindingColumns = database.prepare('PRAGMA table_info(response_binding)').all()
      .map((row) => String(row.name));
    if (!bindingColumns.includes('scope')) {
      // 老绑定没有会话范围，空串就是 S1a 里「调用方没给会话身份」的同一口径。
      database.exec("ALTER TABLE response_binding ADD COLUMN scope TEXT NOT NULL DEFAULT ''");
    }
    if (!bindingColumns.includes('parent_id')) {
      database.exec('ALTER TABLE response_binding ADD COLUMN parent_id TEXT');
    }
    if (!bindingColumns.includes('parent_version')) {
      database.exec('ALTER TABLE response_binding ADD COLUMN parent_version INTEGER');
    }
  },
  statements: [`
    CREATE INDEX IF NOT EXISTS idx_response_binding_scope
      ON response_binding(scope)
  `],
}];

function sqlError(message, code) {
  return Object.assign(new Error(message), { code });
}

function readSchemaVersion(database) {
  const row = database.prepare(
    'SELECT COALESCE(MAX(version), 0) AS version FROM schema_migrations',
  ).get();
  return Number(row?.version) || 0;
}

/** 迁移失败时也要能报出「已经到第几版」；台账表本身可能都还没建起来。 */
function safeReadSchemaVersion(database) {
  try {
    return readSchemaVersion(database);
  } catch {
    return 0;
  }
}

function foreignKeysEnabled(database) {
  return Number(database.prepare('PRAGMA foreign_keys').get()?.foreign_keys) === 1;
}

/**
 * 外键是否真的成立只能问 SQLite 自己。
 * `PRAGMA foreign_keys` 是连接级开关且默认关闭——不显式打开，DDL 里的 REFERENCES
 * 只是摆设；所以启动时既打开它，又在建完之后跑一次 foreign_key_check 自证。
 */
function foreignKeyViolations(database) {
  return database.prepare('PRAGMA foreign_key_check').all().map((row) => ({
    table: String(row.table),
    rowid: Number(row.rowid),
    parent: String(row.parent),
    fkid: Number(row.fkid),
  }));
}

function assertForeignKeysClean(database) {
  const violations = foreignKeyViolations(database);
  if (!violations.length) return violations;
  const tables = [...new Set(violations.map((item) => item.table))].join(', ');
  throw sqlError(
    `foreign key check failed: ${violations.length} orphan row(s) in ${tables}`,
    'SQLITE_FOREIGN_KEY_CHECK',
  );
}

/**
 * 迁移串行化：版本判断、DDL、台账写入都在**同一个** BEGIN IMMEDIATE 里。
 *
 * 为什么不是每步一个事务：那样两个连接都能在对方提交前各自读到旧版本，于是都去跑
 * 同一段 DDL，后到者在真实盘上直接撞 SQLITE_BUSY——P3 实测两个 store 指向同一个新库
 * 同时 migrate() 5/5 失败（tmpfs 上几乎不排队，所以既有用例没抓到）。改成单事务后，
 * 后到者拿到写锁时读到的已经是前者提交的版本。
 *
 * 为什么拿到写锁之后才读版本：锁外读到的只是「读的那一刻」。真正的判据必须在写锁内
 * 成立，否则「读到旧版本」与「写好了」之间还有一整段可以输掉的窗口。
 *
 * 已记录版本的步骤仍然重放（语句全部带 IF NOT EXISTS，幂等）：台账记的是「哪一步做过」，
 * 不是「现在这张表一定对」，崩溃/手工改库都可能留下「台账说没事、结构却不全」的库，
 * 重放是幂等收敛的唯一真凭据。并发安全来自那把写锁，不是来自跳过。
 *
 * 为什么每一步还要 SAVEPOINT：外层事务是**一把锁**，不是**一个原子单元**。某一步失败时
 * 必须只回滚这一步——把已经跑完的步骤一起回滚掉，等于让「迁移做到一半失败」的库退回空库，
 * 那是既有行为（中途失败留下旧版本 + 可用结构）的倒退。保存点回滚不释放外层写锁，
 * 所以并发串行化与「失败只丢当前步」可以同时成立。
 */
function applyMigrations(database, { failForTestVersion = 0 } = {}) {
  database.exec('BEGIN IMMEDIATE');
  let failure = null;
  try {
    // 台账本身不属于任何业务步骤：它是机制，先建好才谈得上「记录做到第几步」。
    database.exec(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        applied_at INTEGER NOT NULL
      )
    `);
    const before = readSchemaVersion(database);
    if (before > TURN_SCHEMA_VERSION) {
      // 库比代码新：重放旧 DDL 看不出问题，但代码读不懂新结构，静默继续等于埋雷。
      throw sqlError(
        `schema version ${before} is newer than supported ${TURN_SCHEMA_VERSION}`,
        'SQLITE_SCHEMA_DOWNGRADE',
      );
    }
    const record = database.prepare(
      'INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (?, ?)',
    );
    const appliedAt = Date.now();
    const applied = [];
    for (const step of MIGRATIONS) {
      const savepoint = `migration_${step.version}`;
      database.exec(`SAVEPOINT ${savepoint}`);
      try {
        // 没有幂等 DDL 可用的结构（ALTER TABLE ADD COLUMN）只能由代码判断一次：
        // 判断与修改都在这一个保存点内，失败只回滚这一步。
        if (typeof step.ensure === 'function') step.ensure(database);
        for (const [index, statement] of step.statements.entries()) {
          database.exec(statement);
          // 测试注入点：复现「进程在这一步迁移的中途死掉」。该步的第一条语句已经执行、
          // 保存点还没释放，正好能验证回滚是否真的不留下半张表。
          if (failForTestVersion === step.version && index === 0) {
            throw sqlError(
              `injected migration failure at version ${step.version} (test only)`,
              'SQLITE_MIGRATION_INJECTED',
            );
          }
        }
        const { changes } = record.run(step.version, appliedAt);
        database.exec(`RELEASE ${savepoint}`);
        if (Number(changes) > 0) applied.push(step.version);
      } catch (error) {
        database.exec(`ROLLBACK TO ${savepoint}`);
        database.exec(`RELEASE ${savepoint}`);
        failure = error;
        break;
      }
    }
    const version = readSchemaVersion(database);
    database.exec('COMMIT');
    // 先把做完的步骤提交掉，再把失败交出去：调用方拿到的库停在「已完成的最高版本」，
    // 下一次 migrate 从那里往上补。
    if (failure) throw failure;
    return {
      version,
      target: TURN_SCHEMA_VERSION,
      applied,
      foreignKeysEnabled: foreignKeysEnabled(database),
    };
  } catch (error) {
    try {
      database.exec('ROLLBACK');
    } catch {
      // SQLite 可能已经自动回滚了失败的事务；上面的 COMMIT 也已生效。
    }
    throw error;
  }
}

/**
 * 迁移入口：重试只包在这里，且只对 SQLITE_BUSY 生效。
 * 外键检查放在同一个动作里是有意的——它失败是结构性错误（不可重试），
 * 但 attempts=1 会随错误一起回去，把「没重试」变成可断言的事实。
 */
function migrateOperation(database, options) {
  return withBusyRetry(() => {
    const result = applyMigrations(database, options);
    result.foreignKeyViolations = assertForeignKeysClean(database);
    return result;
  });
}

/**
 * 会话清理必须「先子后父」。
 * 原稿把三条 DELETE 塞进同一个 try，第一条（conversation_choice）就因外键指向错误的
 * 列报 mismatch，后面两条永不执行——TTL 清理整体失效。这里显式按
 * conversation_choice / response_binding → turn_checkpoint → turn_conversation 删除，
 * 不依赖 ON DELETE CASCADE（cascade 只是兜底，顺序错了会先报错而不是悄悄删错）。
 * 审计流水没有外键，单独按自己的时间窗裁剪：会话被清理不该顺手抹掉诊断痕迹。
 */
function cleanupTurnTables(database, message) {
  const conversationKey = typeof message.conversationKey === 'string' && message.conversationKey
    ? message.conversationKey
    : null;
  const conversationCutoff = Number.isFinite(message.conversationCutoff)
    ? Number(message.conversationCutoff)
    : null;
  const now = Number.isFinite(message.now) ? Number(message.now) : Date.now();
  const auditCutoff = Number.isFinite(message.auditCutoff) ? Number(message.auditCutoff) : now;
  const lockCutoff = Number.isFinite(message.lockCutoff) ? Number(message.lockCutoff) : now;

  let keys = [];
  if (conversationKey) {
    keys = [conversationKey];
  } else if (conversationCutoff !== null) {
    keys = database.prepare(
      'SELECT conversation_key FROM turn_conversation WHERE updated_at < ?',
    ).all(conversationCutoff).map((row) => row.conversation_key);
  }

  const deleted = {
    conversationChoice: 0,
    responseBinding: 0,
    turnCheckpoint: 0,
    turnConversation: 0,
    turnAuditLog: 0,
    turnLock: 0,
  };
  database.exec('BEGIN IMMEDIATE');
  try {
    const choice = database.prepare('DELETE FROM conversation_choice WHERE conversation_key = ?');
    const binding = database.prepare('DELETE FROM response_binding WHERE conversation_key = ?');
    const checkpoint = database.prepare('DELETE FROM turn_checkpoint WHERE conversation_key = ?');
    const conversation = database.prepare('DELETE FROM turn_conversation WHERE conversation_key = ?');
    for (const key of keys) {
      deleted.conversationChoice += Number(choice.run(key).changes);
      deleted.responseBinding += Number(binding.run(key).changes);
      deleted.turnCheckpoint += Number(checkpoint.run(key).changes);
      deleted.turnConversation += Number(conversation.run(key).changes);
    }
    deleted.turnAuditLog += Number(
      database.prepare('DELETE FROM turn_audit_log WHERE at < ?').run(auditCutoff).changes,
    );
    deleted.turnLock += Number(
      database.prepare('DELETE FROM turn_lock WHERE expires_at <= ?').run(lockCutoff).changes,
    );
    database.exec('COMMIT');
  } catch (error) {
    try {
      database.exec('ROLLBACK');
    } catch {
      // 同上：失败的事务可能已经被 SQLite 回滚。
    }
    throw error;
  }
  return { conversations: keys.length, deleted };
}

/**
 * 影子投影写入（S3a 只写不读权威）。
 *
 * 版本单调：同一 turn_key 已有更高 version 时，低版本必须被拒。这条不是优化而是
 * S3b「父版本校验」的判据基础——存储层先立住「低版本覆盖不了高版本」，上层才谈得上
 * 用版本做竞争裁决。同版本允许覆盖，因为重放同一快照必须是幂等的。
 */
function shadowWriteSnapshot(database, message) {
  const snapshot = message.snapshot;
  if (!snapshot || typeof snapshot !== 'object') {
    throw sqlError('shadow snapshot is required', 'SQLITE_OPERATION');
  }
  const version = Number(snapshot.version);
  if (!Number.isFinite(version)) {
    throw sqlError('shadow snapshot version must be a number', 'SQLITE_OPERATION');
  }
  const row = {
    turnKey: String(snapshot.turnKey),
    conversationKey: String(snapshot.conversationKey ?? ''),
    version,
    state: String(snapshot.state ?? ''),
    stepsDigest: String(snapshot.stepsDigest ?? ''),
    pendingChoiceDigest: String(snapshot.pendingChoiceDigest ?? ''),
    noProgressBudgetUsed: Number(snapshot.noProgressBudgetUsed) || 0,
    dispatchedSigsDigest: String(snapshot.dispatchedSigsDigest ?? ''),
    updatedAt: Number.isFinite(Number(snapshot.updatedAt)) ? Number(snapshot.updatedAt) : Date.now(),
  };
  database.exec('BEGIN IMMEDIATE');
  try {
    const existing = database.prepare(
      'SELECT version FROM turn_shadow_snapshot WHERE turn_key = ?',
    ).get(row.turnKey);
    if (existing && Number(existing.version) > row.version) {
      database.exec('COMMIT');
      return { written: false, stale: true, version: Number(existing.version) };
    }
    database.prepare(`
      INSERT INTO turn_shadow_snapshot(
        turn_key, conversation_key, version, state, steps_digest,
        pending_choice_digest, no_progress_budget_used, dispatched_sigs_digest, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(turn_key) DO UPDATE SET
        conversation_key=excluded.conversation_key,
        version=excluded.version,
        state=excluded.state,
        steps_digest=excluded.steps_digest,
        pending_choice_digest=excluded.pending_choice_digest,
        no_progress_budget_used=excluded.no_progress_budget_used,
        dispatched_sigs_digest=excluded.dispatched_sigs_digest,
        updated_at=excluded.updated_at
    `).run(
      row.turnKey,
      row.conversationKey,
      row.version,
      row.state,
      row.stepsDigest,
      row.pendingChoiceDigest,
      row.noProgressBudgetUsed,
      row.dispatchedSigsDigest,
      row.updatedAt,
    );
    database.exec('COMMIT');
    return { written: true, stale: false, version: row.version };
  } catch (error) {
    try {
      database.exec('ROLLBACK');
    } catch {
      // 同 cleanup：失败的事务可能已经被 SQLite 回滚。
    }
    throw error;
  }
}

/**
 * 影子投影读回。
 *
 * 表由迁移建好，所以这里不再有「表不存在就跳过」的分支：那种分支会把「结构没迁移到」
 * 伪装成「这次没写过影子」，两种完全不同的故障读起来一模一样。
 */
function shadowReadSnapshot(database, message) {
  return database.prepare('SELECT * FROM turn_shadow_snapshot WHERE turn_key = ?')
    .get(String(message.turnKey)) || null;
}

/**
 * 交付状态三态：已预留未交付 / 已交付 / 结果未知。
 *
 * 为什么是一列状态机而不是两个布尔：两个布尔有四种组合，其中「已交付且未知」没有语义，
 * 却会被某一侧读成「大概交付了」——而 S3b 里把「未知」当「已交付」正是重发已发布动作的
 * 唯一入口。CHECK 让非法值连写都写不进来（绕过应用层也一样）。
 */
const RESERVATION_STATES = ['reserved', 'delivered', 'unknown'];

const RESERVATION_FIELDS = 'operation_id, turn_key, choice_id, slot, version, delivery_state, at';

function reservationRow(row) {
  if (!row) return null;
  return {
    operationId: row.operation_id,
    turnKey: row.turn_key,
    choiceId: row.choice_id,
    slot: row.slot,
    version: Number(row.version),
    deliveryState: row.delivery_state,
    at: Number(row.at),
  };
}

/**
 * 争用重试只包住「拿锁」这一件事。
 *
 * BEGIN 失败必然表示一条语句都没执行——这是唯一能证明「没写进去」的窗口，所以只在这里
 * 重试。拿到写锁之后事务里的读与写都在这把锁内，不会再有 BUSY 意义上的争用。重试用尽
 * 仍 BUSY 时保留 errcode 5 交回主进程：那正是「结果未知，按操作 ID 查证」的入口。
 */
function beginImmediate(database) {
  return withBusyRetry(() => database.exec('BEGIN IMMEDIATE'));
}

/**
 * 事务边界中断（§3.3「提交前 / 提交后」的存储侧版本，测试注入，默认 null）。
 *
 * 为什么必须真退出线程而不是抛错：抛错只会让父进程看到一条普通的写失败，而「进程死在
 * 提交点上」要证明的是两件不同的事——提交前死，库里没有半条（未提交事务由 SQLite 回滚）；
 * 提交后死，行已经在盘上，调用方却只能拿到 SQLITE_WORKER_EXIT（结果未知）。
 * 相位不匹配时这里只有一次字符串比较，生产路径不多做任何事。
 */
function interruptCommitAt(phase) {
  if (workerData.commitInterruptForTest !== phase) return;
  process.exit(1);
}

/**
 * 预留入参的归一化与校验（独立 API 与合并提交共用同一份判据）。
 */
function reservationInput(message) {
  const request = message.reservation || {};
  const input = {
    operationId: String(request.operationId ?? ''),
    turnKey: String(request.turnKey ?? ''),
    choiceId: String(request.choiceId ?? ''),
    slot: String(request.slot ?? ''),
    expectedVersion: Number(request.expectedVersion),
    at: Number.isFinite(Number(request.at)) ? Number(request.at) : Date.now(),
  };
  if (!input.operationId || !input.turnKey || !input.choiceId || !input.slot) {
    throw sqlError(
      'reservation requires operationId/turnKey/choiceId/slot',
      'SQLITE_RESERVATION_ARGUMENT',
    );
  }
  if (!Number.isInteger(input.expectedVersion) || input.expectedVersion < 0) {
    throw sqlError(
      'reservation expectedVersion must be a non-negative integer',
      'SQLITE_RESERVATION_ARGUMENT',
    );
  }
  return input;
}

/**
 * 失败事务的回滚。
 *
 * 回滚本身失败只可能是因为事务已经被 SQLite 自己回滚了（约束失败、进程被杀），
 * 再抛一次只会把「原本那次写失败」盖掉，所以这里只吞回滚错误。
 */
function rollbackQuietly(database) {
  try {
    database.exec('ROLLBACK');
  } catch {
    // 同既有各处：失败的事务可能已经被 SQLite 回滚。
  }
}

/**
 * 权威预留的落库部分（S3b 的安全内核）。四件事都在**调用方已经打开的事务**里：
 *   1. 按 operation_id 幂等短路（超时后重发同一个操作不得再 +1 版本）
 *   2. 校验父版本（父版本是「调用方看到的事实」的快照号）
 *   3. 写消费记录：该槽位是否已被消费由 (turn_key, choice_id, slot) 唯一索引裁决，
 *      不用「先查再插」（见下面插入点的注释）
 *   4. 回合版本 +1，并**断言两条语句的受影响行数都恰好 1**
 *
 * 为什么必须单事务：读到的版本与写下去的版本之间只要留下一个可输掉的窗口，两条连接
 * 就能各自读到旧版本、各自 +1，「两个连接只有恰好一个成功」当场失效。
 *
 * 为什么事务边界留给调用方：三个独立 API 各自开一个事务，合并提交（P9）把三步放进
 * 同一个事务——两条入口必须执行同一份「写下去」的代码。写成两份实现，分叉的迟早会是
 * 「受影响行数断言」和「槽位裁决」这两处，而那正是这个内核的全部判据。
 *
 * 为什么必须取受影响行数：SQLite 不会因为条件更新没命中而报错，它只是安静地改 0 行。
 * 把 0 行当成成功继续走，等于把一个已经输掉的竞争当成了成功的预留。
 */
function applyReservationWrite(database, input) {
  const replayed = reservationRow(database.prepare(
    `SELECT ${RESERVATION_FIELDS} FROM turn_reservation WHERE operation_id = ?`,
  ).get(input.operationId));
  if (replayed) {
    const sameOperation = replayed.turnKey === input.turnKey
      && replayed.choiceId === input.choiceId
      && replayed.slot === input.slot;
    if (!sameOperation) {
      // 同一个操作号带着另一组槽位回来：不是重发，是调用方把两个操作混成了一个号。
      // 当重放放行会告诉它「这个槽位已经预留」，而实际预留的是另一个槽位。
      return {
        ok: false,
        reason: 'operation_conflict',
        changed: 0,
        operationId: input.operationId,
        stored: replayed,
      };
    }
    return { ok: true, replayed: true, changed: 0, ...replayed };
  }

  const checkpoint = database.prepare('SELECT version FROM turn_checkpoint WHERE id = ?')
    .get(input.turnKey);
  if (!checkpoint) {
    // 没有回合行就没有父版本可比：这不是「版本冲突」，而是调用方在指一个不存在的回合。
    return {
      ok: false,
      reason: 'turn_missing',
      changed: 0,
      operationId: input.operationId,
      currentVersion: null,
    };
  }
  const currentVersion = Number(checkpoint.version) || 0;
  if (currentVersion !== input.expectedVersion) {
    return {
      ok: false,
      reason: 'version_conflict',
      changed: 0,
      operationId: input.operationId,
      currentVersion,
    };
  }

  const nextVersion = currentVersion + 1;
  /*
   * 互斥靠唯一索引，不靠「先查再插」：两条连接在同一刻都会读到「还没有这条记录」，
   * 先查再插只能把竞争从插入点挪到查询点，而唯一索引让第二条插入根本不可能成功。
   * 约束失败时按事实分案（同一个操作号 → 仍是重放；同槽已有别人 → slot_consumed），
   * 而不是把「插入失败」笼统当成冲突——那会把两种完全不同的结论混成一个。
   */
  let inserted;
  try {
    inserted = database.prepare(`
      INSERT INTO turn_reservation(${RESERVATION_FIELDS})
      VALUES (?, ?, ?, ?, ?, 'reserved', ?)
    `).run(
      input.operationId,
      input.turnKey,
      input.choiceId,
      input.slot,
      nextVersion,
      input.at,
    );
  } catch (error) {
    const isConstraint = Number(error?.errcode) === 19
      || /UNIQUE constraint failed|PRIMARY KEY/i.test(String(error?.message || ''));
    if (!isConstraint) throw error;
    const racedReplay = reservationRow(database.prepare(
      `SELECT ${RESERVATION_FIELDS} FROM turn_reservation WHERE operation_id = ?`,
    ).get(input.operationId));
    if (racedReplay) {
      return { ok: true, replayed: true, changed: 0, ...racedReplay };
    }
    const holder = database.prepare(
      'SELECT operation_id FROM turn_reservation WHERE turn_key = ? AND choice_id = ? AND slot = ?',
    ).get(input.turnKey, input.choiceId, input.slot);
    return {
      ok: false,
      reason: 'slot_consumed',
      changed: 0,
      // 口径按 S3b：这个字段回「已经有记录的那个操作号」，请求自己的号另放一个字段。
      operationId: holder ? String(holder.operation_id) : null,
      requestedOperationId: input.operationId,
      currentVersion,
    };
  }
  const updated = database.prepare(
    'UPDATE turn_checkpoint SET version = version + 1, updated_at = ? WHERE id = ? AND version = ?',
  ).run(input.at, input.turnKey, currentVersion);
  const changed = Number(updated.changes);
  if (Number(inserted.changes) !== 1 || changed !== 1) {
    // 0 行说明版本在锁内仍然变了（行被删、判据写错）；2 行说明有重复行。
    // 两者都不是成功：整段回滚报出来，别把一个没生效的预留交给发布路径。
    throw sqlError(
      `turn reservation changed ${changed} row(s) (insert ${Number(inserted.changes)}), expected 1`,
      'SQLITE_RESERVATION_ROWS',
    );
  }
  return {
    ok: true,
    replayed: false,
    changed,
    operationId: input.operationId,
    turnKey: input.turnKey,
    choiceId: input.choiceId,
    slot: input.slot,
    version: nextVersion,
    deliveryState: 'reserved',
    at: input.at,
  };
}

function reserveTurnSlot(database, message) {
  const input = reservationInput(message);
  beginImmediate(database);
  try {
    const result = applyReservationWrite(database, input);
    interruptCommitAt('before-commit');
    database.exec('COMMIT');
    interruptCommitAt('after-commit');
    return result;
  } catch (error) {
    rollbackQuietly(database);
    throw error;
  }
}

/**
 * 三次权威写的合并提交（P9）：一个 BEGIN IMMEDIATE，全成或全不成。
 *
 * 名字不含 publish 的理由见主进程 commitTurnAuthorization：它记录「已授权、尚未发布」，
 * 发布发生在这个事务之后。
 *
 * 三步顺序与三个独立 API 完全相同（a 检查点 → b 绑定 → c 预留），区别只在事务边界：
 * 分三次提交时，中途失败会留下 checkpoints=1 / bindings=0 / reservations=[] 这种
 * 部分状态（P8 磁盘失败实测），而 S3b 要求的正是「写入新版本和绑定后再允许发布」。
 *
 * 为什么重放判定排在 a 之前：第一次提交已经把版本推到 v+1，重放同一个 operationId 时
 * 第 a 步的版本单调判据会（正确地）把它判成 version_conflict——那条判据防的是「迟到的
 * 旧快照回退 CAS 对象」，防的不该是「同一个操作的重发」。所以幂等短路必须排在版本判据
 * 之前，这也是 reserveTurnSlot 自己的形状。事务原子性顺带保证了「预留行在 ⇒ 绑定与
 * 检查点同批在」，幂等短路因此只需要看预留行。
 *
 * 每一步被拒都显式 ROLLBACK：库里一条都不留，reason 交给调用方分流，不留部分状态。
 */
function commitTurnAuthorization(database, message) {
  // 入参校验在事务之外：参数非法不该先拿一次写锁。
  const checkpointRequest = checkpointInput(message);
  const bindingRequest = bindingInput(message);
  const reservationRequest = reservationInput(message);

  beginImmediate(database);
  try {
    const replayed = reservationRow(database.prepare(
      `SELECT ${RESERVATION_FIELDS} FROM turn_reservation WHERE operation_id = ?`,
    ).get(reservationRequest.operationId));
    if (replayed) {
      const sameOperation = replayed.turnKey === reservationRequest.turnKey
        && replayed.choiceId === reservationRequest.choiceId
        && replayed.slot === reservationRequest.slot;
      database.exec('COMMIT');
      if (!sameOperation) {
        return {
          ok: false,
          reason: 'operation_conflict',
          changed: 0,
          step: 'reservation',
          operationId: reservationRequest.operationId,
          stored: replayed,
        };
      }
      // 三步都没有重跑：重放不是「再写一遍」，它是「这一批早就成立」。
      return {
        ok: true,
        replayed: true,
        changed: 0,
        checkpoint: null,
        binding: null,
        reservation: { ok: true, replayed: true, changed: 0, ...replayed },
      };
    }

    const checkpoint = applyCheckpointWrite(database, checkpointRequest);
    if (checkpoint.ok !== true) {
      // a 步一行都没写，但仍然显式回滚：「被拒」与「已提交」必须在代码里可分辨，
      // 不能靠读者推理「反正没写进去」。
      database.exec('ROLLBACK');
      return { ok: false, reason: checkpoint.reason, changed: 0, step: 'checkpoint', checkpoint };
    }
    const binding = applyBindingWrite(database, bindingRequest);
    if (binding.ok !== true) {
      // a 步已经真的写进去了：不回滚就会留下「有检查点、没绑定」的部分状态。
      database.exec('ROLLBACK');
      return { ok: false, reason: binding.reason, changed: 0, step: 'binding', binding };
    }
    const reservation = applyReservationWrite(database, reservationRequest);
    if (reservation.ok !== true) {
      database.exec('ROLLBACK');
      return { ok: false, reason: reservation.reason, changed: 0, step: 'reservation', reservation };
    }

    interruptCommitAt('before-commit');
    database.exec('COMMIT');
    interruptCommitAt('after-commit');
    return {
      ok: true,
      replayed: false,
      // changed 的口径与 reserveTurnSlot 一致：被 +1 的那一行回合版本。
      changed: Number(reservation.changed),
      checkpoint,
      binding,
      reservation,
    };
  } catch (error) {
    rollbackQuietly(database);
    throw error;
  }
}

/**
 * 按操作 ID 查证。
 *
 * 查不到行 = absent（明确读到库、确实没有这条记录）；查询本身失败则抛给主进程，
 * 由它落成 unknown——「读不到」与「没有」必须是两个结论，否则一次磁盘故障就会被
 * 读成「确认没写进去」。
 */
function readReservationByOperation(database, message) {
  const operationId = String(message.operationId ?? '');
  if (!operationId) {
    throw sqlError('operation id is required', 'SQLITE_RESERVATION_ARGUMENT');
  }
  return reservationRow(database.prepare(
    `SELECT ${RESERVATION_FIELDS} FROM turn_reservation WHERE operation_id = ?`,
  ).get(operationId));
}

/** 回合的预留投影：版本 + 已消费槽位 + 待交付三态（取最新一条预留记录的状态）。 */
function readReservationState(database, message) {
  const turnKey = String(message.turnKey ?? '');
  if (!turnKey) throw sqlError('turn key is required', 'SQLITE_RESERVATION_ARGUMENT');
  const checkpoint = database.prepare('SELECT version FROM turn_checkpoint WHERE id = ?')
    .get(turnKey);
  const rows = database.prepare(
    `SELECT ${RESERVATION_FIELDS} FROM turn_reservation
     WHERE turn_key = ? ORDER BY at ASC, rowid ASC`,
  ).all(turnKey).map(reservationRow);
  const latest = rows.length ? rows[rows.length - 1] : null;
  return {
    turnKey,
    version: checkpoint ? Number(checkpoint.version) || 0 : null,
    consumed: rows.map((row) => ({
      choiceId: row.choiceId,
      slot: row.slot,
      operationId: row.operationId,
      at: row.at,
    })),
    pendingDelivery: latest
      ? {
        state: latest.deliveryState,
        operationId: latest.operationId,
        choiceId: latest.choiceId,
        slot: latest.slot,
      }
      : null,
  };
}

/**
 * 推进交付状态。
 *
 * 已交付是终态：把它改回「未知/已预留」会让上层把一个已经发出去的动作再发一次，
 * 所以这一侧直接拒绝，而不是让状态机在磁盘上倒退。
 */
function markReservationDelivery(database, message) {
  const operationId = String(message.operationId ?? '');
  const state = String(message.state ?? '');
  if (!operationId) {
    throw sqlError('operation id is required', 'SQLITE_RESERVATION_ARGUMENT');
  }
  if (!RESERVATION_STATES.includes(state)) {
    throw sqlError(
      `delivery state must be one of ${RESERVATION_STATES.join('/')}`,
      'SQLITE_RESERVATION_STATE',
    );
  }
  const current = reservationRow(database.prepare(
    `SELECT ${RESERVATION_FIELDS} FROM turn_reservation WHERE operation_id = ?`,
  ).get(operationId));
  if (!current) return { updated: 0, operationId, state, previous: null };
  if (current.deliveryState === 'delivered' && state !== 'delivered') {
    return {
      updated: 0,
      operationId,
      state: current.deliveryState,
      previous: current.deliveryState,
      refused: 'delivered_is_terminal',
    };
  }
  if (current.deliveryState === state) {
    return { updated: 0, operationId, state, previous: state };
  }
  const { changes } = database.prepare(
    'UPDATE turn_reservation SET delivery_state = ? WHERE operation_id = ?',
  ).run(state, operationId);
  return { updated: Number(changes), operationId, state, previous: current.deliveryState };
}

/**
 * 消费标记保留期清理。
 *
 * 只删终态（delivered / unknown）且早于窗口的行。reserved 行任何年龄都不许删：
 * 删掉一条没交付的预留，等于把这个确认槽重新打开，同一次授权就能被执行第二次——
 * 宁可永久阻塞，也不许重放。所以 WHERE 不是「按年龄淘汰」，而是「按年龄淘汰且
 * 状态证明该槽位已经走完」。
 *
 * reservedBlocked 是「已经老到该清、却因为是 reserved 而留下来的行数」：它把
 * 「库会永久留一条阻塞行」变成可观测事实，而不是让 remaining 看起来只是有点大。
 */
function cleanupReservations(database, message) {
  const now = Number(message?.now);
  const retentionMs = Number(message?.retentionMs);
  if (!Number.isInteger(now) || now < 0) {
    throw sqlError('reservation cleanup requires an integer now', 'SQLITE_RESERVATION_ARGUMENT');
  }
  if (!Number.isInteger(retentionMs) || retentionMs < 0) {
    throw sqlError(
      'reservation cleanup requires a non-negative integer retentionMs',
      'SQLITE_RESERVATION_ARGUMENT',
    );
  }
  const cutoff = now - retentionMs;
  // 整个短事务都走 withBusyRetry：清理是后台管理操作，主线程没有请求在等，
  // 但重试依然必须有界——非 BUSY 的结构性错误只试一次。
  return withBusyRetry(() => {
    database.exec('BEGIN IMMEDIATE');
    try {
      const { changes } = database.prepare(`
        DELETE FROM turn_reservation
        WHERE delivery_state IN ('delivered', 'unknown') AND at < ?
      `).run(cutoff);
      const remaining = Number(database.prepare(
        'SELECT COUNT(*) AS n FROM turn_reservation',
      ).get().n);
      const reservedBlocked = Number(database.prepare(
        "SELECT COUNT(*) AS n FROM turn_reservation WHERE delivery_state = 'reserved' AND at < ?",
      ).get(cutoff).n);
      database.exec('COMMIT');
      return { deleted: Number(changes), remaining, reservedBlocked };
    } catch (error) {
      try {
        database.exec('ROLLBACK');
      } catch {
        // SQLite 可能已经自动回滚了失败的事务。
      }
      throw error;
    }
  });
}

/**
 * 消费记录只读快照：三态计数 + 总数。
 *
 * 清理效果不能只看 deleted：delivered/unknown 被删掉后 remaining 应下降，而
 * reserved 永远留在 remaining 里——两个数字放在一起才能区分「清干净了」与
 * 「还有阻塞行」。
 */
function reservationStats(database) {
  const counts = { reserved: 0, delivered: 0, unknown: 0 };
  for (const row of database.prepare(
    'SELECT delivery_state, COUNT(*) AS n FROM turn_reservation GROUP BY delivery_state',
  ).all()) {
    if (Object.hasOwn(counts, row.delivery_state)) counts[row.delivery_state] = Number(row.n);
  }
  return {
    total: counts.reserved + counts.delivered + counts.unknown,
    reserved: counts.reserved,
    delivered: counts.delivered,
    unknown: counts.unknown,
  };
}

/**
 * 检查点与绑定的写入投影（P5）。
 *
 * 为什么不直接 JSON.stringify 入参：steps 里有 label（模型原文），wait 里有
 * userText / options（用户内容），dispatchedActions 是原始 callSignature——三样都
 * 属于正文、参数或动作身份，按 §6 S3a 不得进库。这里只保留结构字段与不可逆摘要：
 *   steps              -> [{ id, done }]
 *   wait               -> { choiceId, optionCount, since }
 *   dispatchedActions  -> 每条签名的 SHA-256 前缀（不能还原，也不能用于重放）
 */
function projectSteps(value) {
  if (!Array.isArray(value)) return [];
  return value.map((step) => ({
    id: String(step?.id ?? ''),
    done: step?.done === true,
  }));
}

function projectWait(value) {
  if (!value || typeof value !== 'object') return null;
  return {
    choiceId: String(value.choiceId ?? ''),
    optionCount: Array.isArray(value.options) ? value.options.length : 0,
    since: Number.isFinite(Number(value.since)) ? Number(value.since) : 0,
  };
}

function projectDispatchedActions(value) {
  const entries = value instanceof Set ? [...value] : (Array.isArray(value) ? value : []);
  return entries
    .map((entry) => createHash('sha256').update(String(entry)).digest('hex').slice(0, 16))
    .sort();
}

function parseJsonColumn(value, fallback) {
  if (typeof value !== 'string' || !value) return fallback;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

function bindingRow(row) {
  if (!row) return null;
  return {
    responseId: row.response_id,
    turnKey: row.turn_key,
    conversationKey: row.conversation_key,
    scope: String(row.scope ?? ''),
    parentId: row.parent_id ?? null,
    parentVersion: row.parent_version === null || row.parent_version === undefined
      ? null
      : Number(row.parent_version),
    boundAt: Number(row.created_at),
  };
}

const TURN_STATUSES = ['working', 'waiting', 'done', 'blocked'];
const LEGACY_STATES = ['working', 'wait', 'final'];

/**
 * 检查点入参的归一化（独立 API 与合并提交共用）。
 */
function checkpointInput(message) {
  const checkpoint = message.checkpoint || {};
  const input = {
    turnKey: String(checkpoint.turnKey ?? ''),
    conversationKey: String(checkpoint.conversationKey ?? ''),
    sessionScope: String(checkpoint.sessionScope ?? ''),
    status: String(checkpoint.status ?? ''),
    state: String(checkpoint.state ?? ''),
    version: Number(checkpoint.version),
    steps: JSON.stringify(projectSteps(checkpoint.steps)),
    wait: JSON.stringify(projectWait(checkpoint.wait)),
    dispatchedActions: JSON.stringify(projectDispatchedActions(checkpoint.dispatchedActions)),
    noProgress: Math.max(0, Math.trunc(Number(checkpoint.noProgress) || 0)),
    choiceGateBudgetUsed: Math.max(0, Math.trunc(Number(checkpoint.choiceGateBudgetUsed) || 0)),
    updatedAt: Number.isFinite(Number(checkpoint.updatedAt)) ? Number(checkpoint.updatedAt) : Date.now(),
  };
  if (!input.turnKey || !input.conversationKey) {
    throw sqlError('checkpoint requires turnKey/conversationKey', 'SQLITE_CHECKPOINT_ARGUMENT');
  }
  if (!Number.isInteger(input.version) || input.version < 0) {
    throw sqlError('checkpoint version must be a non-negative integer', 'SQLITE_CHECKPOINT_ARGUMENT');
  }
  if (!TURN_STATUSES.includes(input.status) || !LEGACY_STATES.includes(input.state)) {
    throw sqlError('checkpoint status/state is invalid', 'SQLITE_CHECKPOINT_ARGUMENT');
  }
  return input;
}

/**
 * 检查点 upsert 的落库部分（调用方已开事务）：turn_conversation 缺则插，再 upsert
 * turn_checkpoint。
 *
 * 版本单调是这里唯一的拒绝条件：库里已有更高 version 时，低版本必须被拒——
 * 否则一个迟到的旧快照就能把 S3b 用来校验父版本的 CAS 对象悄悄回退。同版本
 * 允许覆盖，因为重放同一份快照必须是幂等的。
 *
 * 受影响行数必须恰好为 1：SQLite 不会因为条件不命中而报错，它只是安静地改 0 行；
 * 把 0 行当成功继续走，等于把一个没写进去的检查点当成了提交成功。
 */
function applyCheckpointWrite(database, input) {
  const existing = database.prepare('SELECT version FROM turn_checkpoint WHERE id = ?')
    .get(input.turnKey);
  if (existing && Number(existing.version) > input.version) {
    return {
      ok: false,
      reason: 'version_conflict',
      changed: 0,
      turnKey: input.turnKey,
      currentVersion: Number(existing.version),
    };
  }
  database.prepare(`
    INSERT OR IGNORE INTO turn_conversation(
      conversation_key, session_scope, created_at, updated_at
    ) VALUES (?, ?, ?, ?)
  `).run(input.conversationKey, input.sessionScope, input.updatedAt, input.updatedAt);
  const { changes } = database.prepare(`
    INSERT INTO turn_checkpoint(
      id, conversation_key, session_scope, state, turn_status, steps, pending_choice,
      dispatched_sigs, no_progress_budget_used, choice_gate_budget_used, version,
      created_at, updated_at, accessed_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      conversation_key=excluded.conversation_key,
      session_scope=excluded.session_scope,
      state=excluded.state,
      turn_status=excluded.turn_status,
      steps=excluded.steps,
      pending_choice=excluded.pending_choice,
      dispatched_sigs=excluded.dispatched_sigs,
      no_progress_budget_used=excluded.no_progress_budget_used,
      choice_gate_budget_used=excluded.choice_gate_budget_used,
      version=excluded.version,
      updated_at=excluded.updated_at,
      accessed_at=excluded.accessed_at
  `).run(
    input.turnKey,
    input.conversationKey,
    input.sessionScope,
    input.state,
    input.status,
    input.steps,
    input.wait,
    input.dispatchedActions,
    input.noProgress,
    input.choiceGateBudgetUsed,
    input.version,
    input.updatedAt,
    input.updatedAt,
    input.updatedAt,
  );
  const changed = Number(changes);
  if (changed !== 1) {
    throw sqlError('turn checkpoint changed ' + changed + ' row(s), expected 1', 'SQLITE_CHECKPOINT_ROWS');
  }
  return {
    ok: true,
    changed,
    turnKey: input.turnKey,
    version: input.version,
    status: input.status,
    state: input.state,
  };
}

function saveTurnCheckpoint(database, message) {
  const input = checkpointInput(message);
  beginImmediate(database);
  try {
    const result = applyCheckpointWrite(database, input);
    database.exec('COMMIT');
    return result;
  } catch (error) {
    rollbackQuietly(database);
    throw error;
  }
}

/** 读回检查点投影：status 是精确值，state 是旧词表映射值。 */
function readTurnCheckpoint(database, message) {
  const turnKey = String(message.turnKey ?? '');
  if (!turnKey) return null;
  const row = database.prepare('SELECT * FROM turn_checkpoint WHERE id = ?').get(turnKey);
  if (!row) return null;
  return {
    turnKey: row.id,
    conversationKey: row.conversation_key,
    sessionScope: row.session_scope,
    status: row.turn_status ?? null,
    state: row.state ?? null,
    version: Number(row.version) || 0,
    steps: parseJsonColumn(row.steps, []),
    wait: parseJsonColumn(row.pending_choice, null),
    dispatchedActions: parseJsonColumn(row.dispatched_sigs, []),
    noProgress: Number(row.no_progress_budget_used) || 0,
    choiceGateBudgetUsed: Number(row.choice_gate_budget_used) || 0,
    updatedAt: Number(row.updated_at),
  };
}

/**
 * 绑定的入参归一化（独立 API 与合并提交共用）。
 */
function bindingInput(message) {
  const binding = message.binding || {};
  const responseId = String(binding.responseId ?? '');
  const turnKey = String(binding.turnKey ?? '');
  const scope = String(binding.scope ?? '');
  if (!responseId || !turnKey) {
    throw sqlError('response binding requires responseId/turnKey', 'SQLITE_BINDING_ARGUMENT');
  }
  const parentId = binding.parentId === null || binding.parentId === undefined
    ? null
    : String(binding.parentId);
  const parentVersion = binding.parentVersion === null || binding.parentVersion === undefined
    ? null
    : Number(binding.parentVersion);
  return {
    responseId,
    turnKey,
    conversationKey: String(binding.conversationKey ?? ''),
    scope,
    parentId,
    parentVersion,
    boundAt: Number.isFinite(Number(binding.boundAt)) ? Number(binding.boundAt) : Date.now(),
  };
}

/**
 * 绑定的落库部分（调用方已开事务）。
 *
 * 首次绑定不可覆盖：同 responseId 已存在且 turnKey/scope 相同才算重放；
 * 其余一律 conflict，并把首次值原样交回去（调用方要能看清库里是什么）。
 *
 * parentVersion 只落库，不反查父行、也不更新父行任何字段：父绑定是只读事实。
 * turn_key 不存在时返回 turn_missing 而不是让外键抛错——「指错回合」是调用方
 * 可以改判的事实，不该被包装成一次存储故障。
 */
function applyBindingWrite(database, input) {
  const existing = database.prepare('SELECT * FROM response_binding WHERE response_id = ?')
    .get(input.responseId);
  if (existing) {
    const same = existing.turn_key === input.turnKey && String(existing.scope ?? '') === input.scope;
    if (same) {
      return { ok: true, replayed: true, changed: 0, binding: bindingRow(existing) };
    }
    return { ok: false, reason: 'conflict', changed: 0, existing: bindingRow(existing) };
  }
  const turn = database.prepare('SELECT conversation_key FROM turn_checkpoint WHERE id = ?')
    .get(input.turnKey);
  if (!turn) {
    return { ok: false, reason: 'turn_missing', changed: 0 };
  }
  const conversationKey = input.conversationKey || String(turn.conversation_key);
  const { changes } = database.prepare(`
    INSERT INTO response_binding(
      response_id, turn_key, conversation_key, scope, parent_id, parent_version, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(
    input.responseId,
    input.turnKey,
    conversationKey,
    input.scope,
    input.parentId,
    input.parentVersion,
    input.boundAt,
  );
  const changed = Number(changes);
  if (changed !== 1) {
    throw sqlError('response binding changed ' + changed + ' row(s), expected 1', 'SQLITE_BINDING_ROWS');
  }
  const row = database.prepare('SELECT * FROM response_binding WHERE response_id = ?')
    .get(input.responseId);
  return { ok: true, replayed: false, changed, binding: bindingRow(row) };
}

function bindResponse(database, message) {
  const input = bindingInput(message);
  beginImmediate(database);
  try {
    const result = applyBindingWrite(database, input);
    database.exec('COMMIT');
    return result;
  } catch (error) {
    rollbackQuietly(database);
    throw error;
  }
}


/**
 * 读回绑定并在这里做范围比较：不匹配直接 null，绝不把记录交给调用方自己再比。
 * 与 S1a 的 binding.scope !== String(scope) 完全一致：两边都空才命中。
 */
function readResponseBinding(database, message) {
  const responseId = String(message.responseId ?? '');
  if (!responseId) return null;
  const row = database.prepare('SELECT * FROM response_binding WHERE response_id = ?')
    .get(responseId);
  if (!row) return null;
  if (String(row.scope ?? '') !== String(message.scope ?? '')) return null;
  return bindingRow(row);
}
/**
 * 打开连接也必须可重试。
 *
 * `PRAGMA journal_mode = WAL` 是「把库从 rollback 日志切成 WAL」的一次性写操作，
 * 它**不经过 busy_timeout**：两条连接同时打开一个新库时，后到者立刻拿到
 * SQLITE_BUSY / errcode 5（本机实测 6/6）。没有任何重试时，这一下就把 Worker 判成
 * 打不开库，两个 store 指向同一个新库时必有一方永远起不来。
 */
function openDatabase() {
  // 启动预热用独立的更长预算：请求路径被主线程写超时卡着，启动时没有请求在等。
  return withStartupBusyRetry(() => {
    const database = new DatabaseSync(workerData.dbPath);
    try {
      database.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = FULL;
        PRAGMA busy_timeout = ${Number(workerData.busyTimeoutMs) || 2000};
        -- 外键是连接级开关且默认关闭；不在这里显式打开，下面所有 REFERENCES 都不生效。
        PRAGMA foreign_keys = ON;
        CREATE TABLE IF NOT EXISTS responses (
          id TEXT PRIMARY KEY,
          created_at INTEGER NOT NULL,
          bytes INTEGER NOT NULL,
          status TEXT NOT NULL,
          body_json TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS responses_created ON responses(created_at);
      `);
    } catch (error) {
      // 失败的那条连接必须立刻关掉：它仍握着文件句柄与可能的锁，不关就等着自己重试自己。
      try {
        database.close();
      } catch {
        // 打不开就是打不开，关不掉也不影响原始错误。
      }
      throw error;
    }
    return database;
  });
}

/**
 * 回包里的错误字段。
 *
 * code 保持既有口径（ERR_SQLITE_ERROR / 自定义 SQLITE_*），它**不能**单独用来判断
 * 该不该重试：node:sqlite 把 SQLITE_BUSY(5)、SQLITE_CONSTRAINT(19)、磁盘 I/O 错误
 * 全压进 ERR_SQLITE_ERROR。errcode / errstr 才是区分「锁争用，确定没写进去（可安全
 * 重试）」与「可能已写进去（必须按操作 ID 查证）」的那两位，S3b 的恢复判定就建立在这
 * 个区分上，所以必须原样带出去。字段缺失时不补假值——errcode: 0 会被读成 SQLITE_OK。
 */
function errorPayload(error) {
  const payload = {
    code: error?.code || 'SQLITE_ERROR',
    message: error?.message || 'SQLite operation failed',
  };
  if (Number.isFinite(error?.errcode)) payload.errcode = Number(error.errcode);
  if (typeof error?.errstr === 'string' && error.errstr) payload.errstr = error.errstr;
  // 重试次数是争用证据：1 表示没重试（结构性错误），更大表示重试耗尽。
  if (Number.isFinite(error?.attempts)) payload.attempts = Number(error.attempts);
  return payload;
}

/**
 * 回包用哪个字段带请求号。
 *
 * 信封 id 与记录 id 曾经同名：主进程 postMessage 里 `...payload` 在信封之后展开，
 * 记录 id 覆盖了请求号，回包因此永远匹配不上调用方，只能等满超时再把 Worker 杀掉
 * （DB 路径的 get/remove 全中）。现在信封改叫 requestId，记录 id 仍走 payload.id。
 *
 * 但没有 requestId 的老信封必须继续按 id 回包：老调用方（含按 id 匹配的既有用例）
 * 少了这个分支会全部超时，等于把兼容面砸掉。
 */
function replyIdFields(message) {
  return message.requestId === undefined
    ? { id: message.id }
    : { requestId: message.requestId };
}

let database = null;
let startupFailure = null;
let startupMigration = null;
const failForTestVersion = Number(workerData.migrationFailForTestVersion) || 0;
try {
  database = openDatabase();
} catch (error) {
  startupFailure = error;
}
if (database) {
  try {
    // migrateOperation 内部已经保证顺序：迁移没做齐时 foreign_key_check 没有意义
    // （外键目标可能还不存在），所以它排在 applyMigrations 之后。
    startupMigration = migrateOperation(database, { failForTestVersion });
  } catch (error) {
    if (error?.code === 'SQLITE_FOREIGN_KEY_CHECK') {
      // 外键不成立是硬错误：宁可 Worker 起不来，也不能让一个「外键形同虚设」的库静默跑下去。
      startupFailure = error;
    } else {
      // 迁移失败是软错误：responses 表的读写路径不依赖这些表，Worker 照常起来，
      // 把错误码放进 ready 回报给主进程，由它决定什么时候重试（store.migrate()）。
      startupMigration = {
        version: safeReadSchemaVersion(database),
        target: TURN_SCHEMA_VERSION,
        applied: [],
        foreignKeysEnabled: foreignKeysEnabled(database),
        foreignKeyViolations: [],
        error: errorPayload(error),
      };
    }
  }
}
if (!database || startupFailure) {
  parentPort.postMessage({
    type: 'startup-error',
    error: errorPayload(startupFailure || new Error('SQLite worker unavailable')),
  });
} else {
  parentPort.postMessage({ type: 'ready', migration: startupMigration });
}

parentPort.on('message', (message) => {
  if (!message || typeof message !== 'object') return;
  if (message.type === 'close') {
    try {
      database?.close();
      database = null;
      parentPort.postMessage({ type: 'closed', ...replyIdFields(message) });
    } catch (error) {
      parentPort.postMessage({
        type: 'error',
        ...replyIdFields(message),
        error: errorPayload(error),
      });
    }
    return;
  }
  if (message.type !== 'request' || !database) return;
  try {
    delay(message.slowForTestMs);
    let result = null;
    if (message.operation === 'insert') {
      database.exec('BEGIN IMMEDIATE');
      try {
        database.prepare(`
          INSERT INTO responses(id, created_at, bytes, status, body_json)
          VALUES (?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            created_at=excluded.created_at,
            bytes=excluded.bytes,
            status=excluded.status,
            body_json=excluded.body_json
        `).run(
          message.record.id,
          message.record.createdAt,
          message.record.bytes,
          message.record.status,
          message.raw,
        );
        prune(database, message);
        database.exec('COMMIT');
      } catch (error) {
        try {
          database.exec('ROLLBACK');
        } catch {
          // SQLite may already have rolled back the failed transaction.
        }
        throw error;
      }
      result = message.record;
    } else if (message.operation === 'get') {
      result = database.prepare('SELECT * FROM responses WHERE id = ?').get(message.id) || null;
    } else if (message.operation === 'remove') {
      database.prepare('DELETE FROM responses WHERE id = ?').run(message.id);
    } else if (message.operation === 'latest-incomplete') {
      result = database.prepare(
        'SELECT * FROM responses WHERE status = ? ORDER BY created_at DESC LIMIT 1',
      ).get('incomplete') || null;
    } else if (message.operation === 'migrate') {
      result = migrateOperation(database);
    } else if (message.operation === 'cleanup') {
      result = cleanupTurnTables(database, message);
    } else if (message.operation === 'shadow-write') {
      result = shadowWriteSnapshot(database, message);
    } else if (message.operation === 'shadow-read') {
      result = shadowReadSnapshot(database, message);
    } else if (message.operation === 'turn-save-checkpoint') {
      result = saveTurnCheckpoint(database, message);
    } else if (message.operation === 'turn-read-checkpoint') {
      result = readTurnCheckpoint(database, message);
    } else if (message.operation === 'turn-bind-response') {
      result = bindResponse(database, message);
    } else if (message.operation === 'turn-read-binding') {
      result = readResponseBinding(database, message);
    } else if (message.operation === 'turn-reserve') {
      result = reserveTurnSlot(database, message);
    } else if (message.operation === 'turn-commit-authorization') {
      // 合并提交：一个事务、一次往返。三个独立操作保留不动（既有调用点依赖它们）。
      result = commitTurnAuthorization(database, message);
    } else if (message.operation === 'turn-verify') {
      result = readReservationByOperation(database, message);
    } else if (message.operation === 'turn-state') {
      result = readReservationState(database, message);
    } else if (message.operation === 'turn-mark-delivery') {
      result = markReservationDelivery(database, message);
    } else if (message.operation === 'turn-cleanup-reservations') {
      result = cleanupReservations(database, message);
    } else if (message.operation === 'turn-reservation-stats') {
      result = reservationStats(database);
    } else {
      throw Object.assign(new Error('unknown SQLite operation'), {
        code: 'SQLITE_OPERATION',
      });
    }
    parentPort.postMessage({ type: 'response', ...replyIdFields(message), result });
  } catch (error) {
    parentPort.postMessage({
      type: 'error',
      ...replyIdFields(message),
      error: errorPayload(error),
    });
  }
});
