/**
 * 面板 API：认证 / 节点 / 指标 / 动作 / 告警 / 令牌 / 运维 / 审计 / 配置 / 邮件 / 对象存储
 *
 * v2.1 变更要点：
 *  - 审批、驳回、节点删除、配置修改一律 requireAdmin，且校验动作状态（B5/B6）
 *  - 指标降采样改用 SQL 分桶聚合，不再把 25 万行读进内存（B7）
 *  - 节点支持 grp/tags/enabled/软删除/批量操作/token 轮换
 *  - 新增邮件测试与 mail_log 查询
 *  - 新增七牛对象存储管理（AK/SK 加密存储，桶动态列举）
 *  - 登录验证码接口加限流（B13）
 */
'use strict';

const crypto = require('node:crypto');
const express = require('express');
const { db, getSetting, getSettings, setSetting, unsetSetting, hasSettingValue, schemaVersion, LATEST_VERSION } = require('../db');
const {
    requireAuth,
    requireAdmin,
    sendLoginCode,
    verifyLoginCode,
    setSessionCookie,
    clearSessionCookie,
    sessionFromReq,
    sha256,
    revokeSessions
} = require('../auth');
const alerter = require('../services/alerter');
const reporter = require('../services/reporter');
const mailer = require('../services/mailer');
const qiniu = require('../services/qiniu');
const { limiters } = require('../lib/ratelimit');
const { isValidEmail, parseEmails } = require('../lib/emails');

const router = express.Router();

function audit(req, action, target, detail) {
    db.prepare('INSERT INTO audit (actor, action, target, detail, ip, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(
        req.session ? req.session.email : 'anonymous',
        action,
        target || '',
        detail ? (typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 2000) : '',
        String(req.ip || '').slice(0, 60),
        Date.now()
    );
}

function safeJson(text, fallback = null) {
    try {
        const v = JSON.parse(text);
        return v && typeof v === 'object' ? v : fallback;
    } catch {
        return fallback;
    }
}

/** level1 账号看不到精确 IP（脱敏），level2 看全量 */
function maskIp(ip, level) {
    if (!ip) return '';
    if (level >= 2) return ip;
    if (ip.includes(':')) return ip.split(':').slice(0, 2).join(':') + ':****';
    const p = ip.split('.');
    // 保留网段，隐去主机位：10.0.0.5 → 10.0.0.*
    return p.length === 4 ? `${p[0]}.${p[1]}.${p[2]}.*` : ip;
}

/* ---------------- 认证 ---------------- */

router.post('/auth/send-code', limiters.sendCode, async (req, res) => {
    const email = String((req.body && req.body.email) || '').trim().toLowerCase();
    if (!isValidEmail(email)) return res.status(400).json({ ok: false, error: '邮箱格式不正确' });
    const r = await sendLoginCode(email, { ip: req.ip, ua: req.get('user-agent') });
    res.status(r.ok ? 200 : 400).json(r);
});

router.post('/auth/login', limiters.login, (req, res) => {
    const email = String((req.body && req.body.email) || '').trim().toLowerCase();
    const code = String((req.body && req.body.code) || '').trim();
    const r = verifyLoginCode(email, code, { ip: req.ip, ua: req.get('user-agent') });
    if (!r.ok) return res.status(400).json(r);
    setSessionCookie(res, r.sid);
    audit(req, 'auth.login', email);
    res.json({ ok: true, email: r.email, level: r.level, name: r.name || r.email.split('@')[0] });
});

router.get('/auth/me', (req, res) => {
    const s = sessionFromReq(req);
    if (!s) return res.status(401).json({ ok: false, error: '未登录' });
    res.json({ ok: true, email: s.email, level: s.level, name: s.name || s.email.split('@')[0] });
});

router.post('/auth/logout', (req, res) => {
    const s = sessionFromReq(req);
    if (s) db.prepare('DELETE FROM sessions WHERE id = ?').run(s.id);
    clearSessionCookie(res);
    res.json({ ok: true });
});

/* ---------------- 节点 ---------------- */

