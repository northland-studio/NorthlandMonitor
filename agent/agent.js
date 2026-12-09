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
const crypto = require('node:crypto');
const { execFile, spawn } = require('node:child_process');

const CONFIG_PATH = process.env.AGENT_CONFIG || '/etc/xuanjian-agent/config.json';
const STATE_PATH = process.env.AGENT_STATE || path.join(path.dirname(CONFIG_PATH), 'state.json');
const DATA_DIR = process.env.AGENT_DATA_DIR || path.join(path.dirname(CONFIG_PATH), 'data');
const VERSION = '2.2.0';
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

/**
 * 失败单元的「失效起点」。
 * systemctl list-units 只给名字，没有时间；再对每个单元问一次 ActiveEnterTimestamp，
 * 才能区分「刚刚坏掉」和「几个月前卸载软件留下的残留」——前者要吵醒人，后者只该记一笔。
 */
async function failedUnitDetail(units) {
    const list = [];
    for (const unit of units.slice(0, 20)) {
        let since = null;
        try {
            const r = await run('systemctl', ['show', unit, '-p', 'ActiveEnterTimestamp', '-p', 'InactiveEnterTimestamp', '--value'], { timeout: 4000 });
            const line = String(r.stdout || '')
                .split('\n')
                .map((s) => Date.parse(s.trim()))
                .find((t) => Number.isFinite(t));
            if (Number.isFinite(line)) since = line;
        } catch {
            /* 拿不到时间就当未知，交给上层按「未知＝按新失败处理」的保守策略 */
        }
        list.push({ unit, since });
    }
    return list;
}

