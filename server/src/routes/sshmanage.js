/**
 * SSH 管理：sshd 关键配置读写 + authorized_keys 增删
 *
 * 全部经由 Agent 动作执行（Agent 侧二次校验、sshd -t 校验、10 分钟未确认自动回滚），
 * 面板只做参数白名单与审计，不下发任何 shell 字符串。
 *
 * 权限：读 requireAuth（level1 可见但不可改），写一律 requireAdmin。
 */
'use strict';

const express = require('express');
const { db } = require('../db');
const { requireAuth, requireAdmin } = require('../auth');
const { runAction, parseOutput } = require('../lib/actionrun');

const router = express.Router();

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

function serverOr404(id) {
    return db.prepare('SELECT id, hostname, status FROM servers WHERE id = ? AND deleted_at IS NULL').get(Number(id));
}

/** 读取 sshd 配置 */
router.get('/servers/:id/ssh', requireAuth, async (req, res) => {
    const s = serverOr404(req.params.id);
    if (!s) return res.status(404).json({ ok: false, error: '节点不存在' });
    if (s.status !== 'online') return res.status(409).json({ ok: false, error: '节点当前离线，无法读取配置' });

    const r = await runAction({
        serverId: s.id,
        type: 'ssh.config.get',
        params: {},
        by: req.session.email,
        reason: '读取 sshd 配置',
        timeoutMs: 25000
    });
    const out = parseOutput(r, {});
    if (!r.ok || out.error) return res.status(502).json({ ok: false, error: out.error || r.error || '读取失败' });
    res.json({
        ok: true,
        server: { id: s.id, hostname: s.hostname },
        effective: out.effective || {},
        managed: out.managed || null,
        files: out.files || [],
        isRoot: !!out.isRoot,
        rollbackTimer: out.rollbackTimer || '',
        dropin: out.dropin || '',
        main: out.main || ''
    });
});

/** 应用 sshd 配置（写托管块 + 校验 + 回滚定时器） */
router.put('/servers/:id/ssh', requireAdmin, async (req, res) => {
    const s = serverOr404(req.params.id);
    if (!s) return res.status(404).json({ ok: false, error: '节点不存在' });
    const body = req.body || {};
    const params = {};
    const allowEnum = {
        permitRootLogin: ['yes', 'no', 'prohibit-password', 'forced-commands-only'],
        PasswordAuthentication: ['yes', 'no'],
        PubkeyAuthentication: ['yes', 'no'],
        KbdInteractiveAuthentication: ['yes', 'no'],
        X11Forwarding: ['yes', 'no']
    };
    for (const [k, allow] of Object.entries(allowEnum)) {
        if (body[k] === undefined || body[k] === '') continue;
        if (!allow.includes(String(body[k]))) return res.status(400).json({ ok: false, error: `${k} 取值非法` });
        params[k] = String(body[k]);
    }
    if (body.port !== undefined && body.port !== '') {
        const p = Number(body.port);
        if (!(p >= 1 && p <= 65535)) return res.status(400).json({ ok: false, error: '端口取值非法' });
        params.port = p;
    }
    if (body.maxAuthTries !== undefined && body.maxAuthTries !== '') {
        const v = Number(body.maxAuthTries);
        if (!(v >= 1 && v <= 10)) return res.status(400).json({ ok: false, error: 'MaxAuthTries 需在 1-10' });
        params.maxAuthTries = v;
    }
    if (body.clientAliveInterval !== undefined && body.clientAliveInterval !== '') {
        const v = Number(body.clientAliveInterval);
        if (!(v >= 0 && v <= 3600)) return res.status(400).json({ ok: false, error: 'ClientAliveInterval 需在 0-3600' });
        params.clientAliveInterval = v;
    }
    if (!Object.keys(params).length) return res.status(400).json({ ok: false, error: '没有需要修改的配置项' });

    const r = await runAction({
        serverId: s.id,
        type: 'ssh.config.apply',
        params,
        by: req.session.email,
        reason: '修改 sshd 配置',
        timeoutMs: 60000
    });
    const out = parseOutput(r, {});
    audit(req, 'ssh.config.apply', String(s.id), { params, ok: r.ok, out: (out.note || out.error || '').slice(0, 300) });
    if (!r.ok || out.error) {
        return res.status(502).json({ ok: false, error: out.error || r.error || '应用失败', detail: out.detail || '' });
    }
    res.json({ ok: true, ...out });
});

