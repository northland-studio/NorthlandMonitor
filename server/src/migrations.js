/**
 * 数据库迁移：以 PRAGMA user_version 为版本号，逐级升级。
 *
 * 为什么不用 ORM：项目只有 SQLite，一文件一进程，手写迁移最省心且可审计。
 * 规则：
 *  - 迁移只增不改：新增列一律 ALTER TABLE ADD COLUMN（SQLite 限制）
 *  - 每步都在事务里执行，失败整体回滚，user_version 不前进
 *  - 老库（v0，由旧版 CREATE TABLE IF NOT EXISTS 建出来）可以无损升级
 */
'use strict';

/** 基础表：与 2.0 初版一致，保留 IF NOT EXISTS 以便老库平滑进入 v1 */
const BASE_SCHEMA = `
CREATE TABLE IF NOT EXISTS servers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  hostname TEXT,
  label TEXT,
  note TEXT,
  os TEXT,
  arch TEXT,
  agent_version TEXT,
  ip TEXT,
  token_hash TEXT,
  status TEXT DEFAULT 'online',
  last_seen_at INTEGER,
  created_at INTEGER
);

CREATE TABLE IF NOT EXISTS metrics (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  server_id INTEGER NOT NULL,
  ts INTEGER NOT NULL,
  cpu REAL,
  mem_pct REAL,
  mem_used_mb INTEGER,
  mem_total_mb INTEGER,
  load1 REAL,
  disk_pct REAL,
  net_rx_rate INTEGER,
  net_tx_rate INTEGER,
  uptime_sec INTEGER,
  raw TEXT
);
CREATE INDEX IF NOT EXISTS idx_metrics_server_ts ON metrics(server_id, ts DESC);

CREATE TABLE IF NOT EXISTS actions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  server_id INTEGER NOT NULL,
  type TEXT NOT NULL,
  params TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  reason TEXT,
  requested_by TEXT,
  approved_by TEXT,
  created_at INTEGER,
  approved_at INTEGER,
  finished_at INTEGER,
  output TEXT,
  error TEXT
);
CREATE INDEX IF NOT EXISTS idx_actions_status ON actions(status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_actions_server ON actions(server_id, created_at DESC);

CREATE TABLE IF NOT EXISTS alerts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  server_id INTEGER,
  rule TEXT NOT NULL,
  level TEXT NOT NULL DEFAULT 'warn',
  message TEXT,
  value TEXT,
  status TEXT NOT NULL DEFAULT 'open',
  created_at INTEGER,
  resolved_at INTEGER,
  notified INTEGER DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_alerts_status ON alerts(status, created_at DESC);

CREATE TABLE IF NOT EXISTS install_tokens (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at INTEGER NOT NULL,
  used_at INTEGER,
  used_server_id INTEGER,
  created_by TEXT,
  created_at INTEGER
);

CREATE TABLE IF NOT EXISTS operators (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL UNIQUE,
  name TEXT,
  level INTEGER NOT NULL DEFAULT 1,
  active INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER
);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  level INTEGER NOT NULL DEFAULT 1,
  ip TEXT,
  ua TEXT,
  created_at INTEGER,
  expires_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);

CREATE TABLE IF NOT EXISTS audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  actor TEXT,
  action TEXT NOT NULL,
  target TEXT,
  detail TEXT,
  ip TEXT,
  created_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_audit_created ON audit(created_at DESC);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT,
  updated_at INTEGER
);

CREATE TABLE IF NOT EXISTS login_codes (
  email TEXT PRIMARY KEY,
  code_hash TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER
);
`;

function hasColumn(db, table, column) {
    try {
        return db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === column);
    } catch {
        return false;
    }
}

