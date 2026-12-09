#!/usr/bin/env node
/**
 * 北域监控 Agent（单文件、零依赖）
 *
 * 职责：
 *  1. 注册到主控（一次性 Token）
 *  2. 定时采集指标并上报（CPU/内存/磁盘/网络/负载/进程/PM2/systemd|openrc/fail2ban）
 *  3. 长轮询命令通道：拉取白名单动作并执行，回传结果（延迟 < 1 秒）
 *
 * 安全设计（v2.1 重写，修复 2.0 的命令注入）：
 *  - 只主动出站，不监听任何端口
 *  - **不再拼接任何 shell 字符串**：所有外部命令一律 execFile(file, args[])
 *  - 动作必须同时满足：主控已审批 + 类型在本地白名单 + 参数精确匹配白名单 + 时间戳新鲜
 *  - 日志读取、目录列举、过期文件清理全部用 Node fs 实现（不经过 tail/find）
 *  - 远程 Shell 仍然不在白名单内
 *
 * 配置：/etc/xuanjian-agent/config.json
 *   { "master": "https://monitor.xuanjian.top", "token": "一次性Token" }
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const https = require('node:https');
const http = require('node:http');
const { execFile } = require('node:child_process');

const CONFIG_PATH = process.env.AGENT_CONFIG || '/etc/xuanjian-agent/config.json';
const STATE_PATH = process.env.AGENT_STATE || path.join(path.dirname(CONFIG_PATH), 'state.json');
const DATA_DIR = process.env.AGENT_DATA_DIR || path.join(path.dirname(CONFIG_PATH), 'data');
const VERSION = '2.1.0';
const LOG_PATH = process.env.AGENT_LOG || '/var/log/xuanjian-agent.log';

/* ---------------- 基础工具 ---------------- */

function log(...args) {
    const line = `[${new Date().toISOString()}] ${args.join(' ')}`;
    try {
        fs.appendFileSync(LOG_PATH, line + '\n');
    } catch {
        /* 无写权限时忽略 */
    }
    console.log(line);
}

function readJson(p) {
    try {
        return JSON.parse(fs.readFileSync(p, 'utf8'));
    } catch {
        return null;
    }
}

function writeJson(p, v) {
    fs.mkdirSync(path.dirname(p), { recursive: true, mode: 0o700 });
    fs.writeFileSync(p, JSON.stringify(v, null, 2), { mode: 0o600 });
}

function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
}

/**
 * 执行外部命令（唯一入口，永不经过 shell）
 * @returns {Promise<{ok:boolean, code:number, stdout:string, stderr:string}>}
 */
function run(file, args = [], { timeout = 8000, env } = {}) {
    return new Promise((resolve) => {
        execFile(
            file,
            args.map(String),
            { timeout, maxBuffer: 8 * 1024 * 1024, env: env || process.env, windowsHide: true },
            (err, stdout, stderr) => {
                const out = String(stdout || '');
                const errOut = String(stderr || '');
                if (err) {
                    resolve({ ok: false, code: typeof err.code === 'number' ? err.code : 1, stdout: out, stderr: errOut || err.message });
                } else {
                    resolve({ ok: true, code: 0, stdout: out, stderr: errOut });
                }
            }
        );
    });
}

/** 只取 stdout，失败返回 '' */
async function out(file, args, opts) {
    const r = await run(file, args, opts);
    return r.ok ? r.stdout : '';
}

/* ---------------- 系统画像（发行版/init 系统） ---------------- */

function detectProfile() {
    let pretty = 'unknown';
    let id = '';
    try {
        const rel = fs.readFileSync('/etc/os-release', 'utf8');
        const p = /PRETTY_NAME="?([^"\n]+)"?/.exec(rel);
        const i = /^ID="?([^"\n]+)"?/m.exec(rel);
        if (p) pretty = p[1];
        if (i) id = i[1];
    } catch {
        /* ignore */
    }
    const hasSystemd = fs.existsSync('/run/systemd/system');
    const hasOpenrc = fs.existsSync('/sbin/openrc') || fs.existsSync('/sbin/rc-service');
    return {
        id,
        pretty,
        init: hasSystemd ? 'systemd' : hasOpenrc ? 'openrc' : 'unknown',
        hasFail2ban: fs.existsSync('/usr/bin/fail2ban-client') || fs.existsSync('/usr/local/bin/fail2ban-client')
    };
}

const PROFILE = detectProfile();

/* ---------------- 采集：CPU / 内存 / 磁盘 / 网络 / 负载 ---------------- */

let lastCpu = null;
let lastNet = null;

function readCpuTimes() {
    try {
        const line = fs.readFileSync('/proc/stat', 'utf8').split('\n')[0];
        const parts = line.trim().split(/\s+/).slice(1).map(Number);
        const idle = parts[3] + (parts[4] || 0);
        const total = parts.reduce((a, b) => a + b, 0);
        return { idle, total };
    } catch {
        return null;
    }
}

function cpuUsage() {
    const cur = readCpuTimes();
    if (!cur) return { usage: 0, cores: os.cpus().length };
    let usage = 0;
    if (lastCpu) {
        const dt = cur.total - lastCpu.total;
        const di = cur.idle - lastCpu.idle;
        usage = dt > 0 ? Math.max(0, Math.min(100, (1 - di / dt) * 100)) : 0;
    }
    lastCpu = cur;
    return { usage: Number(usage.toFixed(1)), cores: os.cpus().length };
}

