/**
 * Agent 接入路由：注册 / 上报 / 心跳 / 命令通道 / 动作结果
 *
 * 认证：X-Agent-Token（安装时一次性 Token，注册后写回服务器专属 token）
 *
 * v2.1 新增：
 *  - GET /commands：长轮询命令通道（动作秒级下发，替代「搭着 10s 心跳捎带」）
 *  - 动作超时回收（reapStale），避免动作卡在 running 永久占用
 *  - 上报即自动关闭离线告警
 *  - 记录 Agent 观测到的内外网地址（运维定位用）
 */
'use strict';

const crypto = require('node:crypto');
const express = require('express');
const { db, getSetting } = require('../db');
const alerter = require('../services/alerter');
const { sha256 } = require('../auth');

const router = express.Router();

const ACTION_TIMEOUT_MS = 180000; // 动作最长执行 3 分钟，超时置失败
const MAX_ACTIONS_PER_POLL = 5;

function bearer(req) {
    return String(req.headers['x-agent-token'] || req.query.token || '');
}

function serverByToken(token) {
    if (!token) return null;
    return db.prepare('SELECT * FROM servers WHERE token_hash = ? AND deleted_at IS NULL').get(sha256(token));
}

function clientIp(req) {
    const raw = req.ip || (req.socket && req.socket.remoteAddress) || '';
    return String(raw).replace(/^::ffff:/, '').slice(0, 60);
}

function isPrivateIp(ip) {
    return /^10\./.test(ip) || /^192\.168\./.test(ip) || /^172\.(1[6-9]|2\d|3[01])\./.test(ip) || /^169\.254\./.test(ip) || ip === '::1' || ip === '127.0.0.1';
}

/** 从上报内容里取根分区使用率 */
function rootDiskPct(metrics) {
    const list = (metrics && metrics.disks) || [];
    const root = list.find((d) => d.mount === '/') || list[0];
    return root ? Number(root.pct) : 0;
}

function safeJson(text, fallback = {}) {
    try {
        const v = JSON.parse(text);
        return v && typeof v === 'object' ? v : fallback;
    } catch {
        return fallback;
    }
}

/* ---------------- 注册 ---------------- */

router.post('/register', (req, res) => {
    const token = bearer(req);
    if (!token) return res.status(401).json({ ok: false, error: '缺少 Token' });

    const { hostname = '', os = '', arch = '', agentVersion = '', addresses = null } = req.body || {};
    const ip = clientIp(req);

    // 1) 优先当作安装令牌（一次性）
    const row = db.prepare('SELECT * FROM install_tokens WHERE token_hash = ?').get(sha256(token));
    if (row) {
        if (row.used_at) return res.status(403).json({ ok: false, error: '安装令牌已被使用' });
        if (row.expires_at < Date.now()) return res.status(403).json({ ok: false, error: '安装令牌已过期' });

        const serverToken = crypto.randomBytes(24).toString('hex');
        const internal = addresses && Array.isArray(addresses.internal) ? addresses.internal[0] || '' : '';
        const info = db
            .prepare(
                `INSERT INTO servers (hostname, label, os, arch, agent_version, token_hash, status, last_seen_at, created_at, updated_at,
                                      ip, ip_last_seen, ip_internal, ip_public, enabled, grp)
                 VALUES (?, ?, ?, ?, ?, ?, 'online', ?, ?, ?, ?, ?, ?, ?, 1, '')`
            )
            .run(
                hostname,
                hostname,
                `${os && os.os ? os.os : os} ${arch}`.trim(),
                arch,
                agentVersion,
                sha256(serverToken),
                Date.now(),
                Date.now(),
                Date.now(),
                ip,
                ip,
                internal,
                isPrivateIp(ip) ? '' : ip
            );
        const serverId = info.lastInsertRowid;
        db.prepare('UPDATE install_tokens SET used_at = ?, used_server_id = ? WHERE id = ?').run(Date.now(), serverId, row.id);

        console.log(`[agent] 新节点注册 #${serverId} ${hostname} from ${ip}`);
        return res.json({
            ok: true,
            serverId,
            token: serverToken,
            intervalMs: Number(getSetting('metric.reportIntervalMs') || 10000),
            commandPoll: true
        });
    }

    // 2) 已注册服务器重连
    const s = serverByToken(token);
    if (!s) return res.status(401).json({ ok: false, error: 'Token 无效' });
    db.prepare("UPDATE servers SET status = 'online', last_seen_at = ?, ip_last_seen = ? WHERE id = ?").run(Date.now(), ip, s.id);
    alerter.markSeen(s.id);
    return res.json({ ok: true, serverId: s.id, token, intervalMs: Number(getSetting('metric.reportIntervalMs') || 10000), commandPoll: true });
});

