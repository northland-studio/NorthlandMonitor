/**
 * 七牛云对象存储服务（零依赖，只用 Node 内置 fetch + crypto）
 *
 * 设计取舍：
 *  - 只用**子账号** AK/SK（最小权限，可随时吊销），不把主账号密钥放面板
 *  - 桶列表实时向七牛查询（rs.qbox.me/v6? buckets），不落库硬编码；
 *    因此「新建桶」后刷新页面即可见，无需改配置
 *  - 下载链接一律走临时签名（私有桶可用，公有桶也无害）
 *  - 删除默认「软删除」：move 到 <前缀>_trash/YYYY-MM-DD/<key>，误删可恢复
 *  - 无 fetch 的环境（Node < 18）会明确报错
 */
'use strict';

const crypto = require('node:crypto');
const { getSetting, db } = require('../db');

const RS_HOST = 'https://rs.qbox.me';
const RSF_HOST = 'https://rsf.qbox.me';
const API_HOST = 'https://api.qiniu.com';
const FUSION_HOST = 'https://fusion.qiniu.com';

function urlsafeBase64(buf) {
    return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_');
}

function credentials() {
    const ak = String(getSetting('qiniu.ak') || '').trim();
    const sk = String(getSetting('qiniu.sk') || '').trim();
    return { ak, sk };
}