function memory() {
    try {
        const m = {};
        for (const line of fs.readFileSync('/proc/meminfo', 'utf8').split('\n')) {
            const [k, v] = line.split(':');
            if (k && v) m[k.trim()] = Number(v.trim().split(/\s+/)[0]);
        }
        const total = m.MemTotal || 0;
        const avail = m.MemAvailable || m.MemFree || 0;
        return {
            totalMb: Math.round(total / 1024),
            usedMb: Math.round((total - avail) / 1024),
            availMb: Math.round(avail / 1024),
            pct: total ? Number((((total - avail) / total) * 100).toFixed(1)) : 0,
            swapTotalMb: Math.round((m.SwapTotal || 0) / 1024),
            swapFreeMb: Math.round((m.SwapFree || 0) / 1024)
        };
    } catch {
        const total = os.totalmem();
        const free = os.freemem();
        return {
            totalMb: Math.round(total / 1048576),
            usedMb: Math.round((total - free) / 1048576),
            availMb: Math.round(free / 1048576),
            pct: Number((((total - free) / total) * 100).toFixed(1)),
            swapTotalMb: 0,
            swapFreeMb: 0
        };
    }
}

async function disks() {
    const r = await run('df', ['-P', '-k']);
    const rows = [];
    for (const line of r.stdout.split('\n').slice(1)) {
        const parts = line.trim().split(/\s+/);
        if (parts.length < 6) continue;
        const [dev, total, used, avail, pct, ...mountParts] = parts;
        if (!dev.startsWith('/dev/')) continue;
        rows.push({
            dev,
            mount: mountParts.join(' '),
            totalMb: Math.round(Number(total) / 1024),
            usedMb: Math.round(Number(used) / 1024),
            availMb: Math.round(Number(avail) / 1024),
            pct: Number(String(pct).replace('%', ''))
        });
    }
    return rows
        .filter((d) => d.mount && d.mount.split('/').length <= 3)
        .sort((a, b) => b.totalMb - a.totalMb)
        .slice(0, 6);
}

function network() {
    try {
        const lines = fs.readFileSync('/proc/net/dev', 'utf8').split('\n').slice(2);
        let rx = 0;
        let tx = 0;
        for (const line of lines) {
            const parts = line.split(':');
            if (parts.length !== 2) continue;
            const name = parts[0].trim();
            if (name === 'lo') continue;
            const nums = parts[1].trim().split(/\s+/).map(Number);
            rx += nums[0] || 0;
            tx += nums[8] || 0;
        }
        const now = Date.now();
        let rxRate = 0;
        let txRate = 0;
        if (lastNet) {
            const dt = (now - lastNet.at) / 1000;
            if (dt > 0) {
                rxRate = Math.max(0, Math.round((rx - lastNet.rx) / dt));
                txRate = Math.max(0, Math.round((tx - lastNet.tx) / dt));
            }
        }
        lastNet = { rx, tx, at: now };
        return { rxBytes: rx, txBytes: tx, rxRate, txRate };
    } catch {
        return { rxBytes: 0, txBytes: 0, rxRate: 0, txRate: 0 };
    }
}

function loadAvg() {
    try {
        const p = fs.readFileSync('/proc/loadavg', 'utf8').trim().split(/\s+/).map(Number);
        return { load1: p[0], load5: p[1], load15: p[2], procs: Number((p[3] || '0/0').split('/')[1] || 0) };
    } catch {
        return { load1: os.loadavg()[0], load5: os.loadavg()[1], load15: os.loadavg()[2], procs: 0 };
    }
}

function uptimeSec() {
    try {
        return Math.round(Number(fs.readFileSync('/proc/uptime', 'utf8').split(' ')[0]));
    } catch {
        return Math.round(os.uptime());
    }
}

/** 网卡地址（内网/公网分开，供面板展示与运维定位） */
function netAddresses() {
    const ifaces = os.networkInterfaces();
    const ips = [];
    for (const [name, list] of Object.entries(ifaces)) {
        for (const a of list || []) {
            if (a.family !== 'IPv4' || a.internal) continue;
            ips.push({ iface: name, address: a.address });
        }
    }
    const isPrivate = (ip) =>
        /^10\./.test(ip) || /^192\.168\./.test(ip) || /^172\.(1[6-9]|2\d|3[01])\./.test(ip) || /^169\.254\./.test(ip);
    return {
        all: ips,
        internal: ips.filter((i) => isPrivate(i.address)).map((i) => i.address),
        public: ips.filter((i) => !isPrivate(i.address)).map((i) => i.address)
    };
}

/* ---------------- 采集：进程 / PM2 / 服务 / fail2ban ---------------- */

async function topProcesses(limit = 12) {
    const r = await run('ps', ['-eo', 'pid,pcpu,pmem,rss,etime,comm', '--sort=-pcpu', '--no-headers']);
    return r.stdout
        .split('\n')
        .filter((l) => l.trim())
        .slice(0, limit)
        .map((l) => {
            const parts = l.trim().split(/\s+/);
            return {
                pid: Number(parts[0]),
                cpu: Number(parts[1]),
                mem: Number(parts[2]),
                rssMb: Math.round(Number(parts[3]) / 1024),
                etime: parts[4],
                name: parts.slice(5).join(' ')
            };
        });
}

