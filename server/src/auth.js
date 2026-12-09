/**
 * 认证：邮箱验证码登录（沿用现有 monitor 的交互习惯），会话 24 小时
 *
 * 与 2.0 的差异：
 *  - 发信统一走 services/mailer（逐收件人单发 + mail_log + 可诊断）
 *  - 不再泄露「该邮箱不在运维名单中」，避免枚举
 *  - Cookie 解析容错（畸形 % 编码不再 500）
 *  - 会话写入真实 IP / UA
 */
'use strict';

const crypto = require('node:crypto');
const { db } = require('./db');
const mailer = require('./services/mailer');

const SESSION_COOKIE = 'xj_monitor_sid';
const SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const CODE_TTL_MS = 10 * 60 * 1000;
const MAX_ATTEMPTS = 5;
/** 统一的验证码响应文案：名单内外、发送成功/失败都必须一致，否则可枚举账号 */
const UNIFIED_CODE_MESSAGE = '如果该邮箱在运维名单中，验证码已发送（请检查收件箱与垃圾箱）';

function sha256(v) {
    return crypto.createHash('sha256').update(String(v)).digest('hex');
}

function safeDecode(v) {
    try {
        return decodeURIComponent(v);
    } catch {
        return v;
    }
}

function parseCookies(header) {
    const out = {};
    for (const part of String(header || '').split(';')) {
        const i = part.indexOf('=');
        if (i < 0) continue;
        const k = part.slice(0, i).trim();
        if (!k) continue;
        out[k] = safeDecode(part.slice(i + 1).trim());
    }
    return out;
}