function status() {
    const { ak, sk } = credentials();
    const domain = String(getSetting('qiniu.domain') || '').trim().replace(/^https?:\/\//, '').replace(/\/+$/, '');
    const prefix = String(getSetting('qiniu.bucketPrefix') || '').trim();
    const missing = [];
    if (!ak) missing.push('AccessKey');
    if (!sk) missing.push('SecretKey');
    if (!domain) missing.push('加速域名');
    return {
        configured: missing.length === 0,
        ready: missing.length === 0,
        missing,
        domain,
        bucketPrefix: prefix,
        private: String(getSetting('qiniu.private') || '0') === '1'
    };
}

/** 七牛管理凭证：QBox <ak>:<sign> */
function managementToken({ method = 'GET', path, query = '', body = '', contentType = '' } = {}) {
    const { ak, sk } = credentials();
    if (!ak || !sk) throw new Error('七牛 AK/SK 未配置');
    const signingStr = `${method} ${path}${query ? '?' + query : ''}\n${body ? contentType : ''}\n${body}`;
    const sign = crypto.createHmac('sha1', sk).update(signingStr).digest('base64').replace(/\+/g, '-').replace(/\//g, '_');
    return `QBox ${ak}:${sign}`;
}

function entryUri(bucket, key) {
    return urlsafeBase64(`${bucket}:${key}`);
}

async function call(url, { method = 'GET', body = null, contentType = 'application/x-www-form-urlencoded', token } = {}) {
    if (typeof fetch !== 'function') return { ok: false, error: '当前 Node 版本不支持 fetch（需要 Node 18+）' };
    const u = new URL(url);
    const auth = token || managementToken({ method, path: u.pathname, query: u.search.replace(/^\?/, ''), body: typeof body === 'string' ? body : '', contentType });
    try {
        const res = await fetch(u, {
            method,
            headers: {
                Authorization: auth,
                ...(body ? { 'Content-Type': contentType } : {})
            },
            body: body || undefined,
            signal: AbortSignal.timeout(20000)
        });
        const text = await res.text();
        let json = null;
        try {
            json = JSON.parse(text);
        } catch {
            json = null;
        }
        if (!res.ok) {
            return { ok: false, status: res.status, error: (json && (json.error || json.message)) || text.slice(0, 300) };
        }
        return { ok: true, status: res.status, data: json, text };
    } catch (e) {
        return { ok: false, error: e.name === 'TimeoutError' ? '请求七牛超时' : e.message };
    }
}

/** 桶列表（实时，不落库） */
async function listBuckets() {
    const st = status();
    if (!st.configured) return { ok: false, error: '七牛未配置完整：' + st.missing.join('、'), buckets: [] };
    const r = await call(`${RS_HOST}/buckets`);
    if (!r.ok) return { ok: false, error: r.error || '查询桶列表失败', buckets: [] };
    const names = Array.isArray(r.data) ? r.data.slice() : [];
    const prefix = st.bucketPrefix;
    const filtered = prefix ? names.filter((n) => n.startsWith(prefix)) : names;

    // 本地备注表（可隐藏、备注、标记私有）
    const meta = db.prepare('SELECT * FROM storage_buckets').all();
    const metaMap = Object.fromEntries(meta.map((m) => [m.name, m]));

    const buckets = filtered
        .map((name) => {
            const m = metaMap[name] || {};
            return {
                name,
                hidden: !!m.hidden,
                note: m.note || '',
                isPrivate: m.is_private === undefined ? st.private : !!m.is_private,
                domain: m.domain || st.domain,
                updatedAt: m.updated_at || 0,
                other: !prefix || name.startsWith(prefix)
            };
        })
        .sort((a, b) => a.name.localeCompare(b.name));

    return { ok: true, buckets, total: names.length, prefix };
}

/** 列举对象（rsf 分页） */
async function listObjects(bucket, { prefix = '', limit = 100, marker = '' } = {}) {
    const q = new URLSearchParams({ bucket, limit: String(limit) });
    if (prefix) q.set('prefix', prefix);
    if (marker) q.set('marker', marker);
    const url = `${RSF_HOST}/list?${q.toString()}`;
    const r = await call(url, { method: 'POST' });
    if (!r.ok) return { ok: false, error: r.error || '列举失败', items: [] };
    const d = r.data || {};
    return {
        ok: true,
        items: (d.items || []).map((it) => ({
            key: it.key,
            hash: it.hash,
            size: it.fsize,
            mime: it.mimeType,
            putTime: it.putTime ? Math.floor(it.putTime / 10000) : 0 // 七牛 100ns → ms
        })),
        marker: d.marker || '',
        hasMore: !!d.marker
    };
}

/** 单个对象信息 */
async function statObject(bucket, key) {
    const r = await call(`${RS_HOST}/stat/${entryUri(bucket, key)}`);
    if (!r.ok) return { ok: false, error: r.error };
    const d = r.data || {};
    return { ok: true, key, size: d.fsize, mime: d.mimeType, hash: d.hash, putTime: d.putTime ? Math.floor(d.putTime / 10000) : 0 };
}

/** 下载链接（私有桶签名，公有桶带 ttl 也能用） */
function downloadUrl(bucket, key, expiresSec = 3600) {
    const { ak, sk } = credentials();
    const st = status();
    let domain = st.domain;
    const row = db.prepare('SELECT domain FROM storage_buckets WHERE name = ?').get(bucket);
    if (row && row.domain) domain = row.domain;
    if (!domain) return { ok: false, error: '未配置访问域名（设置 → 存储 → 加速域名）' };
    if (!ak || !sk) return { ok: false, error: '七牛 AK/SK 未配置' };

    const deadline = Math.floor(Date.now() / 1000) + Math.max(60, expiresSec);
    const url = `https://${domain}/${encodeURI(key).replace(/^\//, '')}?e=${deadline}`;
    const sign = crypto.createHmac('sha1', sk).update(`${url}\n`).digest('base64').replace(/\+/g, '-').replace(/\//g, '_');
    return { ok: true, url: `${url}&token=${ak}:${sign}`, expiresAt: deadline * 1000 };
}

async function move(bucket, fromKey, toKey) {
    return call(`${RS_HOST}/move/${entryUri(bucket, fromKey)}/${entryUri(bucket, toKey)}`, { method: 'POST' });
}

async function removeOne(bucket, key) {
    return call(`${RS_HOST}/delete/${entryUri(bucket, key)}`, { method: 'POST' });
}

/** 批量删除（软删除默认开，先 move 到 _trash/日期/） */
async function remove(bucket, keys, { soft = true, concurrency = 6 } = {}) {
    const st = status();
    const prefix = String(getSetting('storage.trashPrefix') || '_trash/');
    const day = new Date().toISOString().slice(0, 10);
    const results = { ok: true, deleted: 0, failed: 0, errors: [] };
    const queue = keys.slice();
    const worker = async () => {
        for (;;) {
            const key = queue.shift();
            if (!key) return;
            try {
                if (soft) {
                    const r = await move(bucket, key, `${prefix}${day}/${key}`);
                    if (!r.ok) throw new Error(r.error || 'move 失败');
                } else {
                    const r = await removeOne(bucket, key);
                    if (!r.ok) throw new Error(r.error || 'delete 失败');
                }
                results.deleted++;
            } catch (e) {
                results.failed++;
                if (results.errors.length < 5) results.errors.push(`${key}: ${e.message}`);
            }
        }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, keys.length) }, worker));
    results.ok = results.failed === 0;
    results.soft = soft;
    if (!st.configured) return { ok: false, error: '七牛未配置完整', ...results };
    return results;
}