async function pm2List() {
    const PATH_ENV = '/usr/local/bin:/usr/bin:/bin:/usr/local/sbin:/usr/sbin:/sbin';
    let r = await run('pm2', ['jlist'], { env: { ...process.env, HOME: '/root', PATH: PATH_ENV }, timeout: 12000 });
    if (!r.ok || !r.stdout.trim()) {
        r = await run('bash', ['-lc', 'pm2 jlist'], { timeout: 12000 });
    }
    if (!r.ok || !r.stdout.trim()) return [];
    try {
        const arr = JSON.parse(r.stdout);
        if (!Array.isArray(arr)) return [];
        return arr.map((p) => {
            const e = p.pm2_env || {};
            const mon = p.monit || {};
            return {
                name: e.name,
                status: e.status,
                restarts: e.restart_time || 0,
                cpu: mon.cpu || 0,
                memMb: Math.round((mon.memory || 0) / 1048576),
                uptimeSec: e.pm_uptime ? Math.round((Date.now() - e.pm_uptime) / 1000) : 0
            };
        });
    } catch {
        return [];
    }
}

function parseUnits(text) {
    return text
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean)
        .map((l) => l.split(/\s+/).find((t) => /\.service$/.test(t)))
        .filter(Boolean);
}

async function systemdSummary() {
    if (PROFILE.init !== 'systemd') return { kind: PROFILE.init, runningCount: 0, running: [], failed: [] };
    const running = await out('systemctl', ['list-units', '--type=service', '--state=running', '--no-legend', '--no-pager']);
    const failedOut = await out('systemctl', ['list-units', '--type=service', '--state=failed', '--no-legend', '--no-pager']);
    const units = parseUnits(running);
    const failed = parseUnits(failedOut);
    return { kind: 'systemd', runningCount: units.length, running: units.slice(0, 40), failed };
}

async function openrcSummary() {
    const r = await run('rc-status', ['-a', '--no-color'], { timeout: 10000 });
    const running = [];
    const failed = [];
    for (const line of r.stdout.split('\n')) {
        const m = /^\s*([A-Za-z0-9_.\-@]+)\s+\[\s*(started|stopped|crashed|starting)\s*\]/.exec(line);
        if (!m) continue;
        if (m[2] === 'started') running.push(m[1]);
        if (m[2] === 'crashed') failed.push(m[1]);
    }
    return { kind: 'openrc', runningCount: running.length, running: running.slice(0, 40), failed };
}

async function servicesSummary() {
    try {
        return PROFILE.init === 'systemd' ? await systemdSummary() : await openrcSummary();
    } catch {
        return { kind: PROFILE.init, runningCount: 0, running: [], failed: [] };
    }
}

async function fail2banInfo() {
    if (!PROFILE.hasFail2ban) return { installed: false, jails: [] };
    const st = await run('fail2ban-client', ['status']);
    if (!st.ok) return { installed: false, jails: [] };
    const jails = [];
    const m = /Jail list:\s*(.+)/.exec(st.stdout);
    if (m) {
        for (const jail of m[1].split(',').map((s) => s.trim()).filter(Boolean)) {
            const detail = await run('fail2ban-client', ['status', jail]);
            const banned = /Currently banned:\s*(\d+)/.exec(detail.stdout);
            const total = /Total banned:\s*(\d+)/.exec(detail.stdout);
            const list = /Banned IP list:\s*(.*)/.exec(detail.stdout);
            jails.push({
                name: jail,
                currentlyBanned: banned ? Number(banned[1]) : 0,
                totalBanned: total ? Number(total[1]) : 0,
                bannedIps: list
                    ? list[1]
                          .split(/\s+/)
                          .map((s) => s.trim())
                          .filter(Boolean)
                          .slice(0, 30)
                    : []
            });
        }
    }
    return { installed: true, jails };
}

function osInfo() {
    return {
        hostname: os.hostname(),
        os: PROFILE.pretty,
        id: PROFILE.id,
        init: PROFILE.init,
        kernel: os.release(),
        arch: os.arch(),
        nodeVersion: process.version
    };
}

async function collect() {
    const [diskList, procs, pm2, svc, f2b] = await Promise.all([disks(), topProcesses(), pm2List(), servicesSummary(), fail2banInfo()]);
    return {
        ts: Date.now(),
        agentVersion: VERSION,
        os: osInfo(),
        cpu: cpuUsage(),
        mem: memory(),
        load: loadAvg(),
        uptimeSec: uptimeSec(),
        disks: diskList,
        net: network(),
        netAddr: netAddresses(),
        procs,
        pm2,
        systemd: svc,
        fail2ban: f2b,
        caps: Object.keys(ACTIONS)
    };
}

/* ---------------- HTTP 客户端（零依赖） ---------------- */

