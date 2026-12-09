/**
 * 统一发信服务（唯一出口）
 *
 * 设计要点（对应计划 WP-1）：
 *  1. 所有邮件（登录验证码 / 告警 / 日报 / 测试）都走这里，不再各文件各建 transporter
 *  2. 收件人逐个单独发送 —— 一个坏地址被 550 不会连累其他人（2.0 的 to: to.join(',') 就是这么丢信的）
 *  3. 每一封的结果（accepted / rejected / error）写 mail_log，面板「邮件记录」可查
 *  4. 配置缺失时给出人话诊断，而不是静默 console.log
 */
'use strict';

const nodemailer = require('nodemailer');
const { db, getSetting } = require('../db');
const { parseEmails, parseEmailsDetailed } = require('../lib/emails');

const SMTP_TIMEOUTS = { connectionTimeout: 12000, greetingTimeout: 12000, socketTimeout: 25000 };

/** 读取并校验 SMTP 配置 */
function smtpConfig() {
    const host = String(getSetting('smtp.host') || '').trim();
    const port = Number(getSetting('smtp.port') || 465);
    const user = String(getSetting('smtp.user') || '').trim();
    const pass = String(getSetting('smtp.pass') || '');
    const fromName = '北域监控';
    // smtp.from 允许两种写法：纯地址（补显示名）或已带显示名的完整地址（原样使用）
    const fromRaw = String(getSetting('smtp.from') || '').trim();
    const fromAddr = fromRaw && !fromRaw.includes('<') ? fromRaw : fromRaw || user;
    const missing = [];
    if (!host) missing.push('smtp.host（SMTP 服务器地址）');
    if (!user) missing.push('smtp.user（发件邮箱）');
    if (!pass) missing.push('smtp.pass（邮箱密码/授权码）');
    return {
        host,
        port,
        secure: port === 465,
        user,
        pass,
        fromAddr: fromRaw && !fromRaw.includes('<') ? fromRaw : user,
        from: fromRaw ? (fromRaw.includes('<') ? fromRaw : `"${fromName}" <${fromRaw}>`) : user ? `"${fromName}" <${user}>` : '',
        missing,
        ready: missing.length === 0
    };
}

function createTransport(cfg = smtpConfig()) {
    if (!cfg.ready) return null;
    return nodemailer.createTransport({
        host: cfg.host,
        port: cfg.port,
        secure: cfg.secure,
        auth: { user: cfg.user, pass: cfg.pass },
        ...SMTP_TIMEOUTS,
        tls: { servername: cfg.host }
    });
}

function logMail({ kind, to, subject, ok, error, messageId, ref }) {
    try {
        db.prepare('INSERT INTO mail_log (kind, to_addr, subject, ok, error, message_id, ref, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
            String(kind || 'other'),
            String(to || ''),
            String(subject || '').slice(0, 200),
            ok ? 1 : 0,
            error ? String(error).slice(0, 500) : null,
            messageId ? String(messageId) : null,
            ref ? String(ref).slice(0, 120) : null,
            Date.now()
        );
    } catch (e) {
        console.error('[mail] 写 mail_log 失败：', e.message);
    }
}

/**
 * 发送一封邮件给多个收件人（逐人单独发）
 * @returns {Promise<{ok:boolean, sent:number, failed:number, results:Array, error?:string, skipped?:string}>}
 */