function escapeHtml(v) {
    return String(v ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

/** 生成并投递登录验证码。返回统一的 {ok, message}，不暴露邮箱是否存在。 */
async function sendLoginCode(email, meta = {}) {
    const addr = String(email || '')
        .trim()
        .toLowerCase();
    const operator = addr ? db.prepare('SELECT * FROM operators WHERE email = ? AND active = 1').get(addr) : null;

    // 不在名单里也返回同样的结果，避免账号枚举；只在服务端日志留痕
    if (!operator) {
        console.log(`[auth] 登录验证码请求被忽略（非运维邮箱）：${addr || '(空)'} ip=${meta.ip || '-'}`);
        return { ok: true, message: UNIFIED_CODE_MESSAGE };
    }

    const code = String(crypto.randomInt(100000, 1000000));
    db.prepare('DELETE FROM login_codes WHERE email = ?').run(addr);
    db.prepare('INSERT INTO login_codes (email, code_hash, expires_at, attempts, created_at) VALUES (?, ?, ?, 0, ?)').run(
        addr,
        sha256(code),
        Date.now() + CODE_TTL_MS,
        Date.now()
    );

    const displayName = String(operator.name || '').trim() || addr.split('@')[0];
    const r = await mailer.sendMail({
        to: addr,
        subject: `【北域工作台】监控面板登录验证码 · ${displayName}`,
        text: `${displayName}，你好：\n\n你的登录验证码是 ${code}，10 分钟内有效。\n如果不是你本人操作，请忽略本邮件。\n\n北域工作室 · Northland Studio`,
        html: `<div style="font-family:-apple-system,'PingFang SC','Microsoft YaHei',sans-serif;line-height:1.8;color:#1a2438">
            <p>${escapeHtml(displayName)}，你好：</p>
            <p>你的登录验证码是：</p>
            <p style="font-size:26px;font-weight:700;letter-spacing:6px;color:#1B45B8">${code}</p>
            <p style="color:#666">10 分钟内有效。如果不是你本人操作，请忽略本邮件。</p>
            <p style="color:#888;font-size:12px;margin-top:18px">北域工作室 · Northland Studio</p>
        </div>`,
        kind: 'login-code',
        ref: addr
    });

    if (!r.ok) {
        // SMTP 不可用时降级到服务端日志，保证运维仍能登录（与旧版行为一致）
        // 注意：对外响应必须与「名单内正常发送」「名单外忽略」完全一致，否则可用于枚举账号
        console.log(`[auth] 验证码邮件发送失败（${r.error || 'unknown'}），降级输出到日志：${displayName} / ${addr} => ${code}`);
        return { ok: true, message: UNIFIED_CODE_MESSAGE };
    }
    return { ok: true, message: UNIFIED_CODE_MESSAGE };
}

function verifyLoginCode(email, code, meta = {}) {
    const addr = String(email || '')
        .trim()
        .toLowerCase();
    const row = db.prepare('SELECT * FROM login_codes WHERE email = ?').get(addr);
    if (!row) return { ok: false, error: '请先获取验证码' };
    if (row.expires_at < Date.now()) return { ok: false, error: '验证码已过期，请重新获取' };
    if (row.attempts >= MAX_ATTEMPTS) return { ok: false, error: '尝试次数过多，请重新获取验证码' };
    if (row.code_hash !== sha256(String(code))) {
        db.prepare('UPDATE login_codes SET attempts = attempts + 1 WHERE email = ?').run(addr);
        const left = MAX_ATTEMPTS - (row.attempts + 1);
        return { ok: false, error: left > 0 ? `验证码不正确，还可尝试 ${left} 次` : '验证码不正确，请重新获取' };
    }
    const operator = db.prepare('SELECT * FROM operators WHERE email = ? AND active = 1').get(addr);
    if (!operator) return { ok: false, error: '账号不可用' };
    db.prepare('DELETE FROM login_codes WHERE email = ?').run(addr);

    const sid = crypto.randomBytes(24).toString('hex');
    db.prepare('INSERT INTO sessions (id, email, level, ip, ua, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
        sid,
        addr,
        operator.level,
        String(meta.ip || '').slice(0, 60),
        String(meta.ua || '').slice(0, 300),
        Date.now(),
        Date.now() + SESSION_TTL_MS
    );
    return { ok: true, sid, email: addr, level: operator.level, name: operator.name || '' };
}

function sessionFromReq(req) {
    const cookies = parseCookies(req.headers.cookie);
    const sid = cookies[SESSION_COOKIE];
    if (!sid) return null;
    const row = db.prepare('SELECT * FROM sessions WHERE id = ?').get(sid);
    if (!row) return null;
    if (row.expires_at < Date.now()) {
        db.prepare('DELETE FROM sessions WHERE id = ?').run(sid);
        return null;
    }
    // 权限与姓名实时从 operators 表读取：调整名单后无需重新登录即可生效
    const op = db.prepare('SELECT email, name, level, active FROM operators WHERE email = ?').get(row.email);
    if (!op || !op.active) {
        db.prepare('DELETE FROM sessions WHERE id = ?').run(sid);
        return null;
    }
    return {
        ...row,
        level: op.level,
        name: (op.name || '').trim() || row.email.split('@')[0]
    };
}

function requireAuth(req, res, next) {
    const s = sessionFromReq(req);
    if (!s) return res.status(401).json({ ok: false, error: '未登录或会话已过期' });
    req.session = s;
    next();
}

function requireAdmin(req, res, next) {
    const s = sessionFromReq(req);
    if (!s) return res.status(401).json({ ok: false, error: '未登录或会话已过期' });
    if (s.level < 2) return res.status(403).json({ ok: false, error: '需要管理员权限' });
    req.session = s;
    next();
}

function setSessionCookie(res, sid) {
    res.setHeader(
        'Set-Cookie',
        `${SESSION_COOKIE}=${sid}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}${process.env.COOKIE_SECURE === '0' ? '' : '; Secure'}`
    );
}

function clearSessionCookie(res) {
    res.setHeader('Set-Cookie', `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
}

function cleanupSessions() {
    db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(Date.now());
    db.prepare('DELETE FROM login_codes WHERE expires_at < ?').run(Date.now());
}

/** 踢掉某邮箱的全部会话（停用/降权时调用） */
function revokeSessions(email) {
    return db.prepare('DELETE FROM sessions WHERE email = ?').run(email).changes;
}

module.exports = {
    sendLoginCode,
    verifyLoginCode,
    sessionFromReq,
    requireAuth,
    requireAdmin,
    setSessionCookie,
    clearSessionCookie,
    cleanupSessions,
    revokeSessions,
    sha256,
    parseCookies,
    SESSION_COOKIE,
    SESSION_TTL_MS
};