function nodeRow(s, level) {
    const m = db.prepare('SELECT * FROM metrics WHERE server_id = ? ORDER BY ts DESC LIMIT 1').get(s.id);
    const openAlerts = db.prepare("SELECT COUNT(*) c FROM alerts WHERE server_id = ? AND status = 'open'").get(s.id).c;
    const raw = m && m.raw ? safeJson(m.raw, {}) : null;
    return {
        id: s.id,
        hostname: s.hostname,
        label: s.label,
        os: s.os,
        arch: s.arch,
        status: s.status,
        enabled: s.enabled === undefined ? 1 : s.enabled,
        grp: s.grp || '',
        tags: s.tags ? safeJson(s.tags, []) : [],
        note: s.note || '',
        ip: maskIp(s.ip, level),
        ipLastSeen: maskIp(s.ip_last_seen, level),
        ipInternal: maskIp(s.ip_internal, level),
        ipPublic: maskIp(s.ip_public, level),
        caps: s.caps ? safeJson(s.caps, []) : [],
        lastSeenAt: s.last_seen_at,
        agentVersion: s.agent_version,
        createdAt: s.created_at,
        openAlerts,
        latest: m
            ? {
                  ts: m.ts,
                  cpu: m.cpu,
                  memPct: m.mem_pct,
                  memUsedMb: m.mem_used_mb,
                  memTotalMb: m.mem_total_mb,
                  memAvailMb: m.mem_avail_mb,
                  load1: m.load1,
                  diskPct: m.disk_pct,
                  netRxRate: m.net_rx_rate,
                  netTxRate: m.net_tx_rate,
                  uptimeSec: m.uptime_sec,
                  cores: raw && raw.cpu ? raw.cpu.cores : null,
                  disks: raw ? raw.disks || [] : [],
                  pm2: raw ? raw.pm2 || [] : [],
                  systemd: raw ? raw.systemd || null : null,
                  fail2ban: raw ? raw.fail2ban || null : null,
                  procs: raw ? raw.procs || [] : []
              }
            : null
    };
}

router.get('/servers', requireAuth, (req, res) => {
    const rows = db.prepare('SELECT * FROM servers WHERE deleted_at IS NULL ORDER BY id').all();
    res.json({ ok: true, servers: rows.map((s) => nodeRow(s, req.session.level)) });
});

router.get('/servers/:id', requireAuth, (req, res) => {
    const s = db.prepare('SELECT * FROM servers WHERE id = ? AND deleted_at IS NULL').get(Number(req.params.id));
    if (!s) return res.status(404).json({ ok: false, error: '节点不存在' });
    res.json({ ok: true, server: nodeRow(s, req.session.level) });
});

router.get('/servers/:id/metrics', requireAuth, (req, res) => {
    const id = Number(req.params.id);
    const hours = Math.min(Math.max(Number(req.query.hours) || 24, 1), 24 * 30);
    const since = Date.now() - hours * 3600 * 1000;
    // SQL 分桶聚合：最多 ~360 个点，永不把全量行读进内存
    const bucketMs = Math.max(60000, Math.floor((hours * 3600000) / 360));
    // 注意：better-sqlite3 绑定 Number 会以 REAL 传入，必须 CAST 成 INTEGER 才能正确分桶
    const rows = db
        .prepare(
            `SELECT CAST(ts / ? AS INTEGER) * ? AS ts,
                    ROUND(AVG(cpu), 2) AS cpu,
                    ROUND(AVG(mem_pct), 2) AS mem_pct,
                    ROUND(AVG(load1), 2) AS load1,
                    ROUND(MAX(disk_pct), 2) AS disk_pct,
                    ROUND(AVG(net_rx_rate), 0) AS net_rx_rate,
                    ROUND(AVG(net_tx_rate), 0) AS net_tx_rate
             FROM metrics
             WHERE server_id = ? AND ts >= ?
             GROUP BY CAST(ts / ? AS INTEGER)
             ORDER BY ts`
        )
        .all(bucketMs, bucketMs, id, since, bucketMs);
    const total = db.prepare('SELECT COUNT(*) c FROM metrics WHERE server_id = ? AND ts >= ?').get(id, since).c;
    res.json({ ok: true, points: rows, total, bucketMs });
});

router.get('/servers/:id/detail', requireAuth, (req, res) => {
    const id = Number(req.params.id);
    const s = db.prepare('SELECT * FROM servers WHERE id = ? AND deleted_at IS NULL').get(id);
    if (!s) return res.status(404).json({ ok: false, error: '节点不存在' });
    const m = db.prepare('SELECT * FROM metrics WHERE server_id = ? ORDER BY ts DESC LIMIT 1').get(id);
    const openAlerts = db.prepare("SELECT * FROM alerts WHERE server_id = ? AND status = 'open' ORDER BY id DESC LIMIT 20").all(id);
    res.json({
        ok: true,
        server: { ...nodeRow(s, req.session.level) },
        metrics: m && m.raw ? safeJson(m.raw, null) : null,
        alerts: openAlerts
    });
});