async function sendMail({ to, subject, text, html, attachments, kind = 'other', ref = '' }) {
    const list = Array.isArray(to) ? to : parseEmails(to);
    if (!list.length) return { ok: false, sent: 0, failed: 0, results: [], error: '没有合法收件人' };

    const cfg = smtpConfig();
    if (!cfg.ready) {
        const msg = 'SMTP 未配置完整：缺少 ' + cfg.missing.join('、');
        console.log(`[mail] ${msg}；本次邮件（${kind}）跳过：${subject}`);
        for (const addr of list) logMail({ kind, to: addr, subject, ok: false, error: msg });
        return { ok: false, sent: 0, failed: list.length, results: [], error: msg, skipped: 'smtp-not-configured' };
    }

    const tx = createTransport(cfg);
    const results = [];
    let sent = 0;
    let failed = 0;

    // 顺序发送：5-10 台规模下收件人不超过个位数，串行更稳且便于限速
    for (const addr of list) {
        try {
            const info = await tx.sendMail({ from: cfg.from, to: addr, subject, text, html, attachments: attachments || [] });
            sent++;
            results.push({ to: addr, ok: true, messageId: info.messageId, accepted: info.accepted, rejected: info.rejected });
            logMail({ kind, to: addr, subject, ok: true, messageId: info.messageId, ref });
        } catch (e) {
            failed++;
            const err = (e && (e.response || e.message)) || String(e);
            results.push({ to: addr, ok: false, error: String(err) });
            logMail({ kind, to: addr, subject, ok: false, error: err, ref });
            console.error(`[mail] 发送失败 → ${addr}：${String(err).slice(0, 300)}`);
        }
    }

    return { ok: sent > 0, sent, failed, results };
}

/** 连接测试：只握手不发信 */
async function verify() {
    const cfg = smtpConfig();
    if (!cfg.ready) return { ok: false, error: 'SMTP 未配置完整：缺少 ' + cfg.missing.join('、'), config: cfg };
    try {
        const tx = createTransport(cfg);
        await tx.verify();
        return { ok: true, config: cfg };
    } catch (e) {
        return { ok: false, error: String((e && (e.response || e.message)) || e), config: cfg };
    }
}

/** 发送测试邮件到指定地址（顺带逐地址验证） */
async function sendTest(to) {
    const { valid, invalid } = parseEmailsDetailed(to);
    if (!valid.length) return { ok: false, error: '收件人为空或格式不正确', invalid };
    const stamp = new Date().toLocaleString('zh-CN', { hour12: false });
    const r = await sendMail({
        to: valid,
        subject: `【北域工作台】邮件通道测试 · ${stamp}`,
        text: `这是一封测试邮件。\n\n发送时间：${stamp}\n如果你收到这封邮件，说明 SMTP 配置、发件人权限、收件人地址都正常。\n\n北域工作室 · Northland Studio`,
        html: `<div style="font-family:-apple-system,'PingFang SC','Microsoft YaHei',sans-serif;line-height:1.9;color:#1a2438">
  <p>这是一封<b>测试邮件</b>。</p>
  <p>发送时间：${stamp}</p>
  <p>如果你收到这封邮件，说明 SMTP 配置、发件人权限、收件人地址都正常。</p>
  <p style="color:#888;font-size:12px;margin-top:16px">北域工作室 · Northland Studio</p>
</div>`,
        kind: 'test',
        ref: 'settings-test'
    });
    return { ...r, invalid };
}

/** 最近邮件记录 */
function recentLogs(limit = 50) {
    return db
        .prepare('SELECT id, kind, to_addr, subject, ok, error, message_id, ref, created_at FROM mail_log ORDER BY id DESC LIMIT ?')
        .all(Math.min(Math.max(Number(limit) || 50, 1), 300));
}

/** 一句话总结当前通道状态，供 /api/mail/status 与设置页展示 */
function status() {
    const cfg = smtpConfig();
    const notify = parseEmails(getSetting('notify.emails'));
    const report = parseEmails(getSetting('report.recipients') || getSetting('notify.emails'));
    const last = db.prepare('SELECT * FROM mail_log ORDER BY id DESC LIMIT 1').get();
    return {
        configured: cfg.ready,
        ready: cfg.ready,
        missing: cfg.missing,
        host: cfg.host,
        port: cfg.port,
        secure: cfg.secure,
        user: cfg.user,
        from: cfg.from,
        notifyEmails: notify,
        reportRecipients: report,
        lastMail: last
            ? { kind: last.kind, to: last.to_addr, ok: !!last.ok, error: last.error, at: last.created_at }
            : null
    };
}

module.exports = { smtpConfig, createTransport, sendMail, verify, sendTest, recentLogs, status, logMail };
