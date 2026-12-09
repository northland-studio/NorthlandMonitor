/**
 * 告警引擎：阈值判定 + 冷却 + 邮件通知
 *
 * 与 2.0 的差异：
 *  - 发信走 mailer（逐收件人单发 + 落库 mail_log）
 *  - 节点恢复上报时自动 resolve server.offline（2.0 只会 raise，永不恢复）
 *  - 告警邮件里带上恢复提示，notified 标记只在真正发出后置 1
 */
'use strict';

const { db, getSetting } = require('../db');
const mailer = require('./mailer');

function openAlert(serverId, rule) {
    return db
        .prepare("SELECT * FROM alerts WHERE server_id = ? AND rule = ? AND status = 'open' ORDER BY id DESC LIMIT 1")
        .get(serverId, rule);
}

function alreadyAlertedRecently(serverId, rule) {
    const cooldown = Number(getSetting('alert.cooldownSeconds') || 600) * 1000;
    const row = db
        .prepare('SELECT created_at FROM alerts WHERE server_id = ? AND rule = ? ORDER BY id DESC LIMIT 1')
        .get(serverId, rule);
    return row && Date.now() - row.created_at < cooldown;
}

function raise({ serverId, rule, level = 'warn', message, value }) {
    const existing = openAlert(serverId, rule);
    if (existing) {
        db.prepare('UPDATE alerts SET message = ?, value = ? WHERE id = ?').run(message, String(value ?? ''), existing.id);
        return null;
    }
    const info = db
        .prepare('INSERT INTO alerts (server_id, rule, level, message, value, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(serverId, rule, level, message, String(value ?? ''), 'open', Date.now());
    return { id: info.lastInsertRowid, serverId, rule, level, message, value };
}

function resolve(serverId, rule) {
    return db
        .prepare("UPDATE alerts SET status = 'resolved', resolved_at = ? WHERE server_id = ? AND rule = ? AND status = 'open'")
        .run(Date.now(), serverId, rule).changes;
}

/** 节点重新上报：把离线告警收掉 */
function markSeen(serverId) {
    const changed = resolve(serverId, 'server.offline');
    if (changed) console.log(`[alert] 节点 #${serverId} 已恢复在线，离线告警自动关闭`);
    return changed;
}

function recipients() {
    const raw = String(getSetting('notify.emails') || '').trim();
    return raw;
}

async function notifyEmail(alerts) {
    if (!alerts.length) return { ok: false, sent: 0 };
    const to = recipients();
    if (!to) {
        console.log('[alert] 未配置 notify.emails，跳过邮件通知：' + alerts.map((a) => a.message).join('；'));
        return { ok: false, sent: 0, error: '未配置告警收件人' };
    }

    const body = alerts.map((a) => `- [${a.level}] ${a.message}（${a.rule}=${a.value}）`).join('\n');
    const r = await mailer.sendMail({
        to,
        subject: `【监控告警】${alerts.length} 条新告警 · ${new Date().toLocaleString('zh-CN', { hour12: false })}`,
        text: `以下服务器触发告警：\n\n${body}\n\n处理完成后登录监控面板确认，告警会自动关闭。\n`,
        html: `<div style="font-family:-apple-system,'PingFang SC','Microsoft YaHei',sans-serif;line-height:1.8;color:#1a2438">
            <p style="margin:0 0 10px">以下服务器触发告警：</p>
            <table style="border-collapse:collapse;font-size:13px">
              ${alerts
                  .map(
                      (a) =>
                          `<tr><td style="padding:6px 10px;border-bottom:1px solid #eef2f9;color:${a.level === 'error' ? '#c02b3c' : '#b9740a'}">[${a.level}]</td><td style="padding:6px 10px;border-bottom:1px solid #eef2f9">${String(a.message).replace(
                              /[<>&"]/g,
                              (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' }[c])
                          )}</td></tr>`
                  )
                  .join('')}
            </table>
            <p style="color:#666;margin-top:14px">处理完成后登录监控面板确认，告警会自动关闭。</p>
        </div>`,
        kind: 'alert',
        ref: alerts.map((a) => a.id).join(',')
    });

    if (r.ok && r.sent > 0) {
        db.prepare(`UPDATE alerts SET notified = 1 WHERE id IN (${alerts.map(() => '?').join(',')})`).run(...alerts.map((a) => a.id));
    }
    return r;
}

/** 对一次上报做阈值检查 */
function evaluate(server, metrics) {
    const cpuLimit = Number(getSetting('alert.cpuPct') || 85);
    const memLimit = Number(getSetting('alert.memPct') || 90);
    const diskLimit = Number(getSetting('alert.diskPct') || 85);
    const loadPerCore = Number(getSetting('alert.loadPerCore') || 2.5);
    const label = server.label || server.hostname || 'server#' + server.id;
    const picked = [];

    const push = (rule, level, message, value) => {
        const existing = openAlert(server.id, rule);
        if (existing) {
            db.prepare('UPDATE alerts SET message = ?, value = ? WHERE id = ?').run(message, String(value ?? ''), existing.id);
            return;
        }
        if (alreadyAlertedRecently(server.id, rule)) return;
        const a = raise({ serverId: server.id, rule, level, message, value });
        if (a) picked.push(a);
    };

    if (metrics.cpu && metrics.cpu.usage >= cpuLimit) push('cpu.high', 'warn', `${label} CPU 使用率 ${metrics.cpu.usage}%（阈值 ${cpuLimit}%）`, metrics.cpu.usage);
    else resolve(server.id, 'cpu.high');

    if (metrics.mem && metrics.mem.pct >= memLimit) push('mem.high', 'warn', `${label} 内存使用率 ${metrics.mem.pct}%（阈值 ${memLimit}%）`, metrics.mem.pct);
    else resolve(server.id, 'mem.high');

    const rootDisk = (metrics.disks || []).find((d) => d.mount === '/') || (metrics.disks || [])[0];
    if (rootDisk && rootDisk.pct >= diskLimit)
        push('disk.high', 'warn', `${label} 磁盘 ${rootDisk.mount} 使用率 ${rootDisk.pct}%（阈值 ${diskLimit}%）`, rootDisk.pct);
    else resolve(server.id, 'disk.high');

    const cores = (metrics.cpu && metrics.cpu.cores) || 1;
    if (metrics.load && metrics.load.load1 / cores >= loadPerCore)
        push('load.high', 'warn', `${label} 负载 ${metrics.load.load1}（每核 ${(metrics.load.load1 / cores).toFixed(2)}）`, metrics.load.load1);
    else resolve(server.id, 'load.high');

    if (String(getSetting('alert.serviceFailed') || '1') === '1') {
        const failed = metrics.systemd && Array.isArray(metrics.systemd.failed) ? metrics.systemd.failed : [];
        // 只有「窗口期内坏掉的」才值得吵醒人；几个月前卸载软件留下的残留在不少机器上永远清不掉
        const hours = Math.max(1, Number(getSetting('alert.serviceFailWindowHours') || 24));
        const windowMs = hours * 3600000;
        const detail = Array.isArray(metrics.systemd && metrics.systemd.failedDetail) ? metrics.systemd.failedDetail : [];
        const sinceOf = (unit) => {
            const hit = detail.find((d) => d && d.unit === unit);
            return hit && Number.isFinite(hit.since) ? hit.since : null;
        };
        const recent = failed.filter((unit) => {
            const since = sinceOf(unit);
            // 时间未知时按「新失败」处理，宁可多报一次也不要漏掉刚坏的服务
            return since === null ? true : Date.now() - since <= windowMs;
        });
        const stale = failed.length - recent.length;
        if (recent.length) {
            const names = recent
                .slice(0, 3)
                .map((unit) => {
                    const since = sinceOf(unit);
                    return since === null ? unit : `${unit}（${new Date(since).toISOString().slice(5, 16).replace('T', ' ')} 起）`;
                })
                .join(', ');
            const tail = stale > 0 ? `；另有 ${stale} 个为历史残留（超过 ${hours} 小时，可在节点上 reset-failed 清理）` : '';
            push('service.failed', 'error', `${label} 近 ${hours} 小时有 ${recent.length} 个 systemd 服务失败：${names}${tail}`, recent.length);
        } else if (failed.length) {
            // 全是历史残留：不告警，但保留状态可见性
            resolve(server.id, 'service.failed');
        } else {
            resolve(server.id, 'service.failed');
        }
    }

    if (picked.length) notifyEmail(picked).catch(() => {});
    return picked;
}

/** 离线检测（由主控定时任务调用） */
async function checkOffline() {
    const limit = Number(getSetting('alert.offlineSeconds') || 90) * 1000;
    const servers = db.prepare("SELECT * FROM servers WHERE status = 'online' AND (deleted_at IS NULL)").all();
    const picked = [];
    for (const s of servers) {
        const last = s.last_seen_at || 0;
        if (Date.now() - last > limit) {
            db.prepare("UPDATE servers SET status = 'offline' WHERE id = ?").run(s.id);
            const a = raise({
                serverId: s.id,
                rule: 'server.offline',
                level: 'error',
                message: `${s.label || s.hostname} 已离线（最后心跳 ${Math.round((Date.now() - last) / 1000)} 秒前）`,
                value: Math.round((Date.now() - last) / 1000)
            });
            if (a) picked.push(a);
        }
    }
    if (picked.length) await notifyEmail(picked);
    return picked.length;
}

/** 手动测试告警（设置页「发送测试告警」） */
async function sendTestAlert() {
    const s = db.prepare('SELECT * FROM servers ORDER BY id LIMIT 1').get();
    const fake = {
        id: s ? s.id : 0,
        rule: 'test.manual',
        level: 'warn',
        message: `这是一条测试告警${s ? `（示例节点：${s.label || s.hostname}）` : ''}，收到即说明告警通道正常`,
        value: 'test'
    };
    return notifyEmail([fake]);
}

module.exports = { evaluate, checkOffline, notifyEmail, raise, resolve, markSeen, sendTestAlert };