/** 确认生效（取消回滚定时器） */
router.post('/servers/:id/ssh/confirm', requireAdmin, async (req, res) => {
    const s = serverOr404(req.params.id);
    if (!s) return res.status(404).json({ ok: false, error: '节点不存在' });
    const r = await runAction({
        serverId: s.id,
        type: 'ssh.confirm',
        params: {},
        by: req.session.email,
        reason: '确认 SSH 配置',
        timeoutMs: 20000
    });
    audit(req, 'ssh.confirm', String(s.id), { ok: r.ok });
    if (!r.ok) return res.status(502).json({ ok: false, error: r.error || '确认失败' });
    res.json({ ok: true, output: r.output });
});

/** 公钥列表 */
router.get('/servers/:id/ssh/keys', requireAuth, async (req, res) => {
    const s = serverOr404(req.params.id);
    if (!s) return res.status(404).json({ ok: false, error: '节点不存在' });
    if (s.status !== 'online') return res.status(409).json({ ok: false, error: '节点当前离线，无法读取公钥' });
    const user = String(req.query.user || 'root');
    if (!/^[a-z_][a-z0-9_-]{0,31}$/.test(user)) return res.status(400).json({ ok: false, error: '用户名非法' });

    const r = await runAction({
        serverId: s.id,
        type: 'ssh.keys.list',
        params: { user },
        by: req.session.email,
        reason: '读取 authorized_keys',
        timeoutMs: 25000
    });
    const out = parseOutput(r, {});
    if (!r.ok || out.error) return res.status(502).json({ ok: false, error: out.error || r.error || '读取失败' });
    res.json({ ok: true, user: out.user, path: out.path, keys: out.keys || [], exists: !!out.exists });
});

/** 追加公钥 */
router.post('/servers/:id/ssh/keys', requireAdmin, async (req, res) => {
    const s = serverOr404(req.params.id);
    if (!s) return res.status(404).json({ ok: false, error: '节点不存在' });
    const user = String((req.body && req.body.user) || 'root');
    const key = String((req.body && req.body.key) || '').trim();
    const comment = String((req.body && req.body.comment) || '').replace(/[^\x20-\x7e]/g, '').slice(0, 60);
    if (!/^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(256|384|521)|sk-ssh-ed25519@openssh\.com|sk-ecdsa-sha2-nistp256@openssh\.com) [A-Za-z0-9+/]{32,2048}={0,3}/.test(key)) {
        return res.status(400).json({ ok: false, error: '公钥格式不合法' });
    }
    if (!/^[a-z_][a-z0-9_-]{0,31}$/.test(user)) return res.status(400).json({ ok: false, error: '用户名非法' });

    const r = await runAction({
        serverId: s.id,
        type: 'ssh.keys.add',
        params: { user, key, comment },
        by: req.session.email,
        reason: '添加 authorized_keys',
        timeoutMs: 25000
    });
    const out = parseOutput(r, {});
    audit(req, 'ssh.keys.add', String(s.id), { user, fingerprint: out.fingerprint || '', ok: r.ok });
    if (!r.ok || out.error) return res.status(502).json({ ok: false, error: out.error || r.error || '添加失败' });
    res.json({ ok: true, ...out });
});

/** 删除公钥（按指纹） */
router.delete('/servers/:id/ssh/keys', requireAdmin, async (req, res) => {
    const s = serverOr404(req.params.id);
    if (!s) return res.status(404).json({ ok: false, error: '节点不存在' });
    const user = String((req.query.user || (req.body && req.body.user)) || 'root');
    const fingerprint = String(req.query.fingerprint || (req.body && req.body.fingerprint) || '');
    if (!/^SHA256:[A-Za-z0-9+/]{20,64}$/.test(fingerprint)) return res.status(400).json({ ok: false, error: '指纹格式非法' });

    const r = await runAction({
        serverId: s.id,
        type: 'ssh.keys.remove',
        params: { user, fingerprint },
        by: req.session.email,
        reason: '删除 authorized_keys',
        timeoutMs: 25000
    });
    const out = parseOutput(r, {});
    audit(req, 'ssh.keys.remove', String(s.id), { user, fingerprint, ok: r.ok });
    if (!r.ok || out.error) return res.status(502).json({ ok: false, error: out.error || r.error || '删除失败' });
    res.json({ ok: true, ...out });
});

module.exports = router;
