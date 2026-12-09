/**
 * 北域监控面板 · 主控服务
 *
 * 职责：托管 Web 面板 + Agent 接入 API + 定时任务（离线检测 / 数据清理 / 动作超时回收）
 *
 * v2.1 加固：
 *  - 启动时对配置做强校验（端口、HOST、密钥），有致命错误直接退出并给出明确原因
 *  - trust proxy 只信任本机反代（127.0.0.1 / ::1），不再信任任意 X-Forwarded-For
 *  - 安全响应头 + 健康检查不再泄露数据库路径
 *  - 定时任务增加「动作超时回收」「软删除节点物理清理」
 */
'use strict';

// 最先加载 .env（PORT / DB_FILE / SMTP 等配置）
// 测试场景用 MONITOR_SKIP_DOTENV=1 跳过，避免线上 .env 里的 SMTP / 运维名单污染断言
if (process.env.MONITOR_SKIP_DOTENV !== '1') {
    require('dotenv').config({
        path: process.env.MONITOR_ENV_FILE || require('node:path').join(__dirname, '..', '.env'),
    });
}

const path = require('node:path');
const fs = require('node:fs');
const http = require('node:http');
const express = require('express');

/* ---------------- 配置校验（先做完再加载应用） ---------------- */

const problems = [];
const warnings = [];

const PORT = Number(process.env.PORT || 3004);
if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) problems.push(`PORT 取值非法：${process.env.PORT}`);

const HOST = String(process.env.HOST || '127.0.0.1').trim();
if (!HOST) problems.push('HOST 不能为空');

if (process.env.COOKIE_SECURE === '0' && HOST !== '127.0.0.1' && HOST !== 'localhost') {
    warnings.push('COOKIE_SECURE=0 且对外监听：会话 Cookie 将以明文传输，仅建议在 HTTPS 反代后关闭');
}

const { db, DB_FILE, getSetting, schemaVersion, LATEST_VERSION } = require('./db');
const agentRoutes = require('./routes/agent');
const apiRoutes = require('./routes/api');
const { cleanupSessions } = require('./auth');
const alerter = require('./services/alerter');
const reporter = require('./services/reporter');
const mailer = require('./services/mailer');
const qiniu = require('./services/qiniu');

if (schemaVersion() !== LATEST_VERSION) {
    problems.push(`数据库结构版本 ${schemaVersion()} 与代码期望 ${LATEST_VERSION} 不一致，迁移可能未完成`);
}
if (!mailer.smtpConfig().ready) {
    warnings.push(`邮件未配置完整（缺 ${mailer.smtpConfig().missing.join('、')}）：告警/日报将无法发送`);
}

for (const w of warnings) console.warn('[config] 警告：' + w);
if (problems.length) {
    for (const p of problems) console.error('[config] 错误：' + p);
    process.exit(1);
}

const WEB_DIR = process.env.WEB_DIR || path.join(__dirname, '..', '..', 'web', 'dist');
const INSTALL_DIR = path.join(__dirname, '..', 'install');

const app = express();
app.disable('x-powered-by');

// 只信任本机反代（nginx / caddy 与面板同机时），避免伪造 X-Forwarded-For 绕过限流
app.set('trust proxy', (ip) => ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1');

app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    if (req.path.startsWith('/api/')) res.setHeader('Cache-Control', 'no-store');
    next();
});

app.use(express.json({ limit: '4mb' }));
app.use(express.urlencoded({ extended: false, limit: '1mb' }));

/* ---------------- 健康检查（不泄露内部路径） ---------------- */

app.get('/api/health', (req, res) => {
    let dbOk = true;
    try {
        db.prepare('SELECT 1').get();
    } catch {
        dbOk = false;
    }
    res.status(dbOk ? 200 : 503).json({
        ok: dbOk,
        service: 'northland-monitor',
        version: require('../package.json').version,
        uptimeSec: Math.round(process.uptime()),
        now: Date.now()
    });
});

/* ---------------- 静态资源 ---------------- */

app.use('/install', express.static(INSTALL_DIR, { fallthrough: true, maxAge: '5m' }));