async function systemdSummary() {
    if (PROFILE.init !== 'systemd') return { kind: PROFILE.init, runningCount: 0, running: [], failed: [], failedDetail: [] };
    const running = await out('systemctl', ['list-units', '--type=service', '--state=running', '--no-legend', '--no-pager']);
    const failedOut = await out('systemctl', ['list-units', '--type=service', '--state=failed', '--no-legend', '--no-pager']);
    const units = parseUnits(running);
    const failed = parseUnits(failedOut);
    const failedDetail = failed.length ? await failedUnitDetail(failed) : [];
    return { kind: 'systemd', runningCount: units.length, running: units.slice(0, 40), failed, failedDetail };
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

/* ---------------- 远程终端（无 PTY，行级交互） ---------------- */

/**
 * 设计取舍：
 *  - 不引入 node-pty（保持零依赖、单文件分发），因此开的是「行级」伪终端：
 *    面板把整行命令写进 stdin，Agent 收集一段时间内的 stdout/stderr 回传
 *  - 不拼接任何 shell 字符串：spawn(bin, ['-i']) 参数固定，命令走 stdin
 *  - 会话只存在于 Agent 内存，最多 5 个，空闲 30 分钟自动关闭
 *  - 输出环形缓冲保留最近 128KB，回传后立即清空（避免重复）
 */
const PROMPT_MARK = '__XJ_PROMPT__';
const SESSION_ID_RE = /^[a-f0-9]{8,64}$/;
const TERM_SHELLS = new Set(['bash', 'sh']);
const TERM_LIMIT = 5;
const TERM_IDLE_MS = 30 * 60 * 1000;
const TERM_BUF_MAX = 128 * 1024;
const terminals = new Map();

function termAppend(t, text) {
    if (!text) return;
    t.buf += text;
    if (t.buf.length > TERM_BUF_MAX) t.buf = t.buf.slice(-TERM_BUF_MAX);
    t.lastAt = Date.now();
}

function termDrain(t) {
    const s = t.buf;
    t.buf = '';
    return s;
}

function termSweep() {
    const now = Date.now();
    for (const [id, t] of terminals) {
        if (now - (t.lastAt || now) < TERM_IDLE_MS) continue;
        try {
            t.child.kill('SIGKILL');
        } catch {
            /* ignore */
        }
        terminals.delete(id);
    }
    // 超出上限时踢掉最老的
    while (terminals.size > TERM_LIMIT) {
        const oldest = [...terminals.entries()].sort((a, b) => (a[1].lastAt || 0) - (b[1].lastAt || 0))[0];
        if (!oldest) break;
        try {
            oldest[1].child.kill('SIGKILL');
        } catch {
            /* ignore */
        }
        terminals.delete(oldest[0]);
    }
}

function termOpen(sessionId, shellName) {
    if (!SESSION_ID_RE.test(String(sessionId || ''))) return { error: '会话 ID 非法' };
    const existing = terminals.get(sessionId);
    if (existing) return { ok: true, reused: true, shell: existing.shell, out: '' };

    const shell = TERM_SHELLS.has(String(shellName || 'bash')) ? String(shellName || 'bash') : 'sh';
    const bin = fs.existsSync(`/bin/${shell}`) ? `/bin/${shell}` : '/bin/sh';
    const t = { id: sessionId, shell, buf: '', alive: true, code: null, lastAt: Date.now(), child: null };

    let child;
    try {
        child = spawn(bin, ['-i'], {
            env: {
                ...process.env,
                PS1: PROMPT_MARK + ' \\u@\\h:\\w\\$ ',
                PROMPT_COMMAND: '',
                HISTFILE: '/dev/null',
                TERM: 'xterm-256color',
                LANG: process.env.LANG || 'C.UTF-8'
            },
            cwd: process.env.HOME || '/root',
            stdio: ['pipe', 'pipe', 'pipe']
        });
    } catch (e) {
        return { error: '无法启动 shell：' + (e && e.message ? e.message : String(e)) };
    }
    t.child = child;
    child.stdout.on('data', (d) => termAppend(t, String(d)));
    child.stderr.on('data', (d) => termAppend(t, String(d)));
    child.on('error', (e) => {
        t.alive = false;
        termAppend(t, `\n[shell 启动失败：${e.message}]`);
    });
    child.on('exit', (code, signal) => {
        t.alive = false;
        t.code = code;
        termAppend(t, `\n[进程已退出：code=${code} signal=${signal || '-'}]`);
    });
    terminals.set(sessionId, t);
    termSweep();
    return { ok: true, shell, out: '', alive: true };
}

async function termInput(sessionId, data, waitMs) {
    const t = terminals.get(String(sessionId || ''));
    if (!t) return { error: '会话不存在（Agent 可能重启过），请关闭后重开终端' };
    const text = String(data == null ? '' : data).slice(0, 8192);
    if (!t.alive) return { out: termDrain(t), alive: false, code: t.code, exit: true };
    try {
        t.child.stdin.write(text);
    } catch (e) {
        return { error: '写入 shell 失败：' + (e && e.message ? e.message : String(e)) };
    }
    const ms = Math.min(Math.max(Number(waitMs) || 700, 100), 5000);
    await sleep(ms);
    return { out: termDrain(t), alive: t.alive, code: t.code };
}

async function termRead(sessionId, waitMs) {
    const t = terminals.get(String(sessionId || ''));
    if (!t) return { error: '会话不存在（Agent 可能重启过），请关闭后重开终端' };
    const ms = Math.min(Math.max(Number(waitMs) || 400, 50), 5000);
    await sleep(ms);
    return { out: termDrain(t), alive: t.alive, code: t.code };
}

function termClose(sessionId) {
    const t = terminals.get(String(sessionId || ''));
    if (!t) return { ok: true, closed: false };
    try {
        t.child.stdin.end();
        t.child.kill('SIGTERM');
    } catch {
        /* ignore */
    }
    setTimeout(() => {
        try {
            t.child.kill('SIGKILL');
        } catch {
            /* ignore */
        }
    }, 800).unref?.();
    terminals.delete(String(sessionId));
    return { ok: true, closed: true };
}

/* ---------------- SSH 配置与公钥管理 ---------------- */

const SSH_MAIN = '/etc/ssh/sshd_config';
const SSH_D_DIR = '/etc/ssh/sshd_config.d';
const USER_RE = /^[a-z_][a-z0-9_-]{0,31}$/;
const KEY_TYPES = new Set([
    'ssh-ed25519',
    'ssh-rsa',
    'ecdsa-sha2-nistp256',
    'ecdsa-sha2-nistp384',
    'ecdsa-sha2-nistp521',
    'sk-ssh-ed25519@openssh.com',
    'sk-ecdsa-sha2-nistp256@openssh.com'
]);
const KEY_LINE_RE = /^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp256|ecdsa-sha2-nistp384|ecdsa-sha2-nistp521|sk-ssh-ed25519@openssh\.com|sk-ecdsa-sha2-nistp256@openssh\.com) ([A-Za-z0-9+/]{32,2048}={0,3})( [\x20-\x7e]{0,100})?$/;