function request(baseUrl, method, urlPath, token, body, timeoutMs = 25000) {
    return new Promise((resolve) => {
        let u;
        try {
            u = new URL(urlPath, baseUrl);
        } catch {
            return resolve({ ok: false, status: 0, error: 'bad url' });
        }
        const isHttps = u.protocol === 'https:';
        const data = body ? Buffer.from(JSON.stringify(body)) : null;
        const headers = { 'User-Agent': `northland-agent/${VERSION}` };
        if (token) headers['X-Agent-Token'] = token;
        if (data) {
            headers['Content-Type'] = 'application/json';
            headers['Content-Length'] = data.length;
        } else if (method !== 'GET') {
            headers['Content-Length'] = 0;
        }
        const mod = isHttps ? https : http;
        const req = mod.request(
            {
                hostname: u.hostname,
                port: u.port || (isHttps ? 443 : 80),
                path: u.pathname + u.search,
                method,
                headers,
                timeout: timeoutMs,
                rejectUnauthorized: true
            },
            (res) => {
                const chunks = [];
                res.on('data', (c) => chunks.push(c));
                res.on('end', () => {
                    const text = Buffer.concat(chunks).toString('utf8');
                    let json = null;
                    try {
                        json = JSON.parse(text);
                    } catch {
                        json = null;
                    }
                    resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, json, text });
                });
            }
        );
        req.on('timeout', () => {
            req.destroy();
            resolve({ ok: false, status: 0, error: 'timeout' });
        });
        req.on('error', (e) => resolve({ ok: false, status: 0, error: e.message }));
        if (data) req.write(data);
        req.end();
    });
}

/* ---------------- 白名单（精确匹配，不再用前缀） ---------------- */

/** 允许重启/操作的 systemd / openrc 服务（精确名字，白名单外一律拒绝） */
const ALLOWED_UNITS = new Set([
    'xuanjian-group-bot.service',
    'napcat.service',
    'nginx.service',
    'mysql.service',
    'mariadb.service',
    'redis.service',
    'redis-server.service',
    'docker.service',
    'fail2ban.service',
    'cron.service',
    'northland-monitor.service'
]);
/** openrc 版本（无 .service 后缀） */
const ALLOWED_OPENRC = new Set(['nginx', 'mysql', 'mariadb', 'redis', 'docker', 'fail2ban', 'crond']);

/** 允许操作的 pm2 进程（精确名字） */
const ALLOWED_PM2 = new Set(['xuanjian-guild', 'monitor', 'zhuopu', 'beiyu', 'nork', 'northbooker', 'xuanjian-notice', 'napcat']);

/** 允许读取的日志目录（路径前缀，且做 realpath + 越界检查） */
const ALLOWED_LOG_PREFIXES = ['/var/log/', '/var/www/', '/opt/', '/root/.pm2/logs/'];
/** 文件管理允许访问的根目录 */
const ALLOWED_FILE_ROOTS = ['/var/www/', '/var/log/', '/opt/', '/root/', '/etc/nginx/', '/srv/', '/home/', '/tmp/', '/var/lib/'];
/** 允许清理的备份目录（精确值，必须带结尾斜杠） */
const ALLOWED_CLEANUP_DIRS = new Set(['/var/beifen/', '/opt/minecraft-backups/', '/tmp/']);

const UNIT_RE = /^[A-Za-z0-9@._-]{1,64}$/;
const PM2_RE = /^[A-Za-z0-9@._-]{1,64}$/;
const JAIL_RE = /^[A-Za-z0-9_.-]{1,40}$/;
const IP_RE = /^[0-9a-fA-F.:]{3,45}$/;

function safeUnit(unit) {
    const v = String(unit || '');
    if (!UNIT_RE.test(v)) return null;
    if (PROFILE.init === 'systemd') {
        const name = v.endsWith('.service') ? v : v + '.service';
        return ALLOWED_UNITS.has(name) ? name : null;
    }
    const bare = v.replace(/\.service$/, '');
    return ALLOWED_OPENRC.has(bare) ? bare : null;
}

/**
 * 规范化并校验路径是否落在允许根目录内（防目录穿越 / 符号链接越界）
 */
function safeFilePath(input, { allowRootDir = false } = {}) {
    const raw = String(input || '');
    if (!raw || raw.includes('\0') || raw.includes('..')) return null;
    const abs = path.isAbsolute(raw) ? raw : path.resolve(raw);
    let resolved;
    try {
        resolved = fs.realpathSync(abs);
    } catch {
        resolved = path.normalize(abs);
    }
    const ok = ALLOWED_FILE_ROOTS.some((root) => {
        const r = root.replace(/\/$/, '');
        return resolved === r || resolved.startsWith(root);
    });
    if (!ok) return null;
    if (!allowRootDir) {
        try {
            if (fs.statSync(resolved).isDirectory()) return null;
        } catch {
            /* 文件不存在时交给调用方报错 */
        }
    }
    return resolved;
}

function isBinary(buf) {
    const n = Math.min(buf.length, 4096);
    for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
    return false;
}

/** 纯 Node 实现的 tail（不调用 tail/find，无注入面） */
function tailFile(file, lines) {
    const st = fs.statSync(file);
    const maxBytes = 2 * 1024 * 1024;
    const start = Math.max(0, st.size - maxBytes);
    const len = st.size - start;
    const fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(len);
    try {
        fs.readSync(fd, buf, 0, len, start);
    } finally {
        fs.closeSync(fd);
    }
    const text = buf.toString('utf8');
    const arr = text.split('\n');
    if (start > 0) arr.shift();
    return arr.slice(-lines).join('\n');
}

/* ---------------- 加固：SSH / fail2ban ---------------- */

const STATE_DIR = DATA_DIR;
const SSH_DROPIN = '/etc/ssh/sshd_config.d/99-northland.conf';
const MATCH_BEGIN = '# BEGIN northland-managed';
const MATCH_END = '# END northland-managed';

function ensureDir(p) {
    fs.mkdirSync(p, { recursive: true, mode: 0o700 });
}