router.patch('/servers/:id', requireAuth, (req, res) => {
    const id = Number(req.params.id);
    const s = db.prepare('SELECT * FROM servers WHERE id = ? AND deleted_at IS NULL').get(id);
    if (!s) return res.status(404).json({ ok: false, error: '节点不存在' });
    const body = req.body || {};
    const fields = [];
    const args = [];
    const changed = {};

    if (body.label !== undefined) {
        fields.push('label = ?');
        args.push(String(body.label).slice(0, 80));
        changed.label = body.label;
    }
    if (body.note !== undefined) {
        fields.push('note = ?');
        args.push(String(body.note).slice(0, 1000));
        changed.note = body.note;
    }
    // 分组 / 标签 / 启停属于结构性变更，需要管理员
    const structural = ['grp', 'tags', 'enabled'].some((k) => body[k] !== undefined);
    if (structural && req.session.level < 2) return res.status(403).json({ ok: false, error: '需要管理员权限' });
    if (body.grp !== undefined) {
        fields.push('grp = ?');
        args.push(String(body.grp).slice(0, 40));
        changed.grp = body.grp;
    }
    if (body.tags !== undefined) {
        const tags = Array.isArray(body.tags) ? body.tags : String(body.tags || '').split(/[,，\s]+/).filter(Boolean);
        fields.push('tags = ?');
        args.push(JSON.stringify(tags.slice(0, 20).map((t) => String(t).slice(0, 24))));
        changed.tags = tags;
    }
    if (body.enabled !== undefined) {
        fields.push('enabled = ?');
        args.push(body.enabled ? 1 : 0);
        changed.enabled = !!body.enabled;
    }
    if (!fields.length) return res.status(400).json({ ok: false, error: '没有可更新的字段' });

    fields.push('updated_at = ?');
    args.push(Date.now(), id);
    db.prepare(`UPDATE servers SET ${fields.join(', ')} WHERE id = ?`).run(...args);

    audit(req, 'server.update', String(id), changed);
    res.json({ ok: true, server: nodeRow(db.prepare('SELECT * FROM servers WHERE id = ?').get(id), req.session.level) });
});

router.post('/servers/:id/rotate-token', requireAdmin, (req, res) => {
    const id = Number(req.params.id);
    const s = db.prepare('SELECT * FROM servers WHERE id = ? AND deleted_at IS NULL').get(id);
    if (!s) return res.status(404).json({ ok: false, error: '节点不存在' });
    const token = crypto.randomBytes(24).toString('hex');
    db.prepare('UPDATE servers SET token_hash = ?, updated_at = ? WHERE id = ?').run(sha256(token), Date.now(), id);
    audit(req, 'server.rotate-token', String(id));
    const master = (req.protocol + '://' + req.get('host')).replace(/\/+$/, '');
    res.json({
        ok: true,
        token,
        note: '新 Token 只显示一次。Agent 会自动检测到凭证失效并退出，需在该机器执行下面的命令完成换发：',
        command: `sudo bash -c 'curl -fsSL ${master}/install/agent.sh | bash -s -- --master ${master} --token ${token} --rotate'`
    });
});

router.delete('/servers/:id', requireAdmin, (req, res) => {
    const id = Number(req.params.id);
    const s = db.prepare('SELECT * FROM servers WHERE id = ? AND deleted_at IS NULL').get(id);
    if (!s) return res.status(404).json({ ok: false, error: '节点不存在' });
    // 软删除：保留历史指标与审计，物理清理交给 retention 任务（默认 30 天后）
    db.prepare("UPDATE servers SET deleted_at = ?, status = 'offline', enabled = 0, updated_at = ? WHERE id = ?").run(Date.now(), Date.now(), id);
    db.prepare("UPDATE alerts SET status = 'resolved', resolved_at = ? WHERE server_id = ? AND status = 'open'").run(Date.now(), id);
    audit(req, 'server.delete', String(id), { hostname: s.hostname });
    res.json({ ok: true, deleted: true, soft: true });
});