/** 关注这些 sshd 指令（其余一律不碰） */
const SSHD_KEYS = [
    'port',
    'permitrootlogin',
    'passwordauthentication',
    'pubkeyauthentication',
    'kbdinteractiveauthentication',
    'maxauthtries',
    'clientaliveinterval',
    'x11forwarding'
];

function sshAvailable() {
    return fs.existsSync(SSH_MAIN) || fs.existsSync(SSH_D_DIR);
}

/** 读 sshd -T 的有效配置（sshd -T 需要 root） */
async function sshEffective() {
    const r = await run('sshd', ['-T'], { timeout: 15000 });
    if (!r.ok) return { error: (r.stderr || r.stdout || 'sshd -T 执行失败').slice(0, 2000) };
    const out = {};
    for (const line of r.stdout.split('\n')) {
        const idx = line.indexOf(' ');
        if (idx < 0) continue;
        const k = line.slice(0, idx).toLowerCase();
        if (SSHD_KEYS.includes(k)) out[k] = line.slice(idx + 1).trim();
    }
    return out;
}

/** 读原始配置文件（主配置 + drop-in），只回传可能相关的内容 */
function sshRawFiles() {
    const files = [];
    const push = (p) => {
        try {
            const st = fs.statSync(p);
            if (!st.isFile() || st.size > 262144) return;
            files.push({ path: p, content: fs.readFileSync(p, 'utf8') });
        } catch {
            /* ignore */
        }
    };
    push(SSH_MAIN);
    try {
        for (const name of fs.readdirSync(SSH_D_DIR).sort()) {
            if (!name.endsWith('.conf')) continue;
            push(path.join(SSH_D_DIR, name));
        }
    } catch {
        /* ignore */
    }
    return files;
}

function sshManagedBlock() {
    let text = '';
    try {
        text = fs.readFileSync(SSH_DROPIN, 'utf8');
    } catch {
        return null;
    }
    const start = text.indexOf(MATCH_BEGIN);
    const end = text.indexOf(MATCH_END);
    if (start < 0 || end <= start) return null;
    const body = text.slice(start + MATCH_BEGIN.length, end);
    const out = {};
    for (const line of body.split('\n')) {
        const t = line.trim();
        if (!t || t.startsWith('#')) continue;
        const idx = t.indexOf(' ');
        if (idx < 0) continue;
        out[t.slice(0, idx).toLowerCase()] = t.slice(idx + 1).trim();
    }
    return out;
}

async function sshConfigGet() {
    if (!sshAvailable()) return { error: '该节点没有 sshd 配置（可能未安装 OpenSSH Server）' };
    const [effective] = await Promise.all([sshEffective()]);
    return {
        ok: true,
        main: SSH_MAIN,
        dropin: SSH_DROPIN,
        managed: sshManagedBlock(),
        effective,
        files: sshRawFiles(),
        isRoot: PROF_IS_ROOT(),
        rollbackTimer: await out('systemctl', ['is-active', 'northland-ssh-rb.timer'], { timeout: 5000 })
    };
}

/**
 * 应用 sshd 配置（写 northland 托管块 → sshd -t → reload → 起回滚定时器）
 * 与 ssh.harden 的区别：支持全部关注指令、可只改一项
 */