function replaceBlock(file, block) {
    let existing = '';
    try {
        existing = fs.readFileSync(file, 'utf8');
    } catch {
        existing = '';
    }
    const start = existing.indexOf(MATCH_BEGIN);
    const end = existing.indexOf(MATCH_END);
    let next;
    if (start >= 0 && end > start) {
        next = existing.slice(0, start) + block + existing.slice(end + MATCH_END.length).replace(/^\n*/, '\n');
    } else {
        next = existing ? existing.replace(/\n*$/, '\n\n') + block + '\n' : block + '\n';
    }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, next, { mode: 0o644 });
    return next;
}

async function sshHarden(p) {
    if (PROFILE.init !== 'systemd') return { ok: false, output: '当前 init 系统不支持自动回滚（仅 systemd）' };
    const permitRootLogin = String(p.permitRootLogin || 'prohibit-password');
    const passwordAuth = String(p.passwordAuth || 'no');
    const maxAuthTries = Math.min(Math.max(Number(p.maxAuthTries) || 3, 1), 10);
    const port = p.port ? Math.min(Math.max(Number(p.port), 1), 65535) : 0;

    if (!['yes', 'no', 'prohibit-password', 'forced-commands-only'].includes(permitRootLogin)) return { ok: false, output: 'permitRootLogin 取值非法' };
    if (!['yes', 'no'].includes(passwordAuth)) return { ok: false, output: 'passwordAuth 取值非法' };

    ensureDir(STATE_DIR);
    const backup = path.join(STATE_DIR, 'sshd-dropin.backup');
    let hadFile = false;
    try {
        fs.copyFileSync(SSH_DROPIN, backup);
        hadFile = true;
    } catch {
        hadFile = false;
    }

    const lines = [
        MATCH_BEGIN,
        '# 由监控面板下发，修改请走面板（面板会在 10 分钟内自动确认，否则回滚）',
        `PermitRootLogin ${permitRootLogin}`,
        `PasswordAuthentication ${passwordAuth}`,
        `MaxAuthTries ${maxAuthTries}`,
        ...(port ? [`Port ${port}`] : []),
        MATCH_END
    ];
    replaceBlock(SSH_DROPIN, lines.join('\n'));

    const test = await run('sshd', ['-t'], { timeout: 15000 });
    if (!test.ok) {
        // 立即回滚，绝不把坏配置留在机器上
        if (hadFile) fs.copyFileSync(backup, SSH_DROPIN);
        else fs.rmSync(SSH_DROPIN, { force: true });
        return { ok: false, output: 'sshd 配置校验失败，已自动回滚：\n' + (test.stderr || test.stdout) };
    }

    // 写回滚脚本 + 定时器（默认 10 分钟未确认则自动恢复）
    const minutes = Math.min(Math.max(Number(p.rollbackMinutes) || 10, 1), 60);
    const rbScript = path.join(STATE_DIR, 'ssh-rollback.sh');
    const restore = hadFile ? `cp -p '${backup}' '${SSH_DROPIN}'` : `rm -f '${SSH_DROPIN}'`;
    fs.writeFileSync(rbScript, `#!/bin/sh\n# 自动回滚（未在面板确认时触发）\n${restore}\nsystemctl reload ssh 2>/dev/null || systemctl reload sshd 2>/dev/null || true\n`, {
        mode: 0o700
    });

    await run('systemctl', ['stop', 'northland-ssh-rb.timer'], { timeout: 5000 });
    await run('systemctl', ['reset-failed', 'northland-ssh-rb.service'], { timeout: 5000 });
    const timer = await run(
        'systemd-run',
        ['--on-active', `${minutes}min`, '--unit', 'northland-ssh-rb', '--collect', '/bin/sh', rbScript],
        { timeout: 15000 }
    );

    const reload = await run('systemctl', ['reload', 'ssh'], { timeout: 20000 });
    const reloadOk = reload.ok ? reload : await run('systemctl', ['reload', 'sshd'], { timeout: 20000 });

    return {
        ok: true,
        output: [
            `已写入 ${SSH_DROPIN}`,
            `PermitRootLogin=${permitRootLogin} PasswordAuthentication=${passwordAuth} MaxAuthTries=${maxAuthTries}${port ? ` Port=${port}` : ''}`,
            `sshd -t 校验通过；配置已 reload（${reloadOk.ok ? 'ok' : '需手动 reload'}）`,
            timer.ok ? `自动回滚定时器已启动：${minutes} 分钟后若未在面板确认将恢复原配置` : `回滚定时器创建失败：${timer.stderr || timer.stdout}`,
            '请在面板点击「确认生效」，否则会自动回滚。'
        ].join('\n')
    };
}

async function sshConfirm() {
    const r1 = await run('systemctl', ['stop', 'northland-ssh-rb.timer'], { timeout: 8000 });
    const r2 = await run('systemctl', ['stop', 'northland-ssh-rb.service'], { timeout: 8000 });
    await run('systemctl', ['reset-failed', 'northland-ssh-rb.service'], { timeout: 5000 });
    const ok = r1.ok || r2.ok;
    return { ok: true, output: ok ? '已取消自动回滚定时器，新配置生效。' : '没有待回滚的定时器（可能已超时回滚或已确认）。' };
}

