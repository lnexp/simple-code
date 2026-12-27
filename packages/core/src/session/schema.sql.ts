/**
 * 表结构见 design.md §9.8，**包括第 2 步用不到的 summaries**。
 *
 * 现在就按最终形态建，是因为加一张表比给已有库做迁移便宜——第 3 步再建的话
 * 得先写迁移代码，而那时库里已经有真实数据了。三张表加起来不到 20 行，
 * 提前建的成本约等于零。
 *
 * `state` 列同理：第 2 步只会写 'live'，'unloaded' 是第 3 步的。
 *
 * 「提前建就不用迁移」这个便宜只占到了第 3b 步：`head` / `archive_path` 两列
 * 是后加的，而那时已经有真实的 `.simple-code/memory/state.db` 在跑了。
 * 所以下面有个 MIGRATIONS——**`CREATE TABLE IF NOT EXISTS` 对已存在的表
 * 一个字段都不会加，而且不报错**，老库会一直缺列到某个 SELECT 炸掉为止。
 */
export const SCHEMA = `
CREATE TABLE IF NOT EXISTS turns (
  id          INTEGER PRIMARY KEY,
  started_at  TEXT NOT NULL,
  state       TEXT NOT NULL DEFAULT 'live',
  meta        TEXT,
  -- task-v3（docs/proposals/task-v3.md）：NULL=对话的轮；'task-xxx'=任务
  -- 的轮。对话流/记忆分治的唯一开关——关闭任务=owner 还俗为 NULL，该段
  -- 从此就是对话的历史，零特殊路径
  owner       TEXT
);

CREATE TABLE IF NOT EXISTS messages (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  turn_id      INTEGER NOT NULL REFERENCES turns(id),
  role         TEXT NOT NULL,
  content_json TEXT NOT NULL,
  state        TEXT NOT NULL DEFAULT 'live',
  step_id      INTEGER,
  -- 行归属：NULL=主任务；'task-xxx'=任务（自己的轮 + fork 时复制来的主任务
  -- 上下文）。见 MIGRATIONS 末尾与 store.ts ensureInheritedCopy
  owner        TEXT
);

CREATE INDEX IF NOT EXISTS messages_live ON messages(state, id);

CREATE TABLE IF NOT EXISTS steps (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  turn_id    INTEGER NOT NULL REFERENCES turns(id),
  started_at TEXT NOT NULL,
  -- 整个 step 的原文已离开 context（存根还在 live 集合里，但那不算——
  -- stepUnloaded 看这个 flag，不看 live 行数）
  unloaded   INTEGER NOT NULL DEFAULT 0
);

-- 每步 syncSearchIndex 的 indexStep 要走 COUNT(*) WHERE turn_id=?；没有这个
-- 索引时全表扫（某项目 8.8 万步约 2ms/次，每步每个 open 段一次）。turn_id 列
-- 从表诞生就有，与 messages(step_id) 不同，能安全放 SCHEMA——exec(SCHEMA) 先于
-- migrate 跑也不会撞上「索引先于 ALTER 建列」。存量库靠 IF NOT EXISTS 在升级后
-- 第一次开库时自动补建（2026-11-28 note large-db-bench-2026-11-25）
CREATE INDEX IF NOT EXISTS steps_turn ON steps(turn_id);

-- reconcileStepUnloaded（每次开库都跑）：扫全表 8.9 万行找 unloaded=0 的行
-- ——实际只有 303 行（活跃 step），其余全是已卸载的存量。部分索引只收
-- 活跃行，全表扫 100ms 变索引扫 303 行 0.2ms（2026-11-28 某项目 副本实测，
-- note large-db-bench-2026-11-25）。unloaded 列表诞生就有，SCHEMA 安全
CREATE INDEX IF NOT EXISTS steps_unloaded ON steps(id) WHERE unloaded = 0;

-- messages(step_id) 的索引不放在这里：老库的 messages 表没有这列，
-- exec(SCHEMA) 又先于 migrate 跑——这里建索引会在 ALTER 补列之前炸。
-- 放 MIGRATIONS 里（ALTER 之后），新库老库都走得通

CREATE TABLE IF NOT EXISTS summaries (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  level         INTEGER NOT NULL,
  covers_from   INTEGER NOT NULL,
  covers_to     INTEGER NOT NULL,
  text          TEXT NOT NULL,
  status        TEXT NOT NULL,
  in_context    INTEGER NOT NULL DEFAULT 0,
  superseded_by INTEGER REFERENCES summaries(id),
  -- 卸载时才填：原话开头、归档路径。跟 text 分列存是因为**两个写入方不同**
  -- ——text 归后台摘要写，这两列归卸载写。挤一列的话谁后写谁把对方覆盖掉，
  -- 而且不报错（提案 §4.1 评审修正二）
  head          TEXT,
  archive_path  TEXT,
  -- 短标题，温区那一行显示它。跟 text（描述）分列：两者是模型一次生成的
  -- 两样东西，挤一列的话温区想只显示标题就得再切一次字符串
  name          TEXT,
  -- task-v3：摘要归属。NULL=对话的（含任务关闭后还俗的）；'task-xxx'=任务
  -- 私有的。私有摘要只在 owner 自己的组装里可见/进场——in_context 和行
  -- 的 state 一样是「窗口账本」，账本记在归属上而不是行的比特上
  owner         TEXT,
  -- 碎片兜底停车（2026-12-15）：当前视图的索引区不再渲染/激活这一行。
  -- 与 status/in_context 分开：行仍是 ready、仍盖 covers；任务关闭时照常
  -- 作为段根合回主干（复制出来的行不带 parked）。真正把 in_context 翻 0
  -- 在压缩点的 applyMerges 里做——停在空闲时只置这个标记，不改前缀
  parked        INTEGER NOT NULL DEFAULT 0
);

-- summaries 的三个性能索引（覆盖区间 / 在场行 / 指纹）引用 owner 与 parked
-- 两列，它们都由 MIGRATIONS 的 ALTER 补——**不能放这里**：exec(SCHEMA) 先于
-- migrate 跑，没开过库的老库上这两列还没有，CREATE INDEX 直接炸
-- 「no such column: parked」（2026-12-21 某项目目录真机）。见 MIGRATIONS
-- 末尾 parked 那条 ALTER 之后

-- dropUnfinishedSummaries（每次开库都跑）：DELETE 过滤 pending/generating
-- ——实际常态 0 行，纯空扫 2 万行 321ms。部分索引只收这两态的行（通常空），
-- DELETE 走索引定位 0ms。status 列表诞生就有，SCHEMA 安全
CREATE INDEX IF NOT EXISTS summaries_status ON summaries(status)
  WHERE status IN ('pending', 'generating');

-- search 的 FTS5 倒排索引（search-index.ts）。虚表 + 游标表，均可随时
-- 删了重灌（从 steps/messages 可完全推导）——它是加速结构，不是本体
CREATE VIRTUAL TABLE IF NOT EXISTS search_fts USING fts5(
  text,
  turn_no  UNINDEXED,
  step_no  UNINDEXED
);

CREATE TABLE IF NOT EXISTS search_fts_meta (
  k TEXT PRIMARY KEY,
  v TEXT NOT NULL
);

-- system prompt 四个磁盘源段（agents/notes/events/lessons）的快照，**每个
-- 会话域一行**（主任务 owner=''，任务 owner=任务 id，与 prefix_baseline
-- 同款）。建会话时若 prompt cache 还热（距上次响应 < cacheTtlMs）就
-- 沿用快照、不重读磁盘：磁盘内容变了会让 system prompt 变一个字，而
-- system prompt 在请求最前，它一变后面全部历史错位——2026-09-21 实测
-- 27 字符的事件索引行废掉 77k token 的前缀缓存（note
-- system-prompt-refresh-paths）。缓存冷了照常重读并回写这里。
-- reloadSystem（卸载触发点）刷新时也回写。
--
-- **必须按 owner 分行**（2026-09-25 实测翻车）：原来是全文件夹单行
-- （id=1），任务会话的 reloadSystem 在它自己的压缩点写快照——对主任务
-- 不是压缩点。主任务会话实例重建（面板重开/settings 变更，合法）读到
-- 被任务换过的快照 → system 在非压缩点变了 → PrefixBrokenError
-- （现场 prefix-breaks/2026-09-25T12-33-30-179Z.json：task-demo1 的
-- stale 车 12:27:30 写快照，主任务 12:33:30 重建即炸）。前缀不变式按
-- 会话域算，快照也必须按会话域分
CREATE TABLE IF NOT EXISTS prompt_snapshot (
  owner      TEXT PRIMARY KEY,
  agents     TEXT,
  user_agents TEXT,
  notes      TEXT,
  events     TEXT,
  lessons    TEXT,
  updated_at TEXT NOT NULL
);

-- 前缀不变式的基线（loop/prefix-guard.ts）：上一次请求的指纹（各块哈希），
-- 每个会话域一行（对话 owner=''，任务 owner=任务 id）。落盘是为了跨
-- reload：缓存还热的话 reload 后第一次请求也必须接得上上一次的前缀
CREATE TABLE IF NOT EXISTS prefix_baseline (
  owner       TEXT PRIMARY KEY,
  fingerprint TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);

-- recall 线索层（docs/proposals/recall.md §5）：每个 turn 的 cue 冻结快照。
-- 写入方是 TF-IDF 引擎（2026-10-14 退役），表只剩历史行、只在 mode=on 时
-- 渲染（「shadow 只写不渲染」的观察档随引擎一起失效，shadow 现同 off）。
-- lines 是渲染好的成品行（JSON 数组），names 是被撞候选的名字（短窗去重
-- 用，同一记忆连轮重撞 = 狼来了放大器）。渲染是装配期纯函数（relay 同款）：
-- 库里的消息行一个字节不动，assemble 把 lines 贴在该 turn 的用户消息后面。
-- turn 卸载（被摘要顶替）后 live 块不再出现，cue 随之自然消失，不删行也不用清
CREATE TABLE IF NOT EXISTS cues (
  owner      TEXT NOT NULL DEFAULT '',
  turn_id    INTEGER NOT NULL,
  lines      TEXT NOT NULL,
  names      TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (owner, turn_id)
);

-- 轮内注入（选择器时代的表，写入方 2026-12-08 撤；touch_cues 现行写入）：
-- 一个 turn 至多一条，注入后**永不变**。锚点是 (step_id, after)——渲染在
-- 该 step 第 after 条消息之后另起一条 user 消息（tool 消息在 openai-chat/
-- Responses 只装 tool_result，塞文本会丢）。不锚「step 末尾」：续接轮的新
-- user 消息会并进同一 step，末尾一挪渲染位置就漂、前缀守卫必炸。其余同
-- cues：装配期纯函数贴装，step 卸载后自然消失
CREATE TABLE IF NOT EXISTS async_cues (
  owner      TEXT NOT NULL DEFAULT '',
  turn_id    INTEGER NOT NULL,
  step_id    INTEGER NOT NULL,
  after      INTEGER NOT NULL,
  lines      TEXT NOT NULL,
  names      TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (owner, turn_id)
);

-- 动作联想（touch-cue.ts）：命令碰到 description 点名的文件/程序就提一行。
-- 一个 turn 可以有多条（每个工具步一条），所以不并进 async_cues（主键是
-- turn，改主键要重建表，降级回老版本时它的 ON CONFLICT(turn) 会直接报错）。
-- 锚点与渲染同 async_cues；同一步两边都有时装配期拼成一条，async_cues 在前
CREATE TABLE IF NOT EXISTS touch_cues (
  owner      TEXT NOT NULL DEFAULT '',
  step_id    INTEGER NOT NULL,
  after      INTEGER NOT NULL,
  lines      TEXT NOT NULL,
  names      TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (owner, step_id)
);

-- task-trunk（docs/proposals/task-trunk.md）：steps 号段。每个会话（主任务
-- owner=''，任务 owner=任务 id）的 step 只在自己 open 的段里取号，(floor, ceil]。
-- 一轮的 step 全在同一段（只在轮开始时切段）。state：open（在写）/ full
-- （主人已切走，等摘要覆盖）/ merged（已合回主干，别的任务在压缩点拉它的摘要）。
-- closed = 主人已关闭（关闭即合回，别的任务下一轮就切段来拉）。
-- indexed_step / indexed_rowid：搜索索引每段一个游标（search-index.ts）
CREATE TABLE IF NOT EXISTS segments (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  owner         TEXT NOT NULL,
  step_floor    INTEGER NOT NULL,
  step_ceil     INTEGER NOT NULL,
  state         TEXT NOT NULL,
  closed        INTEGER NOT NULL DEFAULT 0,
  opened_at     TEXT NOT NULL,
  merged_at     TEXT,
  indexed_step  INTEGER,
  indexed_rowid INTEGER
);
CREATE INDEX IF NOT EXISTS segments_owner ON segments(owner, state);

-- 谁拉过哪段（owner 同 segments；主干 = 'trunk'）。一段对一个 owner 只拉一次
CREATE TABLE IF NOT EXISTS segment_pulls (
  owner      TEXT NOT NULL,
  segment_id INTEGER NOT NULL,
  pulled_at  TEXT NOT NULL,
  PRIMARY KEY (owner, segment_id)
);

-- 任务完成回调的信箱（task-trunk 规则 12）：宿主在派出那一轮结束时写一行给
-- 登记者（owner 同 segments：主任务 ''），登记者在下一个安全点取走、作为一条
-- user 消息插到自己历史末尾（taken_at 置上）。表只是交接，正文落进 messages
CREATE TABLE IF NOT EXISTS task_results (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  owner      TEXT NOT NULL,
  text       TEXT NOT NULL,
  created_at TEXT NOT NULL,
  taken_at   TEXT
);

-- 预算基线的真实用量（2026-11-20 本土补丁）：loop 的 lastUsage 只在同一个
-- turn 内存在，新 turn 新建 ctx 就丢了 → currentUsage 退化成全量估算
-- （6.2-sol 实测真实 276,598 被估成 455,243，1.65 倍），轮末第一句话就误
-- 触发 budget 压缩。这里按会话域存上一次响应的真实 usage + 它覆盖的末尾
-- 消息锚点（指纹），新 turn 恢复后只对新增部分估算。
--
-- 存锚点而不是下标：装配数组会随摘要顶替/卸载变化，下标跨轮不可靠；找不到
-- 锚点就退回全量估算（和没有这张表时一样，安全方向）。
-- model 列（数的是哪个模型的 token）由 MIGRATIONS 补，见那里的注释。
CREATE TABLE IF NOT EXISTS usage_baseline (
  owner                 TEXT PRIMARY KEY,
  input_tokens          INTEGER NOT NULL,
  output_tokens         INTEGER NOT NULL,
  cache_creation_tokens INTEGER NOT NULL,
  cache_read_tokens     INTEGER NOT NULL,
  reasoning_tokens      INTEGER NOT NULL,
  anchor                TEXT NOT NULL,
  updated_at            TEXT NOT NULL
);
`

