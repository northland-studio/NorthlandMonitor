/**
 * SQLite 存储层：节点 / 指标 / 动作 / 告警 / 令牌 / 运维人员 / 会话 / 审计 / 配置
 *
 * 与 2.0 的两处关键差异：
 *  1. 建表交给 migrations.js（user_version 驱动），老库可无损升级
 *  2. 配置播种改为「缺什么补什么、空了也补」，不再「只播种一次」——
 *     旧版 .env 只有 SMTP_USER/SMTP_PASS 时会把 smtp.host 播种成空字符串，
 *     导致告警与日报永久静默且面板显示「已配置」。
 */
'use strict';

const path = require('node:path');
const fs = require('node:fs');
const Database = require('better-sqlite3');
const { migrate, currentVersion, LATEST_VERSION } = require('./migrations');
const { encrypt, decrypt, isEncrypted } = require('./lib/secret');

const DB_FILE = process.env.DB_FILE || path.join(__dirname, '..', 'data', 'monitor.db');
fs.mkdirSync(path.dirname(DB_FILE), { recursive: true });

const db = new Database(DB_FILE);
db.pragma('journal_mode = WAL');
db.pragma('synchronous = NORMAL');
db.pragma('foreign_keys = ON');
db.pragma('busy_timeout = 5000');

migrate(db);

/* ---------------- 默认配置 ---------------- */

/** 值来自环境变量的兜底：容器化部署时无需打开面板即可跑起来 */
const DEFAULT_SETTINGS = {
    'alert.cpuPct': '85',
    'alert.memPct': '90',
    'alert.diskPct': '85',
    'alert.loadPerCore': '2.5',
    'alert.offlineSeconds': '90',
    'alert.serviceFailed': '1',
    'alert.serviceFailWindowHours': '24',
    'alert.cooldownSeconds': '600',
    'report.enabled': '1',
    'report.frequency': 'daily',
    'report.hour': '9',
    'report.weekday': '1',
    'report.recipients': process.env.REPORT_RECIPIENTS || process.env.NOTIFY_EMAILS || '',
    'metric.retentionDays': '30',
    'metric.reportIntervalMs': '10000',
    'smtp.host': process.env.SMTP_HOST || 'smtp.exmail.qq.com',
    'smtp.port': process.env.SMTP_PORT || '465',
    'smtp.user': process.env.SMTP_USER || '',
    'smtp.pass': process.env.SMTP_PASS || '',
    'smtp.from': process.env.SMTP_FROM || '',
    'notify.emails': process.env.NOTIFY_EMAILS || '',
    // 七牛（AK/SK 加密存储）
    'qiniu.ak': process.env.QINIU_AK || '',
    'qiniu.sk': process.env.QINIU_SK || '',
    'qiniu.domain': process.env.QINIU_DOMAIN || '',
    'qiniu.private': '0',
    'qiniu.bucketPrefix': process.env.QINIU_BUCKET_PREFIX || '',
    // 安全
    'security.sshRollbackMinutes': '10',
    'security.requireApproval': '1'
};

/** 需要加密落库的键 */
const SECRET_KEYS = new Set(['smtp.pass', 'qiniu.sk', 'qiniu.ak']);

const getSettingStmt = db.prepare('SELECT value FROM settings WHERE key = ?');
const setSettingStmt = db.prepare(
    'INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at'
);

/**
 * 播种：只在「键不存在」或「值为空字符串」且环境变量有值时写入。
 * 绝不覆盖已有非空值 —— 面板里改过的配置必须永远优先。
 */
function seedSettings() {
    let filled = 0;
    for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) {
        const row = getSettingStmt.get(k);
        if (!row) {
            const value = SECRET_KEYS.has(k) && v ? encrypt(v) : v;
            setSettingStmt.run(k, value, Date.now());
            if (v) filled++;
            continue;
        }
        if (String(row.value ?? '') === '' && v) {
            setSettingStmt.run(k, SECRET_KEYS.has(k) ? encrypt(v) : v, Date.now());
            filled++;
            console.log(`[db] 补全空配置项 ${k}（来自环境变量）`);
        }
    }
    return filled;
}

seedSettings();

/** 把历史明文密码升级为密文（一次性，幂等） */
function encryptLegacySecrets() {
    for (const k of SECRET_KEYS) {
        const row = getSettingStmt.get(k);
        if (row && row.value && !isEncrypted(row.value)) {
            setSettingStmt.run(k, encrypt(row.value), Date.now());
            console.log(`[db] 已加密历史明文配置 ${k}`);
        }
    }
}

encryptLegacySecrets();

function getSetting(key, fallback = '') {
    const row = getSettingStmt.get(key);
    if (!row || row.value === null || row.value === undefined) return fallback;
    if (SECRET_KEYS.has(key)) return decrypt(row.value);
    return row.value;
}

/** 原始（可能是密文）值，用于判断「是否已配置」而不泄密 */
function hasSettingValue(key) {
    const row = getSettingStmt.get(key);
    return !!(row && String(row.value ?? '') !== '');
}

function getSettings(prefix = '') {
    const rows = prefix
        ? db.prepare('SELECT key, value FROM settings WHERE key LIKE ?').all(prefix + '%')
        : db.prepare('SELECT key, value FROM settings').all();
    const out = {};
    for (const r of rows) out[r.key] = SECRET_KEYS.has(r.key) ? '' : r.value;
    return out;
}

function setSetting(key, value) {
    const v = SECRET_KEYS.has(key) ? encrypt(value) : String(value ?? '');
    setSettingStmt.run(key, v, Date.now());
}

/** 删除一个配置项（回到「未配置」状态） */
function unsetSetting(key) {
    db.prepare('DELETE FROM settings WHERE key = ?').run(key);
}

module.exports = {
    db,
    DB_FILE,
    getSetting,
    getSettings,
    setSetting,
    unsetSetting,
    hasSettingValue,
    DEFAULT_SETTINGS,
    SECRET_KEYS,
    schemaVersion(currentDb = db) {
        return currentVersion(currentDb);
    },
    LATEST_VERSION
};