async function fail2banJail(p) {
    const jail = String(p.jail || 'sshd');
    if (!JAIL_RE.test(jail)) return { ok: false, output: 'jail 名称非法' };
    const maxretry = Math.min(Math.max(Number(p.maxretry) || 5, 1), 50);
    const bantime = Math.min(Math.max(Number(p.bantime) || 3600, 60), 31536000);
    const findtime = Math.min(Math.max(Number(p.findtime) || 600, 60), 86400);
    const file = `/etc/fail2ban/jail.d/northland-${jail}.local`;
    const block = [
        MATCH_BEGIN,
        `[${jail}]`,
        'enabled = true',
        `maxretry = ${maxretry}`,
        `bantime = ${bantime}`,
        `findtime = ${findtime}`,
        MATCH_END
    ].join('\n');
    replaceBlock(file, block);
    const reload = await run('fail2ban-client', ['reload'], { timeout: 30000 });
    return {
        ok: reload.ok,
        output: `已写入 ${file}\nmaxretry=${maxretry} bantime=${bantime}s findtime=${findtime}s\nfail2ban reload：${reload.ok ? '成功' : reload.stderr || reload.stdout}`
    };
}

/* ---------------- 动作表 ---------------- */

const ACTIONS = {
    'service.restart': {
        validate: (p) => !!safeUnit(p.unit),
        run: async (p) => {
            const unit = safeUnit(p.unit);
            const r = PROFILE.init === 'systemd' ? await run('systemctl', ['restart', unit], { timeout: 60000 }) : await run('rc-service', [unit, 'restart'], { timeout: 60000 });
            return r.ok ? `已重启 ${unit}` : `重启失败：${r.stderr || r.stdout}`;
        }
    },
    'service.start': {
        validate: (p) => !!safeUnit(p.unit),
        run: async (p) => {
            const unit = safeUnit(p.unit);
            const r = PROFILE.init === 'systemd' ? await run('systemctl', ['start', unit], { timeout: 60000 }) : await run('rc-service', [unit, 'start'], { timeout: 60000 });
            return r.ok ? `已启动 ${unit}` : `启动失败：${r.stderr || r.stdout}`;
        }
    },
    'service.stop': {
        validate: (p) => !!safeUnit(p.unit),
        run: async (p) => {
            const unit = safeUnit(p.unit);
            const r = PROFILE.init === 'systemd' ? await run('systemctl', ['stop', unit], { timeout: 60000 }) : await run('rc-service', [unit, 'stop'], { timeout: 60000 });
            return r.ok ? `已停止 ${unit}` : `停止失败：${r.stderr || r.stdout}`;
        }
    },
    'pm2.restart': {
        validate: (p) => PM2_RE.test(String(p.name || '')) && ALLOWED_PM2.has(String(p.name)),
        run: async (p) => {
            const env = { ...process.env, HOME: '/root', PATH: '/usr/local/bin:/usr/bin:/bin' };
            const r = await run('pm2', ['restart', String(p.name), '--update-env'], { timeout: 60000, env });
            return r.ok ? `已重启 pm2:${p.name}` : `重启失败：${r.stderr || r.stdout}`;
        }
    },
    'log.tail': {
        validate: (p) => {
            const f = String(p.path || '');
            if (!ALLOWED_LOG_PREFIXES.some((pre) => f.startsWith(pre))) return false;
            return safeFilePath(f) !== null;
        },
        run: async (p) => {
            const file = safeFilePath(p.path);
            if (!file) return '路径不在允许范围内';
            const lines = Math.min(Math.max(Number(p.lines) || 100, 1), 2000);
            return tailFile(file, lines).slice(0, 200000);
        }
    },
    'disk.cleanup': {
        validate: (p) => ALLOWED_CLEANUP_DIRS.has(String(p.target || '')),
        run: async (p) => {
            const dir = String(p.target);
            const keepDays = Math.min(Math.max(Number(p.keepDays) || 3, 1), 365);
            const cutoff = Date.now() - keepDays * 86400000;
            let deleted = 0;
            let freedMb = 0;
            for (const name of fs.readdirSync(dir)) {
                const full = path.join(dir, name);
                try {
                    const st = fs.lstatSync(full);
                    if (!st.isFile()) continue;
                    if (st.mtimeMs >= cutoff) continue;
                    fs.unlinkSync(full);
                    deleted++;
                    freedMb += st.size / 1048576;
                } catch {
                    /* 单个文件失败不影响其它 */
                }
            }
            return `已清理 ${deleted} 个超过 ${keepDays} 天的文件，释放约 ${freedMb.toFixed(1)} MB`;
        }
    },
    'log.list': {
        validate: () => true,
        run: async () => {
            const rows = [];
            const scan = (dir, label) => {
                let names = [];
                try {
                    names = fs.readdirSync(dir);
                } catch {
                    return;
                }
                for (const name of names) {
                    if (!name.endsWith('.log')) continue;
                    const full = path.join(dir, name);
                    try {
                        const st = fs.lstatSync(full);
                        if (!st.isFile() || st.size > 50 * 1048576) continue;
                        rows.push({ path: full, group: label, size: st.size, mtime: st.mtimeMs });
                    } catch {
                        /* ignore */
                    }
                }
            };
            scan('/var/log', '系统日志');
            scan('/root/.pm2/logs', 'PM2 日志');
            scan('/var/www', '站点日志');
            rows.sort((a, b) => b.mtime - a.mtime);
            return JSON.stringify(rows.slice(0, 60));
        }
    },
    'fail2ban.ban': {
        validate: (p) => JAIL_RE.test(String(p.jail || '')) && IP_RE.test(String(p.ip || '')),
        run: async (p) => {
            const r = await run('fail2ban-client', ['set', String(p.jail), 'banip', String(p.ip)], { timeout: 20000 });
            return (r.stdout || r.stderr || '').trim() || (r.ok ? '已执行封禁' : '执行失败');
        }
    },
    'fail2ban.unban': {
        validate: (p) => JAIL_RE.test(String(p.jail || '')) && IP_RE.test(String(p.ip || '')),
        run: async (p) => {
            const r = await run('fail2ban-client', ['set', String(p.jail), 'unbanip', String(p.ip)], { timeout: 20000 });
            return (r.stdout || r.stderr || '').trim() || (r.ok ? '已执行解封' : '执行失败');
        }
    },
    'fail2ban.jail': {
        validate: (p) => JAIL_RE.test(String(p.jail || 'sshd')) && PROF_IS_ROOT(),
        run: async (p) => fail2banJail(p)
    },
    'ssh.harden': {
        validate: (p) => {
            if (Number(p.port) && !(Number(p.port) >= 1 && Number(p.port) <= 65535)) return false;
            return ['yes', 'no', 'prohibit-password', 'forced-commands-only'].includes(String(p.permitRootLogin || 'prohibit-password'));
        },
        run: async (p) => sshHarden(p)
    },
    'ssh.confirm': {
        validate: () => true,
        run: async () => sshConfirm()
    },
    'file.list': {
        validate: (p) => safeFilePath(p.path || '/var/www', { allowRootDir: true }) !== null,
        run: async (p) => {
            const dir = safeFilePath(p.path || '/var/www', { allowRootDir: true });
            if (!dir) return JSON.stringify({ error: '路径不在允许范围内' });
            let names;
            try {
                names = fs.readdirSync(dir, { withFileTypes: true });
            } catch (e) {
                return JSON.stringify({ error: '读取目录失败：' + e.message });
            }
            const entries = names
                .filter((d) => !d.name.startsWith('.git'))
                .map((d) => {
                    const full = path.join(dir, d.name);
                    let size = 0;
                    let mtime = 0;
                    try {
                        const st = fs.lstatSync(full);
                        size = st.size;
                        mtime = st.mtimeMs;
                    } catch {
                        /* ignore */
                    }
                    return { name: d.name, path: full, isDir: d.isDirectory(), isLink: d.isSymbolicLink(), size, mtime };
                })
                .sort((a, b) => Number(b.isDir) - Number(a.isDir) || a.name.localeCompare(b.name));
            return JSON.stringify({ path: dir, parent: path.dirname(dir), entries });
        }
    },
    'file.read': {
        validate: (p) => safeFilePath(p.path) !== null,
        run: async (p) => {
            const file = safeFilePath(p.path);
            if (!file) return '路径不在允许范围内';
            const st = fs.statSync(file);
            const offset = Math.max(Number(p.offset) || 0, 0);
            const maxBytes = Math.min(Math.max(Number(p.maxBytes) || 262144, 1024), 1048576);
            const len = Math.min(Math.max(st.size - offset, 0), maxBytes);
            const buf = Buffer.alloc(len);
            const fd = fs.openSync(file, 'r');
            try {
                fs.readSync(fd, buf, 0, len, offset);
            } finally {
                fs.closeSync(fd);
            }
            if (isBinary(buf)) return '__BINARY__:' + file;
            return JSON.stringify({ path: file, size: st.size, offset, bytes: len, eof: offset + len >= st.size, content: buf.toString('utf8') });
        }
    },
    'file.download': {
        validate: (p) => safeFilePath(p.path) !== null,
        run: async (p) => {
            const file = safeFilePath(p.path);
            if (!file) return JSON.stringify({ error: '路径不在允许范围内' });
            const st = fs.statSync(file);
            const chunk = 262144; // 256KB/片，分块回传避免心跳超时
            const offset = Math.max(Number(p.offset) || 0, 0);
            const len = Math.min(chunk, Math.max(st.size - offset, 0));
            const buf = Buffer.alloc(len);
            const fd = fs.openSync(file, 'r');
            try {
                fs.readSync(fd, buf, 0, len, offset);
            } finally {
                fs.closeSync(fd);
            }
            return JSON.stringify({
                name: path.basename(file),
                size: st.size,
                offset,
                bytes: len,
                eof: offset + len >= st.size,
                base64: buf.toString('base64')
            });
        }
    },
    'system.info': {
        validate: () => true,
        run: async () => {
            const [uname, df, freeOut] = await Promise.all([run('uname', ['-a']), run('df', ['-h', '/']), run('free', ['-m'])]);
            const mem = memory();
            return [
                uname.stdout.trim(),
                '',
                df.stdout.trim(),
                '',
                freeOut.stdout.trim(),
                '',
                `profile: ${PROFILE.pretty} / init=${PROFILE.init} / node=${process.version}`,
                `memory: ${mem.usedMb}/${mem.totalMb} MB (${mem.pct}%)`
            ]
                .join('\n')
                .slice(0, 20000);
        }
    }
};