if (fs.existsSync(WEB_DIR)) {
    // 缓存策略：
    //  - 带 hash 的 /assets/*  → 长期强缓存
    //  - index.html / sw.js / manifest → 不缓存，保证发版立即生效
    //  - 其他静态文件（logo、背景图）→ 1 小时
    app.use(
        express.static(WEB_DIR, {
            index: false,
            etag: true,
            setHeaders(res, filePath) {
                const rel = path.relative(WEB_DIR, filePath).split(path.sep).join('/');
                if (rel === 'sw.js' || rel === 'manifest.webmanifest' || rel.endsWith('.html')) {
                    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
                    return;
                }
                if (rel.startsWith('assets/')) {
                    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
                    return;
                }
                res.setHeader('Cache-Control', 'public, max-age=3600');
            }
        })
    );
}

/* ---------------- API ---------------- */

app.use('/api/agent', agentRoutes);
app.use('/api', require('./routes/terminal'));
app.use('/api', require('./routes/sshmanage'));
app.use('/api', apiRoutes);

/* ---------------- SPA 兜底 ---------------- */

app.get('*', (req, res, next) => {
    if (req.path.startsWith('/api/') || req.path.startsWith('/install/')) return next();
    const indexFile = path.join(WEB_DIR, 'index.html');
    if (fs.existsSync(indexFile)) {
        res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
        return res.sendFile(indexFile);
    }
    res.status(503).type('text/plain').send('Web 前端未构建：请先在 web 目录执行 npm run build');
});

/* ---------------- 错误兜底（不把堆栈抛给前端） ---------------- */

app.use((err, req, res, next) => {
    console.error('[http] 未处理错误：', err && err.stack ? err.stack : err);
    if (res.headersSent) return next(err);
    if (err && err.type === 'entity.too.large') return res.status(413).json({ ok: false, error: '请求体过大' });
    if (err instanceof SyntaxError) return res.status(400).json({ ok: false, error: '请求 JSON 格式错误' });
    res.status(500).json({ ok: false, error: '服务器内部错误' });
});

/* ---------------- 定时任务 ---------------- */

function startJobs() {
    // 离线检测：每 30 秒
    setInterval(() => {
        alerter.checkOffline().catch((e) => console.error('[job] 离线检测失败：', e.message));
    }, 30000).unref();

    // 动作超时回收：每分钟（Agent 断线时不让动作永久卡在 running）
    setInterval(() => {
        try {
            agentRoutes.reapStale();
        } catch (e) {
            console.error('[job] 动作回收失败：', e.message);
        }
    }, 60000).unref();

    // 会话与验证码清理 + 指标/告警/审计保留 + 软删除节点清理：每 10 分钟
    setInterval(() => {
        try {
            cleanupSessions();
            try {
                const t = require('./routes/terminal').cleanupTerminals();
                if (t.closed || t.purged) console.log(`[job] 终端回收：关闭 ${t.closed} 个空闲会话，清理输出 ${t.purged} 条`);
            } catch (e) {
                console.error('[job] 终端回收失败：', e.message);
            }

            const retentionDays = Math.max(Number(getSetting('metric.retentionDays') || 30), 1);
            const cutoff = Date.now() - retentionDays * 86400000;
            const deleted = db.prepare('DELETE FROM metrics WHERE ts < ?').run(cutoff).changes;
            if (deleted) console.log(`[job] 清理过期指标 ${deleted} 条（保留 ${retentionDays} 天）`);

            db.prepare("DELETE FROM alerts WHERE status = 'resolved' AND resolved_at < ?").run(Date.now() - 30 * 86400000);
            db.prepare('DELETE FROM audit WHERE created_at < ?').run(Date.now() - 90 * 86400000);
            db.prepare('DELETE FROM install_tokens WHERE expires_at < ? AND used_at IS NULL').run(Date.now() - 86400000);
            db.prepare('DELETE FROM mail_log WHERE created_at < ?').run(Date.now() - 60 * 86400000);
            db.prepare('DELETE FROM storage_ops WHERE created_at < ?').run(Date.now() - 60 * 86400000);
            db.prepare('DELETE FROM actions WHERE status IN (?, ?, ?) AND COALESCE(finished_at, created_at) < ?').run(
                'done',
                'failed',
                'rejected',
                Date.now() - 60 * 86400000
            );

            // 大批量 DELETE 之后回收页与更新统计信息，避免数据库文件只涨不缩、查询计划退化
            if (deleted) {
                db.pragma('incremental_vacuum');
                db.pragma('optimize');
            }

            // 软删除超过 30 天的节点：物理清理指标/告警/动作/令牌
            const goneCutoff = Date.now() - 30 * 86400000;
            const gone = db.prepare('SELECT id FROM servers WHERE deleted_at IS NOT NULL AND deleted_at < ?').all(goneCutoff);
            if (gone.length) {
                const delMetrics = db.prepare('DELETE FROM metrics WHERE server_id = ?');
                const delAlerts = db.prepare('DELETE FROM alerts WHERE server_id = ?');
                const delActions = db.prepare('DELETE FROM actions WHERE server_id = ?');
                const delServer = db.prepare('DELETE FROM servers WHERE id = ?');
                for (const g of gone) {
                    delMetrics.run(g.id);
                    delAlerts.run(g.id);
                    delActions.run(g.id);
                    delServer.run(g.id);
                }
                console.log(`[job] 物理清理已删除节点 ${gone.length} 个`);
            }
        } catch (e) {
            console.error('[job] 清理失败：', e.message);
        }
    }, 10 * 60000).unref();

    // 定时日报：每分钟检查一次是否到点
    setInterval(() => {
        reporter.tick().catch((e) => console.error('[job] 日报检查失败：', e.message));
    }, 60000).unref();
}

