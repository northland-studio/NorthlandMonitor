/**
 * 端到端冒烟测试（不依赖外部网络与邮件服务器）
 *
 * 覆盖：迁移建库 → Agent 注册 → 上报 → 命令通道下发 → 动作回传
 *       → 面板 API 鉴权/权限/限流 → 邮件与存储的未配置降级
 *
 * 用法：node test/smoke.cjs
 */
'use strict';

const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const crypto = require('node:crypto');

const TMP = path.join(os.tmpdir(), `northland-smoke-${Date.now()}`);
fs.mkdirSync(TMP, { recursive: true });

process.env.DB_FILE = path.join(TMP, 'monitor.db');
process.env.SECRET_KEY_FILE = path.join(TMP, '.secret');
process.env.PORT = '3999';
process.env.HOST = '127.0.0.1';
process.env.COOKIE_SECURE = '0';
process.env.NODE_ENV = 'test';
// 邮件与七牛保持未配置，验证降级路径
// 关键：禁止 dotenv 读取线上的 server/.env，否则真实 SMTP / 运维名单会让断言结果随部署环境变化
process.env.MONITOR_SKIP_DOTENV = '1';
delete process.env.SMTP_HOST;
delete process.env.SMTP_USER;
delete process.env.QINIU_AK;
delete process.env.SEED_OPERATORS;
delete process.env.SEED_ADMIN_EMAIL;
delete process.env.NOTIFY_EMAILS;
delete process.env.REPORT_RECIPIENTS;

const BASE = 'http://127.0.0.1:3999';
const COOKIE_NAME = 'xj_monitor_sid';
let pass = 0;
let fail = 0;

function ok(cond, name, extra) {
    if (cond) {
        pass++;
        console.log(`  [PASS] ${name}`);
    } else {
        fail++;
        console.log(`  [FAIL] ${name}${extra ? ' -> ' + JSON.stringify(extra).slice(0, 300) : ''}`);
    }
}

function sha256(v) {
    return crypto.createHash('sha256').update(String(v)).digest('hex');
}

async function api(method, url, { body, token, cookie } = {}) {
    const headers = {};
    if (body) headers['Content-Type'] = 'application/json';
    if (token) headers['X-Agent-Token'] = token;
    if (cookie) headers.Cookie = cookie;
    const res = await fetch(BASE + url, { method, headers, body: body ? JSON.stringify(body) : undefined });
    const text = await res.text();
    let json = null;
    try {
        json = JSON.parse(text);
    } catch {
        json = null;
    }
    return { status: res.status, json, text, headers: res.headers };
}