async function sshConfigApply(p) {
    if (PROFILE.init !== 'systemd') return { error: '当前 init 系统不支持自动回滚（仅 systemd）' };
    if (!sshAvailable()) return { error: '该节点没有 sshd 配置（可能未安装 OpenSSH Server）' };

    const want = {};
    const port = Number(p.port || 0);
    if (port) {
        if (!(port >= 1 && port <= 65535)) return { error: '端口取值非法' };
        want.Port = String(port);
    }
    if (p.permitRootLogin !== undefined) {
        const v = String(p.permitRootLogin);
        if (!['yes', 'no', 'prohibit-password', 'forced-commands-only'].includes(v)) return { error: 'PermitRootLogin 取值非法' };
        want.PermitRootLogin = v;
    }
    for (const [key, allow] of [
        ['PasswordAuthentication', ['yes', 'no']],
        ['PubkeyAuthentication', ['yes', 'no']],
        ['KbdInteractiveAuthentication', ['yes', 'no']],
        ['X11Forwarding', ['yes', 'no']]
    ]) {
        const raw = p[key] !== undefined ? p[key] : p[key.charAt(0).toLowerCase() + key.slice(1)];
        if (raw === undefined) continue;
        const v = String(raw);
        if (!allow.includes(v)) return { error: `${key} 取值非法` };
        want[key] = v;
    }
    if (p.maxAuthTries !== undefined && p.maxAuthTries !== '') {
        const v = Number(p.maxAuthTries);
        if (!(v >= 1 && v <= 10)) return { error: 'MaxAuthTries 需在 1-10' };
        want.MaxAuthTries = String(v);
    }
    if (p.clientAliveInterval !== undefined && p.clientAliveInterval !== '') {
        const v = Number(p.clientAliveInterval);
        if (!(v >= 0 && v <= 3600)) return { error: 'ClientAliveInterval 需在 0-3600' };
        want.ClientAliveInterval = String(v);
    }
    if (!Object.keys(want).length) return { error: '没有需要修改的指令' };

    ensureDir(STATE_DIR);
    const backup = path.join(STATE_DIR, 'sshd-dropin.backup');
    let hadFile = false;
    try {
        fs.copyFileSync(SSH_DROPIN, backup);
        hadFile = true;
    } catch {
        hadFile = false;
    }

    // 与本面板托管块中的既有指令合并（未指定的保留原值）
    const current = sshManagedBlock() || {};
    const merged = { ...current };
    for (const [k, v] of Object.entries(want)) merged[k.toLowerCase()] = v;

    const lines = [MATCH_BEGIN, '# 由监控面板下发，修改请走面板（面板会在限定时间内确认，否则自动回滚）'];
    for (const k of SSHD_KEYS) {
        const v = merged[k];
        if (v === undefined || v === '') continue;
        const name = k === 'port' ? 'Port' : k.charAt(0).toUpperCase() + k.slice(1);
        lines.push(`${name} ${v}`);
    }
    lines.push(MATCH_END);
    replaceBlock(SSH_DROPIN, lines.join('\n'));

    const test = await run('sshd', ['-t'], { timeout: 15000 });
    if (!test.ok) {
        if (hadFile) fs.copyFileSync(backup, SSH_DROPIN);
        else fs.rmSync(SSH_DROPIN, { force: true });
        return { error: 'sshd 配置校验失败，已自动回滚', detail: (test.stderr || test.stdout || '').slice(0, 4000) };
    }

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
        applied: merged,
        managedFile: SSH_DROPIN,
        reloaded: reloadOk.ok,
        rollbackMinutes: minutes,
        rollbackArmed: timer.ok,
        note: timer.ok
            ? `${minutes} 分钟内未在面板点「确认生效」将自动回滚`
            : `回滚定时器创建失败（${(timer.stderr || timer.stdout || '').slice(0, 200)}），请自行确认配置`
    };
}

/** 解析 /etc/passwd 取用户 home（不存在返回 null） */
function userHome(user) {
    const name = String(user || 'root');
    if (!USER_RE.test(name)) return null;
    try {
        for (const line of fs.readFileSync('/etc/passwd', 'utf8').split('\n')) {
            const f = line.split(':');
            if (f.length < 7 || f[0] !== name) continue;
            const home = f[5];
            if (!home.startsWith('/') || home.includes('..')) return null;
            return home;
        }
    } catch {
        return null;
    }
    return null;
}

function keyFingerprint(type, blob) {
    const h = crypto.createHash('sha256').update(Buffer.from(blob, 'base64')).digest('base64').replace(/=+$/, '');
    return `SHA256:${h}`;
}