/** 判断是否以 root 运行（改配置类动作需要） */
function PROF_IS_ROOT() {
    try {
        return typeof process.getuid === 'function' ? process.getuid() === 0 : false;
    } catch {
        return false;
    }
}

async function runAction(action) {
    const def = ACTIONS[action.type];
    if (!def) return { ok: false, output: `动作类型不在白名单: ${action.type}` };
    let params = action.params || {};
    if (typeof params === 'string') {
        try {
            params = JSON.parse(params);
        } catch {
            return { ok: false, output: '参数不是合法 JSON' };
        }
    }
    try {
        if (!def.validate(params)) return { ok: false, output: '参数未通过本地白名单校验' };
    } catch (e) {
        return { ok: false, output: '参数校验异常：' + e.message };
    }
    // 时间戳新鲜度（防止重放）
    const age = Date.now() - Number(action.createdAt || 0);
    if (!Number.isFinite(age) || age < -60000 || age > 120000) return { ok: false, output: '动作已过期（超过 2 分钟）' };
    try {
        const output = await def.run(params);
        return { ok: true, output: String(output || '完成').slice(0, 200000) };
    } catch (e) {
        return { ok: false, output: '执行失败: ' + (e && e.message ? e.message : String(e)) };
    }
}

/* ---------------- 主循环 ---------------- */