/**
 * 给建库之后才加的列补上。
 *
 * 每条都要能**重复执行**——`SCHEMA` 每次开库都跑一遍，这些跟着跑。SQLite 没有
 * `ADD COLUMN IF NOT EXISTS`，所以调用方吞掉「duplicate column」那个错。
 * 只用来加可空列：加非空列要给默认值，改列类型要重建表，那种规模的迁移不该
 * 藏在开库路径里。
 */
export const MIGRATIONS = [
  `ALTER TABLE summaries ADD COLUMN head TEXT`,
  `ALTER TABLE summaries ADD COLUMN archive_path TEXT`,
  `ALTER TABLE summaries ADD COLUMN name TEXT`,
  // step 摘要重做（step-summary-rework.md §4.1）：steps 表 + messages.step_id。
  // covers 的引用单位从 turn_id 换成 step_id，两套数字无法区分，旧 summaries
  // 整表清掉重建——原料全在 messages 表里，后台空闲几分钟补齐
  `CREATE TABLE IF NOT EXISTS steps (
     id         INTEGER PRIMARY KEY AUTOINCREMENT,
     turn_id    INTEGER NOT NULL REFERENCES turns(id),
     started_at TEXT NOT NULL,
     unloaded   INTEGER NOT NULL DEFAULT 0
   )`,
  `ALTER TABLE messages ADD COLUMN step_id INTEGER`,
  // task-v3：owner 列。老库（含 v2 时代合并进来的段）全 NULL=对话，语义不变
  `ALTER TABLE turns ADD COLUMN owner TEXT`,
  // task-v3：摘要归属列（见 schema 的列注释）
  `ALTER TABLE summaries ADD COLUMN owner TEXT`,
  `CREATE INDEX IF NOT EXISTS turns_owner ON turns(owner)`,
  // 见 store.ts 的 clearLegacySummaries——一次性清空不能放这里（每次开库都跑）
  `CREATE INDEX IF NOT EXISTS messages_step ON messages(step_id)`,
  // 用户级 ~/.simple-code/AGENTS.md（2026-09-29）。老快照这列是 NULL =
  // 「没有用户级段」——与升级前的 system 一致，reload 后缓存照样接得上，
  // 下一个压缩点 reloadSystem 才读进来
  `ALTER TABLE prompt_snapshot ADD COLUMN user_agents TEXT`,
  // 一次性迁移的「跑过了」标记，一个迁移一行。
  //
  // **为什么不继续用 PRAGMA user_version**：一个单调整数扛不住两个互相独立的
  // 一次性迁移。`compactLegacyBacklog` 的闸是 `>= 3`；清洗迁移最初写 4，于是
  // 在空的新库上——压实判断「没积压」直接走、按注释说的**不置版本号**，清洗
  // 却把数字推到了 4。等这个库真攒出积压，压实已经被别人的版本号挡在门外，
  // **而且不报错**。store.ts 那句「别置版本号」警告的就是这个，实测踩到才
  // 明白单个整数根本表达不了「哪几个跑过了」
  `CREATE TABLE IF NOT EXISTS migrations (
     name   TEXT PRIMARY KEY,
     ran_at TEXT NOT NULL
   )`,
  // 页脚耗时落盘（用户拍板：历史事实不可变——落盘的是当时的值，之后换
  // 模型不改写历史轮）。model/effort 本来就在 turns.meta，缺的只是耗时
  `ALTER TABLE turns ADD COLUMN elapsed_ms INTEGER`,
  // 上下文隔离（2026-09-23 用户定死：任务与主任务只共享数据，上下文隔离、
  // 压缩独立）：消息行的归属。NULL=主任务；'task-xxx'=任务——含任务自己
  // 的轮，以及 fork 时从主任务上下文复制来的行（turn_id 仍是主任务的轮，
  // 所以归属不能再靠 turn 推）。回填只动「轮归任务、行还没标」的老行，
  // 幂等，每次开库跑一遍无害
  `ALTER TABLE messages ADD COLUMN owner TEXT`,
  `CREATE INDEX IF NOT EXISTS messages_owner ON messages(owner)`,
  // 老行的 owner 回填不在这里：它每次开库都要全量扫 owner IS NULL 的索引段
  // （2026-11-18 真库（977MB）实测 0 行待回填也扫 1.9s——切目录/派任务
  // 重建 session 每次都付，loop_lag 主源头），挪进 migrations 标记通道
  // 一次性跑（store.ts backfillMessageOwner）
  // turn 续接（docs/proposals/turn-resume.md，2026-09-29 拍板）：轮怎么结束的
  // + 最后一次结束时刻。end_state：'done' | 'aborted' | 'error'，NULL = 老轮
  // 或进行中，按 done 对待（不续）。ended_at 单独一列而不是 started_at +
  // elapsed_ms：续接轮的 elapsed 是累加的干活时长，不含中间停顿，两者相加
  // 算不出结束时刻
  `ALTER TABLE turns ADD COLUMN end_state TEXT`,
  `ALTER TABLE turns ADD COLUMN ended_at TEXT`,
  // 错误轮的最后一句话（2026-11-06）：reload 后「上一轮因错误中断」的提示
  // 从这读——error notice 只在 webview 内存里，reload 即丢，用户无从得知
  // loop 为什么停（fork 覆盖事故真机）
  `ALTER TABLE turns ADD COLUMN error_message TEXT`,
  // fold 的原文恢复查询索引（2026-11-06）：restoreHistoryOriginals 的
  // WHERE state='unloaded' AND owner IS ? AND step_id IN (...)——原计划走
  // messages_owner（owner IS NULL 命中 42587/43517 行，全表级回表过滤），
  // 379MB 真库实测 1.4s/次，fold 每轮 turn 结束都跑。建复合索引后 SQLite
  // 改走 messages_live + 索引定位，实测 0.005s（276 倍）
  `CREATE INDEX IF NOT EXISTS messages_restore ON messages(owner, state, step_id)`,
  // 面板历史翻页（historyPageOnce，2026-11-28）：排序键 turn_id DESC,
  // COALESCE(step_id,0) DESC, id DESC 原来没有任何索引能给出——live=false
  // 首翻走 messages_restore 取出全部候选再 TEMP B-TREE 排序，某项目 8.3 万行
  // 2.6s；fold-pick 走 messages_owner 回表 8.3 万行 2.3s。此索引按排序键全序
  // 建，owner+state 等值段内天然有序。注意 state 必须在 turn_id 前：曾试
  // (owner, turn_id, ...)——prune-read（每步都跑）的 turn_id IN (几千轮) 在
  // 它上面变成几千次段扫描回表，1.9ms 退到 2.5s；state 进第二列后等值段
  // 先收敛到几百行，全量对拍 12 条查询无退化。依赖 step_id/owner 两列的
  // ALTER（本数组前面），所以放 MIGRATIONS 而不是 SCHEMA
  `CREATE INDEX IF NOT EXISTS messages_timeline
     ON messages(owner, state, turn_id, COALESCE(step_id, 0), id)`,
  // 拉段出处（2026-11-19，任务互串真机：A 拉进还开着的 B 的段，摘要改成 A
  // 名下又不标来源，A 把 B 的经历当成自己的接着答）。summaries.source =
  // 拉段复制来的行的出处标签（「任务「名」」/「主任务」），NULL = 自己的经历；
  // segments.name = 段主人关闭时的任务名，拉段时拼标签用（manifest 关闭即删）
  `ALTER TABLE summaries ADD COLUMN source TEXT`,
  `ALTER TABLE segments ADD COLUMN name TEXT`,
  // 回填：修复前关闭只给当时没合回的段标 closed，早先用满合回的段留着 0——
  // 会话改成只拉 closed 段后，这些段对还没拉过的会话就永远拉不到了。任务只在
  // 关闭时才有 closed=1 的段，所以「同 owner 有 closed 段」= 已关，全标上。
  // 幂等，段表千行级，每次开库跑无感
  `UPDATE segments SET closed = 1
   WHERE closed = 0 AND owner <> '' AND owner IN (SELECT owner FROM segments WHERE closed = 1)`,
  // 预算基线记模型（2026-11-30 PR #4 评审）：真实 usage 是那个模型的 tokenizer
  // 数的，换模型后照用就失真——runlog 按估算归一，同内容 Claude 约是 GLM 的
  // 1.47 倍，GLM 的基线给 Claude 偏低（可能撞窗口）、反过来偏高（误压缩）。
  // 读时按 model 过滤，对不上 = 没有基线。PR #4 原版建的表没有这列，所以走
  // ALTER；旧行 model 为 NULL，永远对不上，下一次响应就覆盖掉
  `ALTER TABLE usage_baseline ADD COLUMN model TEXT`,
  // 碎片兜底停车（2026-12-15）：只影响当前视图的索引区，不删行、不改
  // covers，任务关闭时照常合回主干
  `ALTER TABLE summaries ADD COLUMN parked INTEGER NOT NULL DEFAULT 0`,
  // summaries 的三个性能索引：依赖 owner（上面 task-v3 的 ALTER）与 parked，
  // 必须排在两个 ALTER 之后、不能放 SCHEMA（原因见 SCHEMA 里那段注释）。
  // nextSegment 每步要全部已覆盖区间、含已替代行，不能窄化——扫覆盖索引
  // 9493 条约 2ms，扫表每步 283ms（2026-11-28 CPU profile）。inContextSummaries
  // 只要在场行且 ORDER BY covers_from, level，部分索引省 TEMP B-TREE。
  // sqlFingerprint / loadSummariesLite 只读数值列但表行带 text（2026-12-16
  // 冷页 225ms、热页 7ms），覆盖索引让聚合只扫索引项（31k 行 3–4ms）
  `CREATE INDEX IF NOT EXISTS summaries_covers ON summaries(owner, covers_from, covers_to)`,
  `CREATE INDEX IF NOT EXISTS summaries_in_context ON summaries(owner, covers_from, level) WHERE in_context = 1`,
  `CREATE INDEX IF NOT EXISTS summaries_fingerprint ON summaries(
     owner, id, level, covers_from, covers_to, in_context, status, superseded_by, parked
   )`,
  // 每轮累计 token 用量（页脚显示 token 数与缓存命中率）：该轮所有
  // step_finish 的 usage 相加，JSON（TurnUsage）。NULL = 老轮或没跑成请求
  `ALTER TABLE turns ADD COLUMN usage TEXT`,
]

/**
 * 依次跑 MIGRATIONS。已存在的列会抛「duplicate column name」，吞掉——那是
 * 幂等的正常路径。**只吞这一种错**：磁盘满、库损坏也会从这里抛出来，一并
 * 吞掉的话现象是「库悄悄缺列」，等某次 SELECT 才炸，那时早已看不出是开库时
 * 出的问题。
 */
export function applyMigrations(db: { run(sql: string): void }): void {
  for (const sql of MIGRATIONS) {
    try {
      db.run(sql)
    } catch (error) {
      if (!String(error).includes('duplicate column')) throw error
    }
  }
}
