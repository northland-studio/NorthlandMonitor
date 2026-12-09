/**
 * 极简内存限流器：按 key 做滑动窗口计数
 *
 * 场景：登录验证码发送（防刷短信/邮件）、登录失败、公开接口。
 * 单进程足够；多实例部署时应换成 Redis（本项目规模不需要）。
 */
'use strict';

const buckets = new Map();

/**
 * @param {string} key   维度键，如 `code:${email}` 或 `code:ip:1.2.3.4`
 * @param {number} limit 窗口内允许次数
 * @param {number} windowMs 窗口长度
 * @returns {{ok: boolean, remaining: number, retryAfterSec: number}}
 */
function hit(key, limit, windowMs) {
    const now = Date.now();
    const arr = (buckets.get(key) || []).filter((t) => now - t < windowMs);
    if (arr.length >= limit) {
        const retryAfterSec = Math.max(1, Math.ceil((windowMs - (now - arr[0])) / 1000));
        buckets.set(key, arr);
        return { ok: false, remaining: 0, retryAfterSec };
    }
    arr.push(now);
    buckets.set(key, arr);
    return { ok: true, remaining: limit - arr.length, retryAfterSec: 0 };
}

/** 只查询不计数 */
function peek(key, limit, windowMs) {
    const now = Date.now();
    const arr = (buckets.get(key) || []).filter((t) => now - t < windowMs);
    return arr.length < limit;
}

function reset(key) {
    buckets.delete(key);
}

/** 定期清理，避免长期运行后 Map 膨胀 */
function sweep() {
    const now = Date.now();
    for (const [k, arr] of buckets) {
        const kept = arr.filter((t) => now - t < 3600000);
        if (kept.length) buckets.set(k, kept);
        else buckets.delete(k);
    }
}

function middleware({ limit = 60, windowMs = 60000, keyFn, message = '请求过于频繁，请稍后再试' } = {}) {
    return (req, res, next) => {
        const key = keyFn ? keyFn(req) : `${req.baseUrl || ''}${req.path}|${req.ip}`;
        const r = hit(key, limit, windowMs);
        if (!r.ok) {
            res.setHeader('Retry-After', String(r.retryAfterSec));
            return res.status(429).json({ ok: false, error: message, retryAfterSec: r.retryAfterSec });
        }
        next();
    };
}

setInterval(sweep, 10 * 60000).unref();

/**
 * 预置限流中间件：同一 IP 既可刷「发验证码」也可刷「猜验证码」，两个维度都限
 *  - sendCode：同一 IP 10 分钟 5 次；同一邮箱 10 分钟 3 次
 *  - login：同一 IP 10 分钟 20 次
 *  - publicApi：公开接口 1 分钟 120 次
 */
const limiters = {
    sendCode: (req, res, next) => {
        const email = String((req.body && req.body.email) || '')
            .trim()
            .toLowerCase();
        const ip = req.ip || '';
        const byIp = hit(`code:ip:${ip}`, 5, 10 * 60000);
        if (!byIp.ok) {
            res.setHeader('Retry-After', String(byIp.retryAfterSec));
            return res.status(429).json({ ok: false, error: `验证码发送过于频繁，请 ${byIp.retryAfterSec} 秒后再试`, retryAfterSec: byIp.retryAfterSec });
        }
        if (email) {
            const byMail = hit(`code:mail:${email}`, 3, 10 * 60000);
            if (!byMail.ok) {
                res.setHeader('Retry-After', String(byMail.retryAfterSec));
                return res.status(429).json({ ok: false, error: `该邮箱验证码请求过于频繁，请 ${byMail.retryAfterSec} 秒后再试`, retryAfterSec: byMail.retryAfterSec });
            }
        }
        next();
    },
    login: middleware({ limit: 20, windowMs: 10 * 60000, keyFn: (req) => `login:ip:${req.ip || ''}`, message: '登录尝试过于频繁，请稍后再试' }),
    publicApi: middleware({ limit: 120, windowMs: 60000, message: '请求过于频繁' })
};

module.exports = { hit, peek, reset, sweep, middleware, limiters };