async function main() {
    const cfg = readJson(CONFIG_PATH);
    if (!cfg || !cfg.master || !cfg.token) {
        log('缺少配置：需要在 ' + CONFIG_PATH + ' 写入 {"master":"...","token":"..."}');
        process.exit(1);
    }
    const master = String(cfg.master).replace(/\/+$/, '');
    let state = readJson(STATE_PATH) || {};

    log(`Agent ${VERSION} 启动，主控 ${master}，主机 ${os.hostname()}，profile=${PROFILE.pretty}/${PROFILE.init}`);

    if (!state.serverId) {
        const info = await collect();
        const res = await request(master, 'POST', '/api/agent/register', cfg.token, {
            hostname: os.hostname(),
            os: info.os,
            agentVersion: VERSION,
            addresses: info.netAddr
        });
        if (!res.ok || !res.json || !res.json.serverId) {
            log('注册失败：' + (res.json && res.json.error ? res.json.error : res.text || res.status || res.error));
            process.exit(1);
        }
        state = { serverId: res.json.serverId, intervalMs: res.json.intervalMs || 10000, token: res.json.token || cfg.token };
        writeJson(STATE_PATH, state);
        log(`注册成功，serverId=${state.serverId}，采集间隔 ${state.intervalMs}ms`);
    }

    const token = state.token || cfg.token;
    const interval = Math.max(5000, Math.min(Number(state.intervalMs) || 10000, 60000));
    let consecutiveFails = 0;

    /* 指标上报循环 */
    const reportTick = async () => {
        try {
            const metrics = await collect();
            const res = await request(master, 'POST', '/api/agent/report', token, { serverId: state.serverId, metrics });
            if (!res.ok) {
                consecutiveFails++;
                log(`上报失败(${consecutiveFails})：` + (res.status ? 'HTTP ' + res.status : res.error || 'unknown'));
                if (res.status === 401 || res.status === 403) {
                    log('Token 失效，清理 state 后退出等待重新安装');
                    try {
                        fs.unlinkSync(STATE_PATH);
                    } catch {
                        /* ignore */
                    }
                    process.exit(2);
                }
            } else {
                if (consecutiveFails > 0) log('上报恢复正常');
                consecutiveFails = 0;
                // 兼容旧主控：上报响应里也可能带动作
                const actions = (res.json && res.json.actions) || [];
                for (const action of actions) await executeAndReport(action, token, master, state);
            }
        } catch (e) {
            log('上报异常：' + (e && e.stack ? e.stack : e));
        }
        setTimeout(reportTick, interval);
    };

    /* 命令通道：长轮询，动作到达即执行（延迟 < 1s） */
    let commandBackoff = 1000;
    const commandLoop = async () => {
        for (;;) {
            let res;
            try {
                res = await request(master, 'GET', `/api/agent/commands?wait=25&sid=${state.serverId}`, token, null, 35000);
            } catch (e) {
                res = { ok: false, error: e.message };
            }
            if (res.ok && res.json) {
                commandBackoff = 1000;
                const actions = res.json.actions || [];
                for (const action of actions) await executeAndReport(action, token, master, state);
            } else {
                log(`命令通道异常(${res.status || res.error || 'unknown'})，${Math.round(commandBackoff / 1000)}s 后重试`);
                await sleep(commandBackoff);
                commandBackoff = Math.min(commandBackoff * 2, 30000);
            }
        }
    };

    reportTick();
    commandLoop();

    for (const sig of ['SIGTERM', 'SIGINT']) {
        process.on(sig, () => {
            log(`收到 ${sig}，退出`);
            process.exit(0);
        });
    }
    process.on('uncaughtException', (e) => log('未捕获异常：' + (e && e.stack ? e.stack : e)));
    process.on('unhandledRejection', (e) => log('未处理 Promise：' + String(e)));
}

async function executeAndReport(action, token, master, state) {
    log(`执行动作 ${action.id} ${action.type}`);
    const result = await runAction(action);
    await request(master, 'POST', '/api/agent/action-result', token, {
        serverId: state.serverId,
        actionId: action.id,
        ok: result.ok,
        output: result.output
    });
}

if (require.main === module) {
    main();
} else {
    // 被测试脚本 require 时只导出内部函数，不启动主循环
    module.exports = { ACTIONS, safeUnit, safeFilePath, tailFile, run, isBinary, netAddresses, detectProfile, VERSION };
}