/* ---------------- 启动 ---------------- */

const server = http.createServer(app);
// Node 默认 5s 太短，长轮询命令通道需要 30s+
server.headersTimeout = 40000;
server.requestTimeout = 45000;
server.keepAliveTimeout = 65000;

server.listen(PORT, HOST, () => {
    console.log(`[northland-monitor] 主控已启动：http://${HOST}:${PORT}`);
    console.log(`[northland-monitor] 数据库：${DB_FILE}（schema v${schemaVersion()}）`);
    console.log(`[northland-monitor] Web 目录：${WEB_DIR}${fs.existsSync(WEB_DIR) ? '' : '（不存在，需构建）'}`);

    const ms = mailer.status();
    console.log(`[northland-monitor] 邮件：${ms.ready ? `已就绪 ${ms.user} via ${ms.host}` : '未配置完整（缺 ' + ms.missing.join('、') + '）'}`);
    const qs = qiniu.status();
    console.log(`[northland-monitor] 对象存储：${qs.ready ? `已就绪 ${qs.domain}` : '未配置完整（缺 ' + qs.missing.join('、') + '）'}`);

    // 首次启动若没有任何运维账号，从环境变量初始化
    const count = db.prepare('SELECT COUNT(*) c FROM operators').get().c;
    if (count === 0) {
        const seed = (process.env.SEED_OPERATORS || '')
            .split(/[,\s]+/)
            .map((s) => s.trim().toLowerCase())
            .filter(Boolean);
        for (const email of seed) {
            const level = process.env.SEED_ADMIN_EMAIL && process.env.SEED_ADMIN_EMAIL.trim().toLowerCase() === email ? 2 : 1;
            db.prepare('INSERT OR IGNORE INTO operators (email, name, level, active, created_at) VALUES (?, ?, ?, 1, ?)').run(email, email, level, Date.now());
            console.log(`[northland-monitor] 初始化运维账号：${email}（level=${level}）`);
        }
        if (!seed.length) {
            console.log('[northland-monitor] 未配置 SEED_OPERATORS，面板暂时无法登录；可通过环境变量补充运维邮箱');
        }
        if (seed.length && !db.prepare('SELECT COUNT(*) c FROM operators WHERE level >= 2 AND active = 1').get().c) {
            db.prepare('UPDATE operators SET level = 2 WHERE email = ?').run(seed[0]);
            console.log(`[northland-monitor] 未指定 SEED_ADMIN_EMAIL，已将 ${seed[0]} 提升为管理员`);
        }
    }

    startJobs();
});

function shutdown(sig) {
    console.log(`[northland-monitor] 收到 ${sig}，正在关闭…`);
    server.close(() => {
        try {
            db.close();
        } catch {
            /* ignore */
        }
        process.exit(0);
    });
    setTimeout(() => process.exit(0), 3000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('uncaughtException', (e) => console.error('[northland-monitor] 未捕获异常：', e));
process.on('unhandledRejection', (e) => console.error('[northland-monitor] 未处理 Promise：', e));

module.exports = app;