/* ---------------- 上报 ---------------- */

router.post('/report', (req, res) => {
    const s = serverByToken(bearer(req));
    if (!s) return res.status(401).json({ ok: false, error: 'Token 无效' });

    const { metrics } = req.body || {};
    if (!metrics || typeof metrics !== 'object') return res.status(400).json({ ok: false, error: '缺少 metrics' });

    const ts = Number(metrics.ts) || Date.now();
    const cpu = metrics.cpu || {};
    const mem = metrics.mem || {};
    const load = metrics.load || {};
    const net = metrics.net || {};
    const ip = clientIp(req);

    db.prepare(
        `INSERT INTO metrics (server_id, ts, cpu, mem_pct, mem_used_mb, mem_total_mb, mem_avail_mb, load1, disk_pct, net_rx_rate, net_tx_rate, uptime_sec, raw)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
        s.id,
        ts,
        Number(cpu.usage) || 0,
        Number(mem.pct) || 0,
        Number(mem.usedMb) || 0,
        Number(mem.totalMb) || 0,
        Number(mem.availMb) || 0,
        Number(load.load1) || 0,
        rootDiskPct(metrics),
        Number(net.rxRate) || 0,
        Number(net.txRate) || 0,
        Number(metrics.uptimeSec) || 0,
        JSON.stringify(metrics)
    );

    const addr = metrics.netAddr || {};
    const internal = (Array.isArray(addr.internal) && addr.internal[0]) || s.ip_internal || '';
    const pub = (Array.isArray(addr.public) && addr.public[0]) || (isPrivateIp(ip) ? s.ip_public || '' : ip);

    db.prepare(
        `UPDATE servers SET status = 'online', last_seen_at = ?, os = ?, agent_version = ?, hostname = ?,
                ip_last_seen = ?, ip_internal = ?, ip_public = ?, caps = ?, updated_at = ?
         WHERE id = ?`
    ).run(
        Date.now(),
        (metrics.os && metrics.os.os) || s.os,
        metrics.agentVersion || s.agent_version,
        (metrics.os && metrics.os.hostname) || s.hostname,
        ip,
        internal,
        pub,
        JSON.stringify(Array.isArray(metrics.caps) ? metrics.caps : []),
        Date.now(),
        s.id
    );

    alerter.evaluate(s, metrics);
    alerter.markSeen(s.id);

    // 兼容老 Agent：上报响应仍可捎带动作（新 Agent 走 /commands 长轮询）
    const actions = db
        .prepare("SELECT * FROM actions WHERE server_id = ? AND status = 'approved' ORDER BY id LIMIT ?")
        .all(s.id, 3)
        .map((a) => {
            db.prepare("UPDATE actions SET status = 'running', started_at = ? WHERE id = ?").run(Date.now(), a.id);
            return { id: a.id, type: a.type, params: safeJson(a.params), createdAt: a.approved_at || a.created_at };
        });

    res.json({ ok: true, actions, intervalMs: Number(getSetting('metric.reportIntervalMs') || 10000), commandPoll: true });
});

/* ---------------- 心跳（轻量，不写指标） ---------------- */

router.post('/heartbeat', (req, res) => {
    const s = serverByToken(bearer(req));
    if (!s) return res.status(401).json({ ok: false, error: 'Token 无效' });
    db.prepare("UPDATE servers SET status = 'online', last_seen_at = ?, ip_last_seen = ? WHERE id = ?").run(Date.now(), clientIp(req), s.id);
    alerter.markSeen(s.id);
    res.json({ ok: true, intervalMs: Number(getSetting('metric.reportIntervalMs') || 10000), commandPoll: true });
});

/* ---------------- 命令通道（长轮询） ---------------- */

function claimActions(serverId, limit = MAX_ACTIONS_PER_POLL) {
    const rows = db
        .prepare("SELECT * FROM actions WHERE server_id = ? AND status = 'approved' ORDER BY id LIMIT ?")
        .all(serverId, limit);
    if (!rows.length) return [];
    const mark = db.prepare("UPDATE actions SET status = 'running', started_at = ? WHERE id = ? AND status = 'approved'");
    const claimed = [];
    for (const a of rows) {
        if (mark.run(Date.now(), a.id).changes === 1) {
            claimed.push({ id: a.id, type: a.type, params: safeJson(a.params), createdAt: a.approved_at || a.created_at });
        }
    }
    return claimed;
}

router.get('/commands', async (req, res) => {
    const s = serverByToken(bearer(req));
    if (!s) return res.status(401).json({ ok: false, error: 'Token 无效' });

    const waitSec = Math.min(Math.max(Number(req.query.wait) || 0, 0), 25);
    const deadline = Date.now() + waitSec * 1000;

    db.prepare("UPDATE servers SET status = 'online', last_seen_at = ? WHERE id = ?").run(Date.now(), s.id);

    for (;;) {
        const actions = claimActions(s.id);
        if (actions.length) return res.json({ ok: true, actions });
        if (Date.now() >= deadline) return res.json({ ok: true, actions: [] });
        await new Promise((r) => setTimeout(r, 1000));
    }
});

/* ---------------- 动作结果 ---------------- */

router.post('/action-result', (req, res) => {
    const s = serverByToken(bearer(req));
    if (!s) return res.status(401).json({ ok: false, error: 'Token 无效' });
    const { actionId, ok, output } = req.body || {};
    if (!actionId) return res.status(400).json({ ok: false, error: '缺少 actionId' });

    const action = db.prepare('SELECT * FROM actions WHERE id = ? AND server_id = ?').get(Number(actionId), s.id);
    if (!action) return res.status(404).json({ ok: false, error: '动作不存在' });
    if (action.status === 'done' || action.status === 'failed') return res.json({ ok: true, duplicate: true });

    db.prepare("UPDATE actions SET status = ?, finished_at = ?, output = ?, error = ? WHERE id = ?").run(
        ok ? 'done' : 'failed',
        Date.now(),
        String(output || '').slice(0, 100000),
        ok ? null : String(output || '').slice(0, 2000),
        action.id
    );
    db.prepare('INSERT INTO audit (actor, action, target, detail, ip, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(
        'agent:' + s.id,
        'action.result',
        action.type,
        `${ok ? '成功' : '失败'}：${String(output || '').slice(0, 300)}`,
        '',
        Date.now()
    );
    res.json({ ok: true });
});

/** 回收卡死的动作（由主控定时任务调用） */
function reapStale(olderThanMs = ACTION_TIMEOUT_MS) {
    const cutoff = Date.now() - olderThanMs;
    const rows = db.prepare("SELECT id FROM actions WHERE status = 'running' AND COALESCE(started_at, approved_at, created_at) < ?").all(cutoff);
    if (!rows.length) return 0;
    const upd = db.prepare("UPDATE actions SET status = 'failed', finished_at = ?, error = ? WHERE id = ? AND status = 'running'");
    for (const r of rows) upd.run(Date.now(), '执行超时：Agent 未回传结果（可能已断线，请检查节点状态）', r.id);
    console.log(`[agent] 回收超时动作 ${rows.length} 个`);
    return rows.length;
}

module.exports = router;
module.exports.reapStale = reapStale;