/** 批量操作：启用/停用/分组/删除 */
router.post('/servers/batch', requireAdmin, (req, res) => {
    const { ids, op, value } = req.body || {};
    const list = (Array.isArray(ids) ? ids : []).map(Number).filter((n) => Number.isInteger(n) && n > 0).slice(0, 200);
    if (!list.length) return res.status(400).json({ ok: false, error: '缺少节点 id 列表' });
    const inSql = list.map(() => '?').join(',');
    let affected = 0;
    if (op === 'enable' || op === 'disable') {
        affected = db.prepare(`UPDATE servers SET enabled = ?, updated_at = ? WHERE id IN (${inSql}) AND deleted_at IS NULL`).run(op === 'enable' ? 1 : 0, Date.now(), ...list).changes;
    } else if (op === 'group') {
        affected = db.prepare(`UPDATE servers SET grp = ?, updated_at = ? WHERE id IN (${inSql}) AND deleted_at IS NULL`).run(String(value || '').slice(0, 40), Date.now(), ...list).changes;
    } else if (op === 'delete') {
        affected = db.prepare(`UPDATE servers SET deleted_at = ?, enabled = 0, status = 'offline', updated_at = ? WHERE id IN (${inSql}) AND deleted_at IS NULL`).run(Date.now(), Date.now(), ...list).changes;
        db.prepare(`UPDATE alerts SET status = 'resolved', resolved_at = ? WHERE status = 'open' AND server_id IN (${inSql})`).run(Date.now(), ...list);
    } else {
        return res.status(400).json({ ok: false, error: 'op 只支持 enable/disable/group/delete' });
    }
    audit(req, 'server.batch', op, { ids: list, value: value ?? null, affected });
    res.json({ ok: true, affected });
});

/* ---------------- 安装令牌（一键接入） ---------------- */

router.post('/install-tokens', requireAuth, (req, res) => {
    const ttlMinutes = Math.min(Math.max(Number((req.body && req.body.ttlMinutes) || 10), 1), 120);
    const token = crypto.randomBytes(24).toString('hex');
    const info = db
        .prepare('INSERT INTO install_tokens (token_hash, expires_at, created_by, created_at) VALUES (?, ?, ?, ?)')
        .run(sha256(token), Date.now() + ttlMinutes * 60000, req.session.email, Date.now());
    audit(req, 'token.create', String(info.lastInsertRowid), { ttlMinutes });
    const master = (req.body && req.body.master) || (req.protocol + '://' + req.get('host'));
    res.json({
        ok: true,
        token,
        expiresAt: Date.now() + ttlMinutes * 60000,
        command: `curl -fsSL ${master.replace(/\/+$/, '')}/install/agent.sh | sudo bash -s -- --master ${master.replace(/\/+$/, '')} --token ${token}`
    });
});

router.get('/install-tokens', requireAuth, (req, res) => {
    const rows = db.prepare('SELECT id, expires_at, used_at, used_server_id, created_by, created_at FROM install_tokens ORDER BY id DESC LIMIT 20').all();
    res.json({ ok: true, tokens: rows });
});

/* ---------------- 动作（白名单 + 审批） ---------------- */

/** 只读动作：无需审批（仍全量审计）。注意：参数在白名单校验由 Agent 侧再次执行 */
const READONLY_ACTIONS = new Set(['log.tail', 'log.list', 'system.info', 'file.list', 'file.read', 'file.download']);
/** 允许动作类型（与 Agent 白名单一致） */
const ALLOWED_ACTIONS = new Set([
    'service.restart',
    'service.start',
    'service.stop',
    'pm2.restart',
    'log.tail',
    'log.list',
    'disk.cleanup',
    'fail2ban.ban',
    'fail2ban.unban',
    'fail2ban.jail',
    'ssh.harden',
    'ssh.confirm',
    'file.list',
    'file.read',
    'file.download',
    'system.info'
]);

router.get('/actions', requireAuth, (req, res) => {
    const limit = Math.min(Number(req.query.limit) || 50, 200);
    const serverId = Number(req.query.serverId) || 0;
    const status = String(req.query.status || '');
    let sql = 'SELECT * FROM actions';
    const where = [];
    const args = [];
    if (serverId) {
        where.push('server_id = ?');
        args.push(serverId);
    }
    if (status) {
        where.push('status = ?');
        args.push(status);
    }
    if (where.length) sql += ' WHERE ' + where.join(' AND ');
    sql += ' ORDER BY id DESC LIMIT ?';
    args.push(limit);
    res.json({ ok: true, actions: db.prepare(sql).all(...args) });
});