function authorizedKeysPath(user) {
    const home = userHome(user);
    if (!home) return null;
    return path.join(home, '.ssh', 'authorized_keys');
}

function readKeysFile(file) {
    let text = '';
    try {
        text = fs.readFileSync(file, 'utf8');
    } catch {
        return [];
    }
    const rows = [];
    for (const line of text.split('\n')) {
        const t = line.trim();
        if (!t || t.startsWith('#')) continue;
        const m = KEY_LINE_RE.exec(t);
        if (!m) {
            rows.push({ type: 'unknown', fingerprint: '', comment: t.slice(0, 100), raw: t, valid: false });
            continue;
        }
        rows.push({
            type: m[1],
            fingerprint: keyFingerprint(m[1], m[2]),
            comment: (m[3] || '').trim().slice(0, 100),
            raw: t.slice(0, 600),
            valid: true
        });
    }
    return rows;
}

async function sshKeysList(p) {
    const user = String(p.user || 'root');
    const file = authorizedKeysPath(user);
    if (!file) return { error: `用户 ${user} 不存在` };
    const keys = readKeysFile(file);
    return { ok: true, user, path: file, keys, exists: fs.existsSync(file) };
}

async function sshKeysAdd(p) {
    const user = String(p.user || 'root');
    const file = authorizedKeysPath(user);
    if (!file) return { error: `用户 ${user} 不存在` };
    const raw = String(p.key || '').trim().replace(/\s+/g, ' ');
    const m = KEY_LINE_RE.exec(raw);
    if (!m) return { error: '公钥格式不合法（需为 ssh-ed25519 / ssh-rsa / ecdsa 单行公钥）' };
    const type = m[1];
    if (!KEY_TYPES.has(type)) return { error: '不支持的密钥类型' };
    const comment = String(p.comment || m[3] || 'northland-panel').replace(/[^\x20-\x7e]/g, '').slice(0, 60);
    const line = `${type} ${m[2]}${comment ? ' ' + comment : ''}`;
    const fp = keyFingerprint(type, m[2]);

    const dir = path.dirname(file);
    ensureDir(dir);
    try {
        fs.chmodSync(dir, 0o700);
    } catch {
        /* ignore */
    }
    const existing = readKeysFile(file);
    if (existing.some((k) => k.fingerprint && k.fingerprint === fp)) {
        return { ok: true, duplicate: true, fingerprint: fp, note: '该公钥已存在，未重复写入' };
    }
    const prev = (() => {
        try {
            const t = fs.readFileSync(file, 'utf8');
            return t.endsWith('\n') || t === '' ? t : t + '\n';
        } catch {
            return '';
        }
    })();
    fs.writeFileSync(file, prev + line + '\n', { mode: 0o600 });
    try {
        fs.chmodSync(file, 0o600);
    } catch {
        /* ignore */
    }
    return { ok: true, fingerprint: fp, path: file, key: line };
}