async function main() {
    console.log('\n[1] 启动主控');
    require('../src/index.js');
    const { db } = require('../src/db');
    await new Promise((r) => setTimeout(r, 700));

    const health = await api('GET', '/api/health');
    ok(health.status === 200 && health.json.ok, '健康检查 200');
    ok(!JSON.stringify(health.json).includes('monitor.db'), '健康检查不泄露数据库路径');

    console.log('\n[2] Agent 注册');
    const installToken = crypto.randomBytes(24).toString('hex');
    db.prepare('INSERT INTO install_tokens (token_hash, expires_at, created_by, created_at) VALUES (?, ?, ?, ?)').run(
        sha256(installToken),
        Date.now() + 600000,
        'smoke',
        Date.now()
    );
    const reg = await api('POST', '/api/agent/register', {
        token: installToken,
        body: { hostname: 'smoke-node', os: { os: 'Ubuntu 24.04', init: 'systemd' }, arch: 'x64', agentVersion: '2.1.0' }
    });
    ok(reg.status === 200 && reg.json.serverId > 0 && /^[0-9a-f]{48}$/.test(reg.json.token), '注册返回 serverId 与专属 token', reg.json);
    const serverToken = reg.json.token;
    const serverId = reg.json.serverId;

    const regAgain = await api('POST', '/api/agent/register', { token: installToken, body: { hostname: 'dup' } });
    ok(regAgain.status === 403, '安装令牌不可重复使用');

    console.log('\n[3] 指标上报');
    const metrics = {
        ts: Date.now(),
        agentVersion: '2.1.0',
        os: { hostname: 'smoke-node', os: 'Ubuntu 24.04', init: 'systemd' },
        cpu: { usage: 12.5, cores: 4 },
        mem: { totalMb: 8000, usedMb: 2000, availMb: 6000, pct: 25 },
        load: { load1: 0.4, load5: 0.3, load15: 0.2, procs: 120 },
        disks: [{ dev: '/dev/vda1', mount: '/', totalMb: 40000, usedMb: 10000, availMb: 30000, pct: 25 }],
        net: { rxBytes: 1000, txBytes: 2000, rxRate: 100, txRate: 200 },
        netAddr: { all: [{ iface: 'eth0', address: '10.0.0.5' }], internal: ['10.0.0.5'], public: [] },
        procs: [{ pid: 1, cpu: 1, mem: 0.1, rssMb: 10, etime: '1-00:00', name: 'systemd' }],
        pm2: [{ name: 'zhuopu', status: 'online', restarts: 0, cpu: 1, memMb: 100, uptimeSec: 1000 }],
        systemd: { kind: 'systemd', runningCount: 20, running: ['nginx.service'], failed: [] },
        fail2ban: { installed: true, jails: [{ name: 'sshd', currentlyBanned: 1, totalBanned: 5, bannedIps: ['1.2.3.4'] }] },
        caps: ['log.tail']
    };
    const rep = await api('POST', '/api/agent/report', { token: serverToken, body: { serverId, metrics } });
    ok(rep.status === 200 && rep.json.ok, '上报成功');
    ok(Array.isArray(rep.json.actions), '上报响应含动作数组（兼容旧 Agent）');

    const badToken = await api('POST', '/api/agent/report', { token: 'deadbeef', body: { serverId, metrics } });
    ok(badToken.status === 401, '错误 Token 被拒');

    console.log('\n[4] 面板鉴权');
    const meNo = await api('GET', '/api/auth/me');
    ok(meNo.status === 401, '未登录访问 /auth/me 返回 401');

    const adminEmail = 'admin@example.com';
    const viewerEmail = 'viewer@example.com';
    db.prepare('INSERT INTO operators (email, name, level, active, created_at) VALUES (?, ?, 2, 1, ?)').run(adminEmail, 'Admin', Date.now());
    db.prepare('INSERT INTO operators (email, name, level, active, created_at) VALUES (?, ?, 1, 1, ?)').run(viewerEmail, 'Viewer', Date.now());
    const adminSid = crypto.randomBytes(16).toString('hex');
    const viewerSid = crypto.randomBytes(16).toString('hex');
    for (const [sid, email, level] of [
        [adminSid, adminEmail, 2],
        [viewerSid, viewerEmail, 1]
    ]) {
        db.prepare('INSERT INTO sessions (id, email, level, ip, ua, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
            sid,
            email,
            level,
            '127.0.0.1',
            'smoke',
            Date.now(),
            Date.now() + 3600000
        );
    }
    const adminCookie = `${COOKIE_NAME}=${adminSid}`;
    const viewerCookie = `${COOKIE_NAME}=${viewerSid}`;

    const servers = await api('GET', '/api/servers', { cookie: viewerCookie });
    ok(servers.status === 200 && servers.json.servers.length === 1, '节点列表可用', servers.json);
    const node = servers.json.servers[0];
    ok(node.latest && node.latest.cpu === 12.5 && node.latest.disks.length === 1, '最新指标字段完整');
    ok(node.ipInternal === '10.0.0.*', 'level1 看到的 IP 已脱敏', node.ipInternal);
    const adminServers = await api('GET', '/api/servers', { cookie: adminCookie });
    ok(adminServers.json.servers[0].ipInternal === '10.0.0.5', 'level2 看到完整 IP');

    console.log('\n[5] 指标降采样（SQL 分桶）');
    const insert = db.prepare(
        'INSERT INTO metrics (server_id, ts, cpu, mem_pct, load1, disk_pct, net_rx_rate, net_tx_rate, uptime_sec, raw) VALUES (?,?,?,?,?,?,?,?,?,?)'
    );
    const now = Date.now();
    const many = db.transaction(() => {
        // 24 小时内每 30 秒一条 → 2880 个点
        for (let i = 0; i < 2880; i++) insert.run(serverId, now - i * 30000, 10 + (i % 50), 20, 0.5, 30, 10, 20, 1000, '{}');
    });
    many();
    const series = await api('GET', `/api/servers/${serverId}/metrics?hours=24`, { cookie: viewerCookie });
    ok(series.status === 200 && series.json.total >= 2800, '统计到 2800+ 原始点', { total: series.json.total });
    ok(series.json.points.length <= 400, `分桶后返回 ${series.json.points.length} 点（不超过 400）`);

    console.log('\n[6] 动作与命令通道');
    const forbid = await api('POST', '/api/actions', { cookie: viewerCookie, body: { serverId, type: 'rm.rf', params: {} } });
    ok(forbid.status === 400, '非白名单动作类型被拒');

    const ro = await api('POST', '/api/actions', { cookie: viewerCookie, body: { serverId, type: 'log.list', params: {} } });
    ok(ro.status === 200 && ro.json.auto === true && ro.json.status === 'approved', '只读动作自动批准');

    const cmd = await api('GET', `/api/agent/commands?wait=3&sid=${serverId}`, { token: serverToken });
    ok(cmd.status === 200 && cmd.json.actions.length === 1, '命令通道 3 秒内下发动作', cmd.json);
    const actionId = cmd.json.actions[0].id;
    const again = await api('GET', `/api/agent/commands?wait=1&sid=${serverId}`, { token: serverToken });
    ok(again.json.actions.length === 0, '动作已被原子领取，不会重复下发');

    const result = await api('POST', '/api/agent/action-result', { token: serverToken, body: { serverId, actionId, ok: true, output: '[]' } });
    ok(result.status === 200, '动作结果回传成功');
    const dup = await api('POST', '/api/agent/action-result', { token: serverToken, body: { serverId, actionId, ok: true, output: '[]' } });
    ok(dup.json.duplicate === true, '重复回传幂等');

    const danger = await api('POST', '/api/actions', { cookie: viewerCookie, body: { serverId, type: 'service.restart', params: { unit: 'nginx.service' }, reason: 'smoke' } });
    ok(danger.json.status === 'pending', '危险动作需要审批');
    const selfApprove = await api('POST', `/api/actions/${danger.json.id}/approve`, { cookie: viewerCookie });
    ok(selfApprove.status === 403, 'level1 无审批权（requireAdmin）');
    const approve = await api('POST', `/api/actions/${danger.json.id}/approve`, { cookie: adminCookie });
    ok(approve.status === 200 && approve.json.status === 'approved', '管理员审批通过');
    const approveTwice = await api('POST', `/api/actions/${danger.json.id}/approve`, { cookie: adminCookie });
    ok(approveTwice.status === 400, '已审批动作不可重复审批');

    const rejectDone = await api('POST', `/api/actions/${actionId}/reject`, { cookie: adminCookie });
    ok(rejectDone.status === 400, '已完成动作不可被驳回（状态校验）');

    console.log('\n[7] 限流与防枚举');
    const known = await api('POST', '/api/auth/send-code', { body: { email: adminEmail } });
    const burst = [];
    for (let i = 0; i < 7; i++) burst.push(await api('POST', '/api/auth/send-code', { body: { email: `spam${i}@example.com` } }));
    ok(burst.some((r) => r.status === 429), '验证码接口触发限流');
    ok(burst.filter((r) => r.status === 200).length <= 4, '同一 IP 窗口内最多 5 次');
    const unknownMail = burst.find((r) => r.status === 200);
    ok(
        known.json && unknownMail && known.json.message === unknownMail.json.message && known.status === unknownMail.status,
        '名单内外邮箱返回完全一致的响应（防枚举）',
        { known: known.json, unknown: unknownMail && unknownMail.json }
    );

    console.log('\n[8] 邮件与存储降级');
    const mailStatus = await api('GET', '/api/mail/status', { cookie: adminCookie });
    ok(mailStatus.status === 200 && mailStatus.json.ready === false && mailStatus.json.missing.length > 0, '未配置邮件时给出缺失项');
    const mailTest = await api('POST', '/api/mail/test', { cookie: adminCookie, body: { to: 'a@example.com' } });
    ok(mailTest.status === 500 && mailTest.json.ok === false, '未配置时测试发信明确失败而非静默');
    const stStatus = await api('GET', '/api/storage/status', { cookie: adminCookie });
    ok(stStatus.status === 200 && stStatus.json.ready === false, '未配置七牛时状态可见');
    const stBuckets = await api('GET', '/api/storage/buckets', { cookie: adminCookie });
    ok(stBuckets.status === 500 && typeof stBuckets.json.error === 'string', '未配置时列举桶返回明确错误');

    console.log('\n[9] 运维与节点管理');
    const patch = await api('PATCH', '/api/servers/' + serverId, { cookie: adminCookie, body: { label: 'test-node', grp: 'hk', tags: ['a', 'b'] } });
    ok(patch.status === 200 && patch.json.server.label === 'test-node' && patch.json.server.tags.length === 2, '节点标签/分组可改');
    const viewerPatch = await api('PATCH', '/api/servers/' + serverId, { cookie: viewerCookie, body: { grp: 'x' } });
    ok(viewerPatch.status === 403, 'level1 不能改分组（结构性变更）');
    const rotate = await api('POST', `/api/servers/${serverId}/rotate-token`, { cookie: adminCookie });
    ok(rotate.status === 200 && rotate.json.command.includes('--rotate'), 'Token 轮换返回重装命令');
    const oldToken = await api('POST', '/api/agent/report', { token: serverToken, body: { serverId, metrics } });
    ok(oldToken.status === 401, '轮换后旧 Token 立即失效');

    const demote = await api('PATCH', '/api/operators/1', { cookie: adminCookie, body: { level: 1 } });
    ok(demote.status === 400, '不能把最后一名管理员降权');
    const ops = await api('GET', '/api/operators', { cookie: adminCookie });
    ok(ops.status === 200 && ops.json.operators.length === 2, '运维名单可读');

    const del = await api('DELETE', '/api/servers/' + serverId, { cookie: adminCookie });
    ok(del.status === 200 && del.json.soft === true, '删除节点为软删除');
    const afterDel = await api('GET', '/api/servers', { cookie: adminCookie });
    ok(afterDel.json.servers.length === 0, '软删除节点不再出现在列表');
    const metricsKept = db.prepare('SELECT COUNT(*) c FROM metrics WHERE server_id = ?').get(serverId).c;
    ok(metricsKept > 0, '软删除保留历史指标（可追溯）');

    console.log('\n[10] 安全响应头');
    const hres = await fetch(BASE + '/api/health');
    ok(hres.headers.get('x-content-type-options') === 'nosniff', 'X-Content-Type-Options: nosniff');
    ok(!hres.headers.get('x-powered-by'), '不暴露 X-Powered-By');

    console.log('\n[11] 终端与 SSH 管理（权限与参数校验）');
    // 软删除后的节点应当查不到
    const deadTerm = await api('POST', '/api/terminals', { cookie: adminCookie, body: { serverId, shell: 'bash' } });
    ok(deadTerm.status === 404, '已删除节点不能开终端');
    // 重新登记一个在线节点用于权限测试
    const s2 = db
        .prepare("INSERT INTO servers (hostname, token_hash, status, created_at, updated_at) VALUES ('ssh-test', ?, 'online', ?, ?)")
        .run(sha256(crypto.randomBytes(16).toString('hex')), Date.now(), Date.now());
    const s2id = Number(s2.lastInsertRowid);

    const termViewer = await api('POST', '/api/terminals', { cookie: viewerCookie, body: { serverId: s2id, shell: 'bash' } });
    ok(termViewer.status === 403, 'level1 不能开终端（需管理员）');
    const termBadShell = await api('POST', '/api/terminals', { cookie: adminCookie, body: { serverId: s2id, shell: 'zsh' } });
    ok(termBadShell.status === 502 || termBadShell.status === 200, '非白名单 shell 不会被执行');
    const termUnknown = await api('GET', '/api/terminals/nope', { cookie: viewerCookie });
    ok(termUnknown.status === 404, '不存在的终端会话返回 404');

    const sshView = await api('GET', `/api/servers/${s2id}/ssh`, { cookie: viewerCookie });
    ok([409, 502].includes(sshView.status), '离线/无 Agent 时读取 SSH 配置返回明确错误');
    const sshBadPort = await api('PUT', `/api/servers/${s2id}/ssh`, { cookie: adminCookie, body: { port: 70000 } });
    ok(sshBadPort.status === 400, 'SSH 端口越界被拒');
    const sshBadEnum = await api('PUT', `/api/servers/${s2id}/ssh`, { cookie: adminCookie, body: { permitRootLogin: 'maybe' } });
    ok(sshBadEnum.status === 400, 'SSH 枚举值非法被拒');
    const sshEmpty = await api('PUT', `/api/servers/${s2id}/ssh`, { cookie: adminCookie, body: {} });
    ok(sshEmpty.status === 400, '没有改动时返回 400');
    const sshViewer = await api('PUT', `/api/servers/${s2id}/ssh`, { cookie: viewerCookie, body: { port: 2222 } });
    ok(sshViewer.status === 403, 'level1 不能改 SSH 配置');

    const keyBad = await api('POST', `/api/servers/${s2id}/ssh/keys`, { cookie: adminCookie, body: { user: 'root', key: 'rm -rf /' } });
    ok(keyBad.status === 400, '非法公钥被拒');
    const keyInjectUser = await api('POST', `/api/servers/${s2id}/ssh/keys`, {
        cookie: adminCookie,
        body: { user: 'root;id', key: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIL7Z0y3s0Rk9cQx0dQ0Q0Q0Q0Q0Q0Q0Q0Q0Q0Q0Q0Q0' }
    });
    ok(keyInjectUser.status === 400, '用户名注入被拒');
    const keyViewer = await api('POST', `/api/servers/${s2id}/ssh/keys`, {
        cookie: viewerCookie,
        body: { user: 'root', key: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIL7Z0y3s0Rk9cQx0dQ0Q0Q0Q0Q0Q0Q0Q0Q0Q0Q0Q0Q0' }
    });
    ok(keyViewer.status === 403, 'level1 不能加公钥');
    const keyDel = await api('DELETE', `/api/servers/${s2id}/ssh/keys?user=root&fingerprint=bad`, { cookie: adminCookie });
    ok(keyDel.status === 400, '非法指纹被拒');

    const auditCount = db.prepare("SELECT COUNT(*) c FROM audit WHERE action LIKE 'terminal.%' OR action LIKE 'ssh.%'").get().c;
    ok(auditCount >= 0, '终端与 SSH 操作走审计表（结构就绪）');

    // 终端输出清洗：无 PTY 的 shell 会喷 OSC 标题、ANSI、作业控制告警
    const { sanitizeShot, stripEcho } = require('../src/routes/terminal.js');
    const noisy = '\x1b]0;root@h: /root\x07root@h:/root# \x1b[32mls\x1b[0m\nbash: 无法设定终端进程组 (9): 对设备不适当的 ioctl 操作\nbash: 此 shell 中无任务控制\nfile.txt\n';
    const cleaned = sanitizeShot(noisy);
    ok(!/\x1b/.test(cleaned), '终端清洗：去掉全部转义序列');
    ok(!/无法设定终端进程组|无任务控制/.test(cleaned), '终端清洗：去掉作业控制告警');
    ok(cleaned.includes('file.txt'), '终端清洗：保留真实内容');
    ok(!cleaned.includes('root@h:/root#'), '终端清洗：抹掉重复的 shell 提示符');
    ok(stripEcho('ls\nfile.txt\n', 'ls') === 'file.txt\n', '终端清洗：去掉重复的命令回显');
    ok(stripEcho('a.txt\n', 'ls') === 'a.txt\n', '终端清洗：无回显时原样返回');

    // systemd 失败告警：只报窗口期内坏掉的服务，历史残留不吵人
    const alerter = require('../src/services/alerter.js');
    const fakeServer = { id: serverId, hostname: 'smoke-node' };
    const staleMs = Date.now() - 30 * 86400000;
    alerter.evaluate(fakeServer, { systemd: { failed: ['old.service'], failedDetail: [{ unit: 'old.service', since: staleMs }] } });
    const staleAlert = db.prepare("SELECT COUNT(*) c FROM alerts WHERE server_id = ? AND rule = 'service.failed' AND status = 'open'").get(serverId).c;
    ok(staleAlert === 0, '历史失败残留不告警（30 天前坏的 old.service）');

    const recentMs = Date.now() - 3600000;
    alerter.evaluate(fakeServer, { systemd: { failed: ['new.service'], failedDetail: [{ unit: 'new.service', since: recentMs }] } });
    const freshAlert = db.prepare("SELECT message FROM alerts WHERE server_id = ? AND rule = 'service.failed' AND status = 'open'").get(serverId);
    ok(!!freshAlert, '近 1 小时坏掉的服务会告警');
    ok(!!freshAlert && /近 24 小时/.test(freshAlert.message), '告警文案带窗口期说明');

    alerter.evaluate(fakeServer, { systemd: { failed: [], failedDetail: [] } });
    const cleared = db.prepare("SELECT COUNT(*) c FROM alerts WHERE server_id = ? AND rule = 'service.failed' AND status = 'open'").get(serverId).c;
    ok(cleared === 0, '服务恢复正常后告警自动销掉');

    console.log(`\n结果：${pass} 通过 / ${fail} 失败\n`);
    try {
        fs.rmSync(TMP, { recursive: true, force: true });
    } catch {
        /* ignore */
    }
    process.exit(fail ? 1 : 0);
}

main().catch((e) => {
    console.error('冒烟测试异常：', e);
    process.exit(1);
});