router.get('/actions/:id', requireAuth, (req, res) => {
    const row = db.prepare('SELECT * FROM actions WHERE id = ?').get(Number(req.params.id));
    if (!row) return res.status(404).json({ ok: false, error: '动作不存在' });
    res.json({ ok: true, action: row });
});

router.post('/actions', requireAuth, (req, res) => {
    const { serverId, type, params, reason } = req.body || {};
    if (!serverId || !type) return res.status(400).json({ ok: false, error: '缺少 serverId 或 type' });
    if (!ALLOWED_ACTIONS.has(String(type))) return res.status(400).json({ ok: false, error: '不支持的动作类型：' + type });
    const s = db.prepare('SELECT * FROM servers WHERE id = ? AND deleted_at IS NULL').get(Number(serverId));
    if (!s) return res.status(404).json({ ok: false, error: '节点不存在' });
    if (!s.enabled) return res.status(400).json({ ok: false, error: '该节点已停用，请先启用' });
    // 只读动作免审批；破坏性动作默认需审批，但 security.requireApproval=0 时直通（同样写审计）
    const readonly = READONLY_ACTIONS.has(String(type));
    const skipApproval = !readonly && String(getSetting('security.requireApproval') || '1') === '0';
    const auto = readonly || skipApproval;
    const info = db
        .prepare(
            `INSERT INTO actions (server_id, type, params, status, reason, requested_by, created_at, approved_by, approved_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
            Number(serverId),
            String(type),
            JSON.stringify(params || {}),
            auto ? 'approved' : 'pending',
            String(reason || '').slice(0, 500),
            req.session.email,
            Date.now(),
            auto ? (readonly ? 'system:auto' : 'system:approval-disabled') : null,
            auto ? Date.now() : null
        );
    audit(req, auto ? (readonly ? 'action.auto' : 'action.direct') : 'action.request', `${serverId}/${type}`, params);
    res.json({ ok: true, id: info.lastInsertRowid, status: auto ? 'approved' : 'pending', auto, readonly });
});

router.post('/actions/:id/approve', requireAdmin, (req, res) => {
    const id = Number(req.params.id);
    const a = db.prepare('SELECT * FROM actions WHERE id = ?').get(id);
    if (!a) return res.status(404).json({ ok: false, error: '动作不存在' });
    if (a.status !== 'pending') return res.status(400).json({ ok: false, error: '该动作当前状态不可审批：' + a.status });
    // 双人闭环：仅当运维人数 > 1 时禁止自审（单人环境仍可用，但审计标注）
    const operatorCount = db.prepare('SELECT COUNT(*) c FROM operators WHERE active = 1').get().c;
    const self = a.requested_by === req.session.email;
    if (operatorCount > 1 && self) return res.status(403).json({ ok: false, error: '申请人不能审批自己的动作（请由其他运维审批）' });
    const r = db.prepare("UPDATE actions SET status = 'approved', approved_by = ?, approved_at = ? WHERE id = ? AND status = 'pending'").run(req.session.email, Date.now(), id);
    if (r.changes !== 1) return res.status(409).json({ ok: false, error: '动作状态已被他人改变，请刷新' });
    audit(req, 'action.approve', `${a.server_id}/${a.type}`, { id, selfApproved: self });
    res.json({ ok: true, id, status: 'approved' });
});

router.post('/actions/:id/reject', requireAdmin, (req, res) => {
    const id = Number(req.params.id);
    const a = db.prepare('SELECT * FROM actions WHERE id = ?').get(id);
    if (!a) return res.status(404).json({ ok: false, error: '动作不存在' });
    if (a.status !== 'pending') return res.status(400).json({ ok: false, error: '该动作当前状态不可驳回：' + a.status });
    const r = db.prepare("UPDATE actions SET status = 'rejected', approved_by = ?, approved_at = ? WHERE id = ? AND status = 'pending'").run(req.session.email, Date.now(), id);
    if (r.changes !== 1) return res.status(409).json({ ok: false, error: '动作状态已被他人改变，请刷新' });
    audit(req, 'action.reject', `${a.server_id}/${a.type}`, { id, note: (req.body && req.body.note) || '' });
    res.json({ ok: true });
});

/* ---------------- 告警 ---------------- */

router.get('/alerts', requireAuth, (req, res) => {
    const status = String(req.query.status || 'open');
    const limit = Math.min(Number(req.query.limit) || 100, 300);
    const serverId = Number(req.query.serverId) || 0;
    const rows =
        status === 'all'
            ? db.prepare('SELECT * FROM alerts ORDER BY id DESC LIMIT ?').all(limit)
            : db.prepare('SELECT * FROM alerts WHERE status = ? ORDER BY id DESC LIMIT ?').all(status, limit);
    const servers = db.prepare('SELECT id, hostname, label, grp FROM servers').all();
    const map = Object.fromEntries(servers.map((s) => [s.id, s]));
    const list = rows.filter((a) => !serverId || a.server_id === serverId).map((a) => ({ ...a, server: map[a.server_id] || null }));
    res.json({ ok: true, alerts: list });
});

router.post('/alerts/:id/resolve', requireAuth, (req, res) => {
    const id = Number(req.params.id);
    db.prepare("UPDATE alerts SET status = 'resolved', resolved_at = ? WHERE id = ? AND status = 'open'").run(Date.now(), id);
    audit(req, 'alert.resolve', String(id));
    res.json({ ok: true });
});

router.post('/alerts/resolve-all', requireAdmin, (req, res) => {
    const r = db.prepare("UPDATE alerts SET status = 'resolved', resolved_at = ? WHERE status = 'open'").run(Date.now());
    audit(req, 'alert.resolve-all', '', { count: r.changes });
    res.json({ ok: true, resolved: r.changes });
});

/* ---------------- 运维人员 ---------------- */

const operatorSelect = 'SELECT id, email, name, level, active, created_at FROM operators ORDER BY id';

router.get('/operators', requireAuth, (req, res) => {
    res.json({ ok: true, operators: db.prepare(operatorSelect).all() });
});

router.post('/operators', requireAdmin, (req, res) => {
    const { email, name, level } = req.body || {};
    const mail = String(email || '').trim().toLowerCase();
    if (!isValidEmail(mail)) return res.status(400).json({ ok: false, error: '邮箱格式不正确' });
    try {
        const info = db
            .prepare('INSERT INTO operators (email, name, level, active, created_at) VALUES (?, ?, ?, 1, ?)')
            .run(mail, String(name || '').slice(0, 40), Math.min(Math.max(Number(level) || 1, 1), 2), Date.now());
        audit(req, 'operator.create', mail, { level });
        res.json({ ok: true, id: info.lastInsertRowid });
    } catch {
        res.status(400).json({ ok: false, error: '该邮箱已存在' });
    }
});

router.patch('/operators/:id', requireAdmin, (req, res) => {
    const id = Number(req.params.id);
    const row = db.prepare('SELECT * FROM operators WHERE id = ?').get(id);
    if (!row) return res.status(404).json({ ok: false, error: '运维不存在' });
    const body = req.body || {};
    const fields = [];
    const args = [];
    if (body.name !== undefined) {
        fields.push('name = ?');
        args.push(String(body.name).slice(0, 40));
    }
    if (body.level !== undefined) {
        const level = Math.min(Math.max(Number(body.level) || 1, 1), 2);
        // 降权前必须保证仍有一名 admin
        if (row.level >= 2 && level < 2) {
            const admins = db.prepare('SELECT COUNT(*) c FROM operators WHERE active = 1 AND level >= 2').get().c;
            if (admins <= 1) return res.status(400).json({ ok: false, error: '至少保留一名管理员' });
        }
        fields.push('level = ?');
        args.push(level);
    }
    if (body.active !== undefined) {
        const active = body.active ? 1 : 0;
        if (row.level >= 2 && !active) {
            const admins = db.prepare('SELECT COUNT(*) c FROM operators WHERE active = 1 AND level >= 2').get().c;
            if (admins <= 1) return res.status(400).json({ ok: false, error: '至少保留一名启用的管理员' });
        }
        fields.push('active = ?');
        args.push(active);
        if (!active) revokeSessions(row.email);
    }
    if (!fields.length) return res.status(400).json({ ok: false, error: '没有可更新的字段' });
    args.push(id);
    db.prepare(`UPDATE operators SET ${fields.join(', ')} WHERE id = ?`).run(...args);
    audit(req, 'operator.update', row.email, body);
    res.json({ ok: true });
});

router.delete('/operators/:id', requireAdmin, (req, res) => {
    const id = Number(req.params.id);
    const row = db.prepare('SELECT * FROM operators WHERE id = ?').get(id);
    if (!row) return res.status(404).json({ ok: false, error: '不存在' });
    const count = db.prepare('SELECT COUNT(*) c FROM operators WHERE active = 1').get().c;
    if (count <= 1) return res.status(400).json({ ok: false, error: '至少保留一名运维' });
    if (row.level >= 2) {
        const admins = db.prepare('SELECT COUNT(*) c FROM operators WHERE active = 1 AND level >= 2').get().c;
        if (admins <= 1) return res.status(400).json({ ok: false, error: '至少保留一名管理员' });
    }
    db.prepare('DELETE FROM operators WHERE id = ?').run(id);
    revokeSessions(row.email);
    audit(req, 'operator.delete', row.email);
    res.json({ ok: true });
});

/* ---------------- 审计 ---------------- */

router.get('/audit', requireAuth, (req, res) => {
    const limit = Math.min(Number(req.query.limit) || 100, 500);
    res.json({ ok: true, audit: db.prepare('SELECT * FROM audit ORDER BY id DESC LIMIT ?').all(limit) });
});

/* ---------------- 配置 ---------------- */

/** 允许通过 API 写入的配置前缀 */
const SETTING_PREFIXES = ['alert', 'metric', 'smtp', 'notify', 'report', 'storage', 'security', 'qiniu'];
const SECRET_SETTINGS = new Set(['smtp.pass', 'qiniu.sk', 'qiniu.ak']);

router.get('/settings', requireAuth, (req, res) => {
    const all = getSettings();
    for (const k of SECRET_SETTINGS) if (all[k]) all[k] = '******';
    const out = { ...all };
    // 只读状态字段（不可写）
    out['_meta.schemaVersion'] = schemaVersion();
    out['_meta.latestVersion'] = LATEST_VERSION;
    out['_meta.mailReady'] = mailer.status().ready;
    out['_meta.qiniuReady'] = qiniu.status().ready;
    res.json({ ok: true, settings: out, secretKeys: [...SECRET_SETTINGS] });
});

router.put('/settings', requireAdmin, (req, res) => {
    const patch = (req.body && req.body.settings) || {};
    const written = [];
    const skipped = [];
    for (const [k, v] of Object.entries(patch)) {
        if (k.startsWith('_meta.')) continue;
        if (!SETTING_PREFIXES.some((p) => k.startsWith(p + '.'))) {
            skipped.push(k);
            continue;
        }
        if (SECRET_SETTINGS.has(k) && String(v) === '******') continue;
        if (v === null || v === undefined) {
            unsetSetting(k);
        } else {
            setSetting(k, String(v));
        }
        written.push(k);
    }
    audit(req, 'settings.update', '', { keys: written, skipped });
    res.json({ ok: true, written, skipped });
});

/** 邮件诊断：返回配置完整性 + 最近发信记录 + 可选实发测试 */
router.get('/mail/status', requireAuth, (req, res) => {
    res.json({ ok: true, ...mailer.status(), recent: mailer.recentLogs(20) });
});

router.post('/mail/test', requireAdmin, async (req, res) => {
    const to = String((req.body && req.body.to) || '').trim() || parseEmails(getSetting('notify.emails')).join(',');
    const targets = parseEmails(to);
    if (!targets.length) return res.status(400).json({ ok: false, error: '请填写收件邮箱' });
    const verify = await mailer.verify();
    const r = await mailer.sendTest(targets.join(','));
    audit(req, 'mail.test', targets.join(','), { ok: r.ok, verify });
    res.status(r.ok ? 200 : 500).json({ ok: r.ok, verify, ...r });
});

router.get('/mail/log', requireAuth, (req, res) => {
    const limit = Math.min(Number(req.query.limit) || 50, 200);
    res.json({ ok: true, logs: mailer.recentLogs(limit) });
});

/* ---------------- 对象存储（七牛） ---------------- */

router.get('/storage/status', requireAuth, async (req, res) => {
    const st = qiniu.status();
    res.json({ ok: true, ...st });
});

router.get('/storage/buckets', requireAuth, async (req, res) => {
    const r = await qiniu.listBuckets();
    res.status(r.ok ? 200 : 500).json(r);
});

router.get('/storage/objects', requireAuth, async (req, res) => {
    const bucket = String(req.query.bucket || '');
    const prefix = String(req.query.prefix || '');
    const limit = Math.min(Math.max(Number(req.query.limit) || 100, 1), 1000);
    const marker = String(req.query.marker || '');
    if (!bucket) return res.status(400).json({ ok: false, error: '缺少 bucket' });
    const r = await qiniu.listObjects(bucket, { prefix, limit, marker });
    res.status(r.ok ? 200 : 500).json(r);
});

router.get('/storage/sign', requireAuth, (req, res) => {
    const bucket = String(req.query.bucket || '');
    const key = String(req.query.key || '');
    if (!bucket || !key) return res.status(400).json({ ok: false, error: '缺少 bucket 或 key' });
    const r = qiniu.downloadUrl(bucket, key, Math.min(Math.max(Number(req.query.expires) || 3600, 60), 86400));
    res.status(r.ok ? 200 : 500).json(r);
});

router.post('/storage/delete', requireAuth, async (req, res) => {
    const { bucket, keys, soft } = req.body || {};
    const list = (Array.isArray(keys) ? keys : [String(keys || '')]).filter(Boolean).slice(0, 1000);
    if (!bucket || !list.length) return res.status(400).json({ ok: false, error: '缺少 bucket 或 keys' });
    const r = await qiniu.remove(bucket, list, { soft: soft !== false });
    audit(req, 'storage.delete', bucket, { count: list.length, soft: soft !== false });
    res.status(r.ok ? 200 : 500).json(r);
});

router.post('/storage/purge-cdn', requireAdmin, async (req, res) => {
    const { urls } = req.body || {};
    const r = await qiniu.refreshCdn(Array.isArray(urls) ? urls : []);
    audit(req, 'storage.purge-cdn', '', { count: (urls || []).length, ok: r.ok });
    res.status(r.ok ? 200 : 500).json(r);
});

router.post('/storage/usage', requireAuth, async (req, res) => {
    const bucket = String((req.body && req.body.bucket) || '');
    if (!bucket) return res.status(400).json({ ok: false, error: '缺少 bucket' });
    const r = await qiniu.usage(bucket);
    res.status(r.ok ? 200 : 500).json(r);
});

router.post('/storage/bucket-meta', requireAuth, (req, res) => {
    const { name, note, hidden, isPrivate, domain } = req.body || {};
    if (!name) return res.status(400).json({ ok: false, error: '缺少桶名' });
    const row = qiniu.saveBucketMeta(String(name), { note, hidden, isPrivate, domain });
    audit(req, 'storage.bucket-meta', String(name), row);
    res.json({ ok: true, bucket: row });
});

/* ---------------- 报表 ---------------- */

router.get('/report/preview', requireAuth, (req, res) => {
    res.json({ ok: true, ...reporter.collectSummary() });
});

router.get('/report/preview-html', requireAuth, (req, res) => {
    const weekly = String(getSetting('report.frequency') || 'daily') === 'weekly';
    const sum = reporter.collectSummary(weekly ? 7 : 1);
    res.type('html').send(reporter.renderHtml(sum, { weekly }));
});

router.post('/report/send', requireAdmin, async (req, res) => {
    const to = String((req.body && req.body.to) || '').trim();
    const r = await reporter.sendReport({ force: true, to: to || undefined });
    audit(req, 'report.send', to, { ok: r.ok, sent: r.sent, failed: r.failed });
    res.status(r.ok ? 200 : 500).json(r);
});

router.post('/report/test-alert', requireAdmin, async (req, res) => {
    const to = String((req.body && req.body.to) || '').trim();
    const r = await alerter.sendTestAlert(to || undefined);
    audit(req, 'alert.test', to, { ok: r.ok });
    res.status(r.ok ? 200 : 500).json(r);
});

/* ---------------- 概览统计 ---------------- */

router.get('/stats', requireAuth, (req, res) => {
    const servers = db.prepare('SELECT COUNT(*) c FROM servers WHERE deleted_at IS NULL').get().c;
    const online = db.prepare("SELECT COUNT(*) c FROM servers WHERE status = 'online' AND deleted_at IS NULL AND enabled = 1").get().c;
    const openAlerts = db.prepare("SELECT COUNT(*) c FROM alerts WHERE status = 'open'").get().c;
    const pendingActions = db.prepare("SELECT COUNT(*) c FROM actions WHERE status = 'pending'").get().c;
    const metricsCount = db.prepare('SELECT COUNT(*) c FROM metrics').get().c;
    const groups = db.prepare("SELECT COUNT(DISTINCT grp) c FROM servers WHERE deleted_at IS NULL AND grp != ''").get().c;
    res.json({ ok: true, servers, online, openAlerts, pendingActions, metricsCount, groups });
});

module.exports = router;