/** 刷新 CDN 缓存 */
async function refreshCdn(urls) {
    const st = status();
    if (!st.configured) return { ok: false, error: '七牛未配置完整' };
    const list = (urls || [])
        .map((u) => String(u).trim())
        .filter(Boolean)
        .slice(0, 100)
        .map((u) => (u.startsWith('http') ? u : `https://${st.domain}/${encodeURI(u).replace(/^\//, '')}`));
    if (!list.length) return { ok: false, error: '没有需要刷新的 URL' };
    const body = JSON.stringify({ urls: list });
    const r = await call(`${FUSION_HOST}/v2/tune/refresh`, { method: 'POST', body, contentType: 'application/json' });
    if (!r.ok) return { ok: false, error: r.error || '刷新失败' };
    return { ok: true, count: list.length, requestId: r.data && r.data.requestId };
}

/** 空间用量（按天，取最近有数据的一天） */
async function usage(bucket) {
    const st = status();
    if (!st.configured) return { ok: false, error: '七牛未配置完整' };
    const end = new Date().toISOString().slice(0, 10);
    const begin = new Date(Date.now() - 6 * 86400000).toISOString().slice(0, 10);
    const q = new URLSearchParams({ bucket, begin, end, g: 'day' });
    const r = await call(`${API_HOST}/v6/space?${q.toString()}`);
    if (!r.ok) return { ok: false, error: r.error || '查询用量失败' };
    const datasets = (r.data && r.data.datasets) || [];
    if (!datasets.length) return { ok: true, bucket, points: [] };
    const times = datasets[0].time || [];
    return {
        ok: true,
        bucket,
        points: times.map((t, i) => ({
            date: t,
            size: Number((datasets[0].values && datasets[0].values[i]) || 0),
            count: Number((datasets[1] && datasets[1].values && datasets[1].values[i]) || 0)
        }))
    };
}

/** 本地备注/私有标记（不涉及七牛 API） */
function saveBucketMeta(name, { note, hidden, isPrivate, domain } = {}) {
    const existing = db.prepare('SELECT * FROM storage_buckets WHERE name = ?').get(name);
    const row = {
        name,
        note: note !== undefined ? String(note).slice(0, 200) : existing ? existing.note : '',
        hidden: hidden !== undefined ? (hidden ? 1 : 0) : existing ? existing.hidden : 0,
        is_private: isPrivate !== undefined ? (isPrivate ? 1 : 0) : existing ? existing.is_private : 0,
        domain: domain !== undefined ? String(domain).slice(0, 120) : existing ? existing.domain : '',
        updated_at: Date.now()
    };
    db.prepare(
        `INSERT INTO storage_buckets (name, note, hidden, is_private, domain, updated_at)
         VALUES (@name, @note, @hidden, @is_private, @domain, @updated_at)
         ON CONFLICT(name) DO UPDATE SET note = @note, hidden = @hidden, is_private = @is_private, domain = @domain, updated_at = @updated_at`
    ).run(row);
    return row;
}

function logOp(actor, op, bucket, key, statusText, detail) {
    db.prepare('INSERT INTO storage_ops (actor, op, bucket, key, status, detail, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
        String(actor || ''),
        String(op || ''),
        String(bucket || ''),
        String(key || '').slice(0, 300),
        String(statusText || ''),
        String(detail || '').slice(0, 500),
        Date.now()
    );
}

module.exports = {
    status,
    listBuckets,
    listObjects,
    statObject,
    downloadUrl,
    remove,
    move,
    refreshCdn,
    usage,
    saveBucketMeta,
    logOp
};
