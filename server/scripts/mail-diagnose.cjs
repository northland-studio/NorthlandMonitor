#!/usr/bin/env node
/**
 * 邮件链路诊断（在服务器上直接跑，绕过 Web 面板）
 *
 * 用法：
 *   node scripts/mail-diagnose.cjs                # 只看配置与最近发信记录
 *   node scripts/mail-diagnose.cjs --verify       # 额外做 SMTP 握手校验
 *   node scripts/mail-diagnose.cjs --send a@b.com # 实发一封测试邮件
 */
'use strict';

require('dotenv').config({ path: require('node:path').join(__dirname, '..', '.env') });

const mailer = require('../src/services/mailer');
const { parseEmailsDetailed } = require('../src/lib/emails');
const { getSetting, getSettings } = require('../src/db');

function mask(v) {
    const s = String(v || '');
    if (!s) return '(空)';
    if (s.length <= 4) return '*'.repeat(s.length);
    return s.slice(0, 2) + '*'.repeat(Math.max(4, s.length - 4)) + s.slice(-2);
}

async function main() {
    const args = process.argv.slice(2);
    const st = mailer.status();

    console.log('=== SMTP 配置 ===');
    console.log(`host    : ${st.host || '(空)'}`);
    console.log(`port    : ${st.port}  secure=${st.secure}`);
    console.log(`user    : ${st.user ? mask(st.user) : '(空)'}`);
    console.log(`pass    : ${getSetting('smtp.pass') ? '已配置（' + String(getSetting('smtp.pass')).length + ' 位）' : '(空)'}`);
    console.log(`from    : ${st.from || '(空)'}`);
    console.log(`就绪    : ${st.ready ? '是' : '否 —— 缺少 ' + st.missing.join('、')}`);

    console.log('\n=== 收件人 ===');
    for (const key of ['notify.emails', 'report.recipients']) {
        const raw = getSetting(key) || '';
        const { valid, invalid } = parseEmailsDetailed(raw);
        console.log(`${key}: ${valid.length ? valid.join(', ') : '(空)'}`);
        if (invalid.length) console.log(`  ⚠ 无法解析并被忽略的片段：${invalid.join(' | ')}`);
    }

    console.log('\n=== 其他相关配置 ===');
    const all = getSettings();
    for (const key of ['report.enabled', 'report.frequency', 'report.hour', 'notify.enabled']) {
        console.log(`${key}: ${all[key] === undefined ? '(未设置)' : all[key]}`);
    }

    if (args.includes('--verify')) {
        console.log('\n=== SMTP 握手校验 ===');
        const v = await mailer.verify();
        console.log(v.ok ? '✓ SMTP 连接与认证通过' : '✗ 失败：' + v.error);
    }

    const sendIdx = args.indexOf('--send');
    if (sendIdx >= 0) {
        const to = args[sendIdx + 1] || parseEmailsDetailed(getSetting('notify.emails')).valid.join(',');
        console.log(`\n=== 实发测试 → ${to} ===`);
        const r = await mailer.sendTest(to);
        console.log(JSON.stringify(r, null, 2));
    }

    console.log('\n=== 最近 10 条发信记录（mail_log） ===');
    const logs = mailer.recentLogs(10);
    if (!logs.length) console.log('(无记录：说明还没有任何发信尝试，或 mail_log 表刚建立)');
    for (const l of logs) {
        console.log(`[${new Date(l.created_at).toLocaleString()}] ${l.ok ? '✓' : '✗'} ${l.kind} → ${l.to_addr}  ${l.error ? '| ' + l.error : ''}  ${l.subject || ''}`);
    }
}

main().catch((e) => {
    console.error('诊断脚本异常：', e);
    process.exit(1);
});