function addColumn(db, table, column, decl) {
    if (!hasColumn(db, table, column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${decl}`);
}

const MIGRATIONS = [
    {
        version: 1,
        name: 'base-schema',
        up(db) {
            db.exec(BASE_SCHEMA);
        }
    },
    {
        version: 2,
        name: 'servers-and-actions-ext',
        up(db) {
            // 节点：分组/标签/启用开关/内外网 IP/能力清单/软删除
            addColumn(db, 'servers', 'grp', 'TEXT');
            addColumn(db, 'servers', 'tags', 'TEXT');
            addColumn(db, 'servers', 'enabled', 'INTEGER DEFAULT 1');
            addColumn(db, 'servers', 'ip_internal', 'TEXT');
            addColumn(db, 'servers', 'ip_public', 'TEXT');
            addColumn(db, 'servers', 'ip_last_seen', 'TEXT');
            addColumn(db, 'servers', 'caps', 'TEXT');
            addColumn(db, 'servers', 'deleted_at', 'INTEGER');
            addColumn(db, 'servers', 'updated_at', 'INTEGER');
            // 动作：执行开始时间（超时回收用）+ 执行节点
            addColumn(db, 'actions', 'started_at', 'INTEGER');
            addColumn(db, 'actions', 'confirmed_at', 'INTEGER');
            // 指标：新增物理内存字段，便于 SQL 侧降采样
            addColumn(db, 'metrics', 'mem_avail_mb', 'INTEGER');
            db.exec('CREATE INDEX IF NOT EXISTS idx_metrics_ts ON metrics(ts)');
        }
    },
    {
        version: 3,
        name: 'mail-log',
        up(db) {
            db.exec(`
CREATE TABLE IF NOT EXISTS mail_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,
  to_addr TEXT NOT NULL,
  subject TEXT,
  ok INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  message_id TEXT,
  ref TEXT,
  created_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_mail_log_created ON mail_log(created_at DESC);
`);
        }
    },
    {
        version: 4,
        name: 'storage-qiniu',
        up(db) {
            db.exec(`
CREATE TABLE IF NOT EXISTS storage_buckets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  is_private INTEGER NOT NULL DEFAULT -1,
  domain TEXT,
  note TEXT,
  hidden INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER
);

CREATE TABLE IF NOT EXISTS storage_ops (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  actor TEXT,
  op TEXT NOT NULL,
  bucket TEXT,
  key TEXT,
  status TEXT NOT NULL DEFAULT 'ok',
  detail TEXT,
  created_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_storage_ops_created ON storage_ops(created_at DESC);
`);
        }
    },
    {
        version: 5,
        name: 'terminal-sessions',
        up(db) {
            db.exec(`
CREATE TABLE IF NOT EXISTS terminals (
  id TEXT PRIMARY KEY,
  server_id INTEGER NOT NULL,
  shell TEXT NOT NULL DEFAULT 'bash',
  status TEXT NOT NULL DEFAULT 'open',
  created_by TEXT,
  created_at INTEGER,
  last_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_terminals_server ON terminals(server_id, created_at DESC);

CREATE TABLE IF NOT EXISTS terminal_chunks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  terminal_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  stream TEXT NOT NULL DEFAULT 'out',
  data TEXT NOT NULL,
  created_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_terminal_chunks ON terminal_chunks(terminal_id, seq);
`);
        }
    }
];

function currentVersion(db) {
    return Number(db.pragma('user_version', { simple: true })) || 0;
}

/**
 * 执行所有未应用的迁移
 * @returns {{from: number, to: number, applied: string[]}}
 */
function migrate(db, logger = console) {
    const from = currentVersion(db);
    const pending = MIGRATIONS.filter((m) => m.version > from).sort((a, b) => a.version - b.version);
    const applied = [];
    for (const m of pending) {
        const run = db.transaction(() => {
            m.up(db);
            db.pragma(`user_version = ${m.version}`);
        });
        try {
            run();
            applied.push(`v${m.version}:${m.name}`);
            logger.log(`[db] 迁移 v${m.version} ${m.name} 完成`);
        } catch (e) {
            logger.error(`[db] 迁移 v${m.version} ${m.name} 失败，已回滚：`, e.message);
            throw e;
        }
    }
    return { from, to: currentVersion(db), applied };
}

const LATEST_VERSION = MIGRATIONS[MIGRATIONS.length - 1].version;

module.exports = { migrate, currentVersion, LATEST_VERSION, MIGRATIONS, hasColumn, BASE_SCHEMA };