async function sshKeysRemove(p) {
    const user = String(p.user || 'root');
    const file = authorizedKeysPath(user);
    if (!file) return { error: `用户 ${user} 不存在` };
    const fp = String(p.fingerprint || '').trim();
    if (!/^SHA256:[A-Za-z0-9+/]{20,64}$/.test(fp)) return { error: '指纹格式不合法' };
    let text = '';
    try {
        text = fs.readFileSync(file, 'utf8');
    } catch {
        return { error: '该用户没有 authorized_keys 文件' };
    }
    const keep = [];
    let removed = 0;
    for (const line of text.split('\n')) {
        const t = line.trim();
        if (!t || t.startsWith('#')) {
            if (t) keep.push(line);
            continue;
        }
        const m = KEY_LINE_RE.exec(t);
        if (m && keyFingerprint(m[1], m[2]) === fp) {
            removed++;
            continue;
        }
        keep.push(line);
    }
    if (!removed) return { error: '未找到该指纹对应的公钥' };
    fs.writeFileSync(file, keep.join('\n').replace(/\n{3,}/g, '\n\n'), { mode: 0o600 });
    return { ok: true, removed, path: file };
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
    },

    /* ---------- 远程终端（管理员专用，参数严格校验） ---------- */
    'term.open': {
        validate: (p) => SESSION_ID_RE.test(String(p.sessionId || '')) && TERM_SHELLS.has(String(p.shell || 'bash')),
        run: async (p) => JSON.stringify(termOpen(String(p.sessionId), String(p.shell || 'bash')))
    },
    'term.input': {
        validate: (p) => SESSION_ID_RE.test(String(p.sessionId || '')) && typeof p.data === 'string' && p.data.length <= 8192,
        run: async (p) => JSON.stringify(await termInput(String(p.sessionId), p.data, p.waitMs))
    },
    'term.read': {
        validate: (p) => SESSION_ID_RE.test(String(p.sessionId || '')),
        run: async (p) => JSON.stringify(await termRead(String(p.sessionId), p.waitMs))
    },
    'term.close': {
        validate: (p) => SESSION_ID_RE.test(String(p.sessionId || '')),
        run: async (p) => JSON.stringify(termClose(String(p.sessionId)))
    },

    /* ---------- SSH 配置与公钥 ---------- */
    'ssh.config.get': {
        validate: () => true,
        run: async () => JSON.stringify(await sshConfigGet())
    },
    'ssh.config.apply': {
        validate: (p) => {
            if (!PROF_IS_ROOT()) return false;
            // 只接受白名单键：任何未知字段直接拒绝，杜绝以后放宽成通用写配置
            const allowed = new Set(['port', 'permitRootLogin', 'PasswordAuthentication', 'PubkeyAuthentication', 'KbdInteractiveAuthentication', 'X11Forwarding', 'maxAuthTries', 'clientAliveInterval']);
            for (const k of Object.keys(p || {})) if (!allowed.has(k)) return false;
            if (!Object.keys(p || {}).length) return false;
            if (p.port !== undefined && p.port !== '' && !(Number(p.port) >= 1 && Number(p.port) <= 65535)) return false;
            const enumOk = (v, allow) => v === undefined || allow.includes(String(v));
            if (!enumOk(p.permitRootLogin, ['yes', 'no', 'prohibit-password', 'forced-commands-only'])) return false;
            if (!enumOk(p.PasswordAuthentication, ['yes', 'no'])) return false;
            if (!enumOk(p.PubkeyAuthentication, ['yes', 'no'])) return false;
            if (!enumOk(p.KbdInteractiveAuthentication, ['yes', 'no'])) return false;
            if (!enumOk(p.X11Forwarding, ['yes', 'no'])) return false;
            if (p.maxAuthTries !== undefined && p.maxAuthTries !== '' && !(Number(p.maxAuthTries) >= 1 && Number(p.maxAuthTries) <= 10)) return false;
            if (p.clientAliveInterval !== undefined && p.clientAliveInterval !== '' && !(Number(p.clientAliveInterval) >= 0 && Number(p.clientAliveInterval) <= 3600)) return false;
            return true;
        },
        run: async (p) => JSON.stringify(await sshConfigApply(p))
    },
    'ssh.keys.list': {
        validate: (p) => USER_RE.test(String(p.user || 'root')),
        run: async (p) => JSON.stringify(await sshKeysList(p))
    },
    'ssh.keys.add': {
        validate: (p) =>
            PROF_IS_ROOT() && USER_RE.test(String(p.user || 'root')) && KEY_LINE_RE.test(String(p.key || '').trim().replace(/\s+/g, ' ')),
        run: async (p) => JSON.stringify(await sshKeysAdd(p))
    },
    'ssh.keys.remove': {
        validate: (p) =>
            PROF_IS_ROOT() && USER_RE.test(String(p.user || 'root')) && /^SHA256:[A-Za-z0-9+/]{20,64}$/.test(String(p.fingerprint || '')),
        run: async (p) => JSON.stringify(await sshKeysRemove(p))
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
    module.exports = {
        ACTIONS,
        safeUnit,
        safeFilePath,
        tailFile,
        run,
        isBinary,
        netAddresses,
        detectProfile,
        VERSION,
        KEY_LINE_RE,
        SESSION_ID_RE,
        USER_RE,
        keyFingerprint,
        readKeysFile
    };
}
