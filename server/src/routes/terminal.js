/**
 * 远程终端（Web Terminal）
 *
 * 为什么不直接开 WebSocket 到节点：
 *  - Agent 只主动出站、不监听端口（安全模型不变）
 *  - 因此走「动作队列」：面板写入 term.input → Agent 长轮询取走执行 → 结果回传
 *  - 面板轮询 /output 增量拿输出，端到端延迟约 1 秒，足够运维排障
 *
 * 权限：全部 requireAdmin（终端等于 root shell）；每条命令都进审计。
 */
'use strict';

const crypto = require('node:crypto');
const express = require('express');
const { db } = require('../db');
const { requireAuth, requireAdmin } = require('../auth');
const { runAction, parseOutput } = require('../lib/actionrun');

const router = express.Router();

const SHELLS = new Set(['bash', 'sh']);
const IDLE_CLOSE_MS = 30 * 60 * 1000;
const MAX_OUTPUT_PER_POLL = 200000;

function audit(req, action, target, detail) {
    db.prepare('INSERT INTO audit (actor, action, target, detail, ip, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(
        req.session ? req.session.email : 'anonymous',
        action,
        String(target || ''),
        detail ? (typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 2000) : '',
        String(req.ip || '').slice(0, 60),
        Date.now()
    );
}

function getTerminal(id) {
    return db.prepare('SELECT * FROM terminals WHERE id = ?').get(String(id || ''));
}

/**
 * 清掉无 PTY 的 shell 产生的噪音：
 * - OSC 标题序列（bash 会自己设窗口标题，形如 ESC ] 0 ; user@host: cwd BEL）
 * - 其余 ANSI 转义（颜色/光标）
 * - 作业控制告警（没有 tty 时 bash 必然抱怨，属于噪音）
 * - 其余不可见控制字符
 */
