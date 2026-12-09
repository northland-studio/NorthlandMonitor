import { useCallback, useEffect, useState } from 'react';
import { api } from '../lib/api.js';

const fmtSize = (n) => {
    const v = Number(n) || 0;
    if (v < 1024) return `${v} B`;
    if (v < 1024 * 1024) return `${(v / 1024).toFixed(1)} KB`;
    if (v < 1024 * 1024 * 1024) return `${(v / 1024 / 1024).toFixed(1)} MB`;
    return `${(v / 1024 / 1024 / 1024).toFixed(2)} GB`;
};

const fmtTime = (v) => {
    if (!v) return '—';
    const t = typeof v === 'number' ? (v > 1e12 ? v : v * 1000) : new Date(v).getTime();
    if (!t || Number.isNaN(t)) return '—';
    return new Date(t).toLocaleString('zh-CN', { hour12: false });
};

export default function Storage({ toast, session }) {
    const [status, setStatus] = useState(null);
    const [buckets, setBuckets] = useState([]);
    const [bucket, setBucket] = useState('');
    const [prefix, setPrefix] = useState('');
    const [objects, setObjects] = useState([]);
    const [marker, setMarker] = useState('');
    const [selected, setSelected] = useState(new Set());
    const [busy, setBusy] = useState(false);
    const [loading, setLoading] = useState(false);

    const isAdmin = session && session.level >= 2;

    const loadMeta = useCallback(async () => {
        try {
            const [st, bk] = await Promise.all([api.get('/api/storage/status'), api.get('/api/storage/buckets')]);
            setStatus(st);
            const list = bk.buckets || [];
            setBuckets(list);
            setBucket((prev) => prev || (list[0] && list[0].name) || '');
        } catch (e) {
            const st = await api.get('/api/storage/status').catch(() => null);
            setStatus(st);
            toast(e.message, 'bad');
        }
    }, [toast]);

    const loadObjects = useCallback(
        async (nextMarker = '') => {
            if (!bucket) return;
            setLoading(true);
            try {
                const r = await api.get(`/api/storage/objects?bucket=${encodeURIComponent(bucket)}&prefix=${encodeURIComponent(prefix)}&limit=200${nextMarker ? `&marker=${encodeURIComponent(nextMarker)}` : ''}`);
                const items = r.items || r.objects || [];
                setObjects(nextMarker ? (prev) => [...prev, ...items] : items);
                setMarker(r.marker || '');
                if (!nextMarker) setSelected(new Set());
            } catch (e) {
                toast(e.message, 'bad');
                if (!nextMarker) setObjects([]);
            } finally {
                setLoading(false);
            }
        },
        [bucket, prefix, toast]
    );

    useEffect(() => {
        loadMeta();
    }, [loadMeta]);

    useEffect(() => {
        if (bucket) loadObjects('');
    }, [bucket, loadObjects]);

    const toggle = (key) => {
        const next = new Set(selected);
        if (next.has(key)) next.delete(key);
        else next.add(key);
        setSelected(next);
    };

    const openObject = async (key) => {
        try {
            const r = await api.get(`/api/storage/sign?bucket=${encodeURIComponent(bucket)}&key=${encodeURIComponent(key)}`);
            if (r.url) window.open(r.url, '_blank', 'noopener');
            else toast('无法生成下载链接', 'bad');
        } catch (e) {
            toast(e.message, 'bad');
        }
    };

    const softDelete = async () => {
        if (!selected.size) return toast('先勾选要删除的对象', 'bad');
        if (!window.confirm(`删除 ${selected.size} 个对象？默认软删除（移动到 _trash/ 前缀，可人工恢复）。`)) return;
        setBusy(true);
        try {
            const r = await api.post('/api/storage/delete', { bucket, keys: [...selected], soft: true });
            toast(`已软删除 ${r.deleted ?? 0} 个对象${r.failed ? `，失败 ${r.failed} 个（${(r.errors || [])[0] || ''}）` : ''}`, r.failed ? 'bad' : 'ok');
            await loadObjects('');
        } catch (e) {
            toast(e.message, 'bad');
        } finally {
            setBusy(false);
        }
    };

    const purge = async () => {
        if (!selected.size) return toast('先勾选要刷新的对象', 'bad');
        const domain = (buckets.find((b) => b.name === bucket) || {}).domain || status?.domain || '';
        if (!domain) return toast('该桶没有配置绑定域名，无法刷新 CDN', 'bad');
        const urls = [...selected].map((k) => `https://${domain}/${k}`);
        setBusy(true);
        try {
            await api.post('/api/storage/purge-cdn', { urls });
            toast(`已提交 ${urls.length} 条刷新`, 'ok');
        } catch (e) {
            toast(e.message, 'bad');
        } finally {
            setBusy(false);
        }
    };

    const notReady = status && status.ready === false;

    return (
        <>
            <div className="page-head">
                <div>
                    <h1 className="page-title">对象存储</h1>
                    <p className="page-sub">七牛云子账号 · 桶由账号实时列出，不写死桶名</p>
                </div>
                <div className="row">
                    <button className="btn btn-sm" onClick={() => loadMeta().then(() => loadObjects(''))} disabled={loading}>
                        刷新
                    </button>
                </div>
            </div>

            {notReady && (
                <div className="card" style={{ marginBottom: 14 }}>
                    <div className="card-title">尚未配置七牛账号</div>
                    <p className="mono" style={{ marginTop: 8 }}>
                        到「设置 → 对象存储」填入子账号 AK / SK 并保存，密钥以 AES-256-GCM 加密存库。
                        {status?.missing && status.missing.length ? ` 缺少：${status.missing.join('、')}` : ''}
                    </p>
                </div>
            )}

            <div className="card" style={{ marginBottom: 14 }}>
                <div className="row" style={{ flexWrap: 'wrap', gap: 8 }}>
                    <select className="select" style={{ maxWidth: 260 }} value={bucket} onChange={(e) => setBucket(e.target.value)} disabled={!buckets.length}>
                        {!buckets.length && <option value="">（暂无可见桶）</option>}
                        {buckets.map((b) => (
                            <option key={b.name} value={b.name}>
                                {b.name}
                                {b.isPrivate ? ' · 私有' : ' · 公开'}
                                {b.domain ? ` · ${b.domain}` : ''}
                            </option>
                        ))}
                    </select>
                    <input
                        className="input"
                        style={{ maxWidth: 260 }}
                        placeholder="前缀过滤，如 images/2026/"
                        value={prefix}
                        onChange={(e) => setPrefix(e.target.value)}
                        onKeyDown={(e) => e.key === 'Enter' && loadObjects('')}
                    />
                    <button className="btn btn-sm" onClick={() => loadObjects('')} disabled={!bucket || loading}>
                        {loading ? '加载中…' : '查询'}
                    </button>
                    <span style={{ flex: 1 }} />
                    <span className="mono">已选 {selected.size} 项</span>
                    <button className="btn btn-sm btn-danger" onClick={softDelete} disabled={busy || !selected.size}>
                        软删除
                    </button>
                    <button className="btn btn-sm" onClick={purge} disabled={busy || !selected.size || !isAdmin}>
                        刷新 CDN
                    </button>
                </div>
            </div>

            <div className="card">
                <div className="card-head">
                    <div className="card-title">对象列表（{objects.length}）</div>
                    {marker && (
                        <button className="btn btn-sm" onClick={() => loadObjects(marker)} disabled={loading}>
                            加载更多
                        </button>
                    )}
                </div>
                {objects.length === 0 ? (
                    <div className="empty" style={{ padding: 20 }}>
                        {loading ? '读取中…' : bucket ? '该前缀下没有对象' : '先选择桶'}
                    </div>
                ) : (
                    <table className="table">
                        <thead>
                            <tr>
                                <th style={{ width: 36 }}>
                                    <input
                                        type="checkbox"
                                        checked={selected.size === objects.length && objects.length > 0}
                                        onChange={(e) => setSelected(e.target.checked ? new Set(objects.map((o) => o.key)) : new Set())}
                                    />
                                </th>
                                <th>文件名</th>
                                <th style={{ width: 110 }}>大小</th>
                                <th style={{ width: 180 }}>更新时间</th>
                                <th style={{ width: 90 }}>操作</th>
                            </tr>
                        </thead>
                        <tbody>
                            {objects.map((o) => (
                                <tr key={o.key}>
                                    <td>
                                        <input type="checkbox" checked={selected.has(o.key)} onChange={() => toggle(o.key)} />
                                    </td>
                                    <td className="mono" style={{ wordBreak: 'break-all' }}>
                                        {o.key}
                                    </td>
                                    <td className="mono">{fmtSize(o.fsize)}</td>
                                    <td className="mono">{fmtTime(o.putTime)}</td>
                                    <td>
                                        <button className="btn btn-sm btn-ghost" onClick={() => openObject(o.key)}>
                                            下载
                                        </button>
                                    </td>
                                </tr>
                            ))}
                        </tbody>
                    </table>
                )}
            </div>
        </>
    );
}