function sanitizeShot(text) {
    return String(text)
        .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
        .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
        .replace(/\x1b[@-Z\\-_]/g, '')
        .replace(/^bash: (?:无法设定终端进程组|此 shell 中无任务控制).*$\n?/gm, '')
        .replace(/^bash: (?:cannot set terminal process group|no job control in this shell).*$\n?/gm, '')
        // 提示符（user@host:cwd# / user@host:cwd$）：前端已经有 "$ cmd" 行，留着只会重复刷屏
        .replace(/[\w.-]+@[\w.-]+:[^\n#$]*[#$]\s?/g, '')
        .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '');
}

/** 去掉 shell 回显出来的那行命令（我们自己已经打过 "$ cmd"） */
function stripEcho(out, cmd) {
    if (!cmd) return out;
    const escaped = cmd.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return String(out).replace(new RegExp('^\\s*' + escaped + '\\s*\\n'), '');
}

function appendChunk(terminalId, text, stream = 'out') {
    if (!text) return 0;
    const last = db.prepare('SELECT MAX(seq) AS s FROM terminal_chunks WHERE terminal_id = ?').get(terminalId);
    const seq = Number(last && last.s ? last.s : 0) + 1;
    db.prepare('INSERT INTO terminal_chunks (terminal_id, seq, stream, data, created_at) VALUES (?, ?, ?, ?, ?)').run(
        terminalId,
        seq,
        stream,
        stream === 'out' ? sanitizeShot(text).slice(0, 100000) : String(text).slice(0, 100000),
        Date.now()
    );
    db.prepare('UPDATE terminals SET last_at = ? WHERE id = ?').run(Date.now(), terminalId);
    return seq;
}

/** 建终端：先落库，再让 Agent 起 shell */
router.post('/terminals', requireAuth, requireAdmin, async (req, res) => {
    const serverId = Number((req.body && req.body.serverId) || 0);
    const shell = SHELLS.has(String((req.body && req.body.shell) || 'bash')) ? String(req.body.shell || 'bash') : 'bash';
    const server = db.prepare('SELECT id, hostname, status FROM servers WHERE id = ? AND deleted_at IS NULL').get(serverId);
    if (!server) return res.status(404).json({ ok: false, error: '节点不存在' });
    if (server.status !== 'online') return res.status(409).json({ ok: false, error: '节点当前离线，无法打开终端' });

    const id = crypto.randomBytes(8).toString('hex');
    const now = Date.now();
    db.prepare('INSERT INTO terminals (id, server_id, shell, status, created_by, created_at, last_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
        id,
        serverId,
        shell,
        'open',
        req.session.email,
        now,
        now
    );

    const r = await runAction({ serverId, type: 'term.open', params: { sessionId: id, shell }, by: req.session.email, reason: '打开终端', timeoutMs: 20000 });
    const out = parseOutput(r, {});
    if (!r.ok || out.error) {
        db.prepare("UPDATE terminals SET status = 'failed' WHERE id = ?").run(id);
        return res.status(502).json({ ok: false, error: out.error || r.error || '节点打开终端失败', id });
    }
    appendChunk(id, `# 已连接到 ${server.hostname}（${shell}）\n# 每条命令单独执行，延迟约 1 秒；rm -rf 等危险操作请谨慎\n`);
    audit(req, 'terminal.open', String(serverId), { id, shell });
    res.json({ ok: true, id, serverId, shell, server: server.hostname });
});

/** 执行一行命令 */
router.post('/terminals/:id/input', requireAuth, requireAdmin, async (req, res) => {
    const t = getTerminal(req.params.id);
    if (!t) return res.status(404).json({ ok: false, error: '终端会话不存在' });
    if (t.status !== 'open') return res.status(409).json({ ok: false, error: '终端已关闭，请重新打开' });
    if (Date.now() - Number(t.last_at || 0) > IDLE_CLOSE_MS) {
        db.prepare("UPDATE terminals SET status = 'closed' WHERE id = ?").run(t.id);
        return res.status(409).json({ ok: false, error: '终端空闲超时已关闭，请重新打开' });
    }

    const data = String((req.body && req.body.data) || '');
    if (!data) return res.status(400).json({ ok: false, error: '缺少命令内容' });
    if (data.length > 8192) return res.status(413).json({ ok: false, error: '单行命令过长（上限 8 KB）' });

    const cmd = data.replace(/\n+$/, '');
    appendChunk(t.id, cmd ? `\x1b[36m$ ${cmd}\x1b[0m\n` : '', 'cmd');
    if (cmd) audit(req, 'terminal.exec', String(t.server_id), { id: t.id, cmd: cmd.slice(0, 500) });

    const r = await runAction({
        serverId: t.server_id,
        type: 'term.input',
        params: { sessionId: t.id, data: data.endsWith('\n') ? data : data + '\n', waitMs: 800 },
        by: req.session.email,
        reason: '终端输入',
        timeoutMs: 25000
    });
    const out = parseOutput(r, {});
    if (!r.ok && !out.out) {
        appendChunk(t.id, `[执行失败] ${out.error || r.error || '节点无响应'}\n`, 'err');
        return res.status(502).json({ ok: false, error: out.error || r.error || '节点无响应', cursor: currentSeq(t.id) });
    }
    const body = out.out ? stripEcho(out.out, cmd) : '';
    if (body) appendChunk(t.id, body);
    if (out.exit) {
        db.prepare("UPDATE terminals SET status = 'closed' WHERE id = ?").run(t.id);
        appendChunk(t.id, '\n[shell 已退出]\n', 'err');
    }
    res.json({ ok: true, cursor: currentSeq(t.id), alive: out.alive !== false });
});

/** 拉取新增输出（pull=1 会再向节点要一次尾巴） */
router.get('/terminals/:id/output', requireAuth, async (req, res) => {
    const t = getTerminal(req.params.id);
    if (!t) return res.status(404).json({ ok: false, error: '终端会话不存在' });
    if (String(req.query.pull || '') === '1' && t.status === 'open') {
        const r = await runAction({
            serverId: t.server_id,
            type: 'term.read',
            params: { sessionId: t.id, waitMs: 500 },
            by: req.session ? req.session.email : 'system',
            reason: '终端读取',
            timeoutMs: 20000
        });
        const out = parseOutput(r, {});
        if (out.out) appendChunk(t.id, out.out);
        if (out.exit) appendChunk(t.id, '\n[shell 已退出]\n', 'err');
    }
    const cursor = Number(req.query.cursor || 0);
    const rows = db
        .prepare('SELECT seq, stream, data FROM terminal_chunks WHERE terminal_id = ? AND seq > ? ORDER BY seq LIMIT 200')
        .all(t.id, cursor);
    const text = sanitizeShot(rows.map((r) => r.data).join(''));
    res.json({
        ok: true,
        status: t.status,
        chunks: rows,
        text: text.slice(0, MAX_OUTPUT_PER_POLL),
        cursor: rows.length ? rows[rows.length - 1].seq : cursor
    });
});

/** 关闭终端 */
router.post('/terminals/:id/close', requireAuth, requireAdmin, async (req, res) => {
    const t = getTerminal(req.params.id);
    if (!t) return res.status(404).json({ ok: false, error: '终端会话不存在' });
    await runAction({
        serverId: t.server_id,
        type: 'term.close',
        params: { sessionId: t.id },
        by: req.session.email,
        reason: '关闭终端',
        timeoutMs: 12000
    }).catch(() => null);
    db.prepare("UPDATE terminals SET status = 'closed' WHERE id = ?").run(t.id);
    audit(req, 'terminal.close', String(t.server_id), { id: t.id });
    res.json({ ok: true });
});

/** 会话列表（同一节点最近 10 个） */
router.get('/terminals', requireAuth, (req, res) => {
    const serverId = Number(req.query.serverId || 0);
    const rows = serverId
        ? db.prepare('SELECT id, server_id, shell, status, created_by, created_at, last_at FROM terminals WHERE server_id = ? ORDER BY created_at DESC LIMIT 10').all(serverId)
        : db.prepare('SELECT id, server_id, shell, status, created_by, created_at, last_at FROM terminals ORDER BY created_at DESC LIMIT 20').all();
    res.json({ ok: true, terminals: rows });
});

function currentSeq(terminalId) {
    const row = db.prepare('SELECT MAX(seq) AS s FROM terminal_chunks WHERE terminal_id = ?').get(terminalId);
    return Number(row && row.s ? row.s : 0);
}

/** 定时清理：把空闲太久的终端标记关闭并删掉 7 天前的输出 */
function cleanupTerminals() {
    const closed = db
        .prepare("UPDATE terminals SET status = 'closed' WHERE status = 'open' AND last_at < ?")
        .run(Date.now() - IDLE_CLOSE_MS).changes;
    const purged = db.prepare('DELETE FROM terminal_chunks WHERE created_at < ?').run(Date.now() - 7 * 86400000).changes;
    return { closed, purged };
}

module.exports = router;
module.exports.sanitizeShot = sanitizeShot;
module.exports.stripEcho = stripEcho;
module.exports.cleanupTerminals = cleanupTerminals;
