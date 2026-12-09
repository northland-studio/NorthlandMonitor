import { useCallback, useEffect, useState } from 'react';
import { api, fmtTime } from '../lib/api.js';
import { IconMail } from '../components/icons.jsx';

const ALERT_FIELDS = [
    ['alert.cpuPct', 'CPU 使用率阈值（%）', '85'],
    ['alert.memPct', '内存使用率阈值（%）', '90'],
    ['alert.diskPct', '磁盘使用率阈值（%）', '85'],
    ['alert.loadPerCore', '每核负载阈值', '2.5'],
    ['alert.offlineSeconds', '离线判定（秒）', '90'],
    ['alert.cooldownSeconds', '同类告警冷却（秒）', '600'],
    ['alert.serviceFailWindowHours', '失败服务告警窗口（小时）', '24', '只有在这个时长内坏掉的服务才发告警，更早的算历史残留'],
    ['metric.retentionDays', '指标保留天数', '30'],
    ['metric.reportIntervalMs', '采集间隔（毫秒）', '10000']
];

const STORAGE_FIELDS = [
    ['qiniu.ak', '七牛 AccessKey（子账号）', '从控制台密钥管理获取'],
    ['qiniu.sk', '七牛 SecretKey（子账号）', '******'],
    ['qiniu.domain', '加速域名', 'cdn.example.com'],
    ['qiniu.bucketPrefix', '桶名前缀过滤（可选）', 'northland-']
];

const SMTP_FIELDS = [
    ['smtp.host', 'SMTP 主机', 'smtp.exmail.qq.com'],
    ['smtp.port', 'SMTP 端口', '465'],
    ['smtp.user', 'SMTP 账号（发件邮箱）', 'northland@xuanjian.top'],
    ['smtp.pass', 'SMTP 密码 / 授权码', '******'],
    ['smtp.from', '发件人显示名', '北域监控'],
    ['notify.emails', '告警收件人（逗号 / 分号分隔）', '']
];

/**
 * 邮箱串按逗号、分号、空白切分。
 * 注意：2.0 这里误写成 /[,;\\s]+/（两个反斜杠 = 字面反斜杠 + 字母 s），
 * 会把含字母 s 的地址切坏（studio@x.com → "tudio@x.com"），这里已修正。
 */
const splitEmails = (raw) =>
    String(raw || '')
        .split(/[,;\s]+/)
        .map((x) => x.trim())
        .filter((x) => x.includes('@'));

export default function Settings({ toast, session }) {
    const [settings, setSettings] = useState({});
    const [operators, setOperators] = useState([]);
    const [auditLog, setAuditLog] = useState([]);
    const [tab, setTab] = useState('alerts');
    const [busy, setBusy] = useState(false);
    const [newOp, setNewOp] = useState({ email: '', name: '', level: 1 });
    const [reportRecipients, setReportRecipients] = useState([]);
    const [extraRecipients, setExtraRecipients] = useState('');
    const [mailStatus, setMailStatus] = useState(null);
    const [testTo, setTestTo] = useState('');
    const [testing, setTesting] = useState(false);

    const load = useCallback(async () => {
        const [s, o, a, m] = await Promise.all([
            api.get('/api/settings'),
            api.get('/api/operators'),
            api.get('/api/audit?limit=100'),
            api.get('/api/mail/status').catch(() => null)
        ]);
        setMailStatus(m);
        const st = s.settings || {};
        setSettings(st);
        const saved = splitEmails(st['report.recipients']);
        const known = new Set((o.operators || []).map((x) => x.email));
        setReportRecipients(saved.filter((e) => known.has(e)));
        setExtraRecipients(saved.filter((e) => !known.has(e)).join(','));
        setOperators(o.operators || []);
        setAuditLog(a.audit || []);
    }, []);

    useEffect(() => {
        load().catch((e) => toast(e.message, 'bad'));
    }, [load, toast]);

    /**
     * 每个字段的「已改未保存」状态。
     * 2.1 之前 save() 只提交本 tab 的键，然后 await load() 整体重取覆盖 state，
     * 导致别的 tab 里刚改的内容被静默丢弃 —— 用户看到的「改了又变回默认值」就是这个。
     * 现在：只提交 dirty 键，写回后只合并写回的键，其他未保存的输入保持不动。
     */
    const [dirty, setDirty] = useState({});

    const setField = (key, value) => {
        setSettings((prev) => ({ ...prev, [key]: value }));
        setDirty((prev) => (prev[key] ? prev : { ...prev, [key]: true }));
    };

    const dirtyCount = Object.keys(dirty).length;

    const discardAll = async () => {
        setDirty({});
        await load();
        toast('已还原为已保存的值', 'ok');
    };

    const save = async (keys) => {
        const list = (keys && keys.length ? keys : Object.keys(dirty)).filter((k) => dirty[k]);
        if (!list.length) {
            toast('没有需要保存的改动', 'warn');
            return;
        }
        setBusy(true);
        try {
            const patch = {};
            for (const k of list) patch[k] = settings[k] ?? '';
            const r = await api.put('/api/settings', { settings: patch });
            setDirty((prev) => {
                const next = { ...prev };
                for (const k of list) delete next[k];
                return next;
            });
            // 只合并写回的键；不要整体 load()，否则会把其他 tab 未保存的输入冲掉
            setSettings((prev) => ({ ...prev, ...patch }));
            const skipped = (r && r.skipped) || [];
            const written = (r && r.written) || list;
            toast(skipped.length ? `已保存 ${written.length} 项，跳过 ${skipped.join('、')}` : `已保存 ${written.length} 项`, 'ok');
        } catch (e) {
            toast(e.message, 'bad');
        } finally {
            setBusy(false);
        }
    };

    const addOperator = async () => {
        try {
            await api.post('/api/operators', newOp);
            toast('已添加运维', 'ok');
            setNewOp({ email: '', name: '', level: 1 });
            await load();
        } catch (e) {
            toast(e.message, 'bad');
        }
    };

    const removeOperator = async (id) => {
        try {
            await api.del(`/api/operators/${id}`);
            toast('已移除', 'ok');
            await load();
        } catch (e) {
            toast(e.message, 'bad');
        }
    };

    const isAdmin = session && session.level >= 2;

    return (
        <>
            <div className="page-head">
                <div>
                    <h1 className="page-title">设置</h1>
                    <p className="page-sub">告警阈值、邮件通知、运维人员与审计日志</p>
                </div>
                <div className="tabs">
                    {[
                        ['alerts', '告警与采集'],
                        ['smtp', '邮件通知'],
                        ['report', '定时日报'],
                        ['storage', '对象存储'],
                        ['operators', '运维人员'],
                        ['audit', '审计日志']
                    ].map(([k, label]) => (
                        <button key={k} className={`tab ${tab === k ? 'is-active' : ''}`} onClick={() => setTab(k)}>
                            {label}
                        </button>
                    ))}
                </div>
            </div>

            {isAdmin && dirtyCount > 0 && (
                <div className="card dirty-bar">
                    <div className="row" style={{ alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
                        <span>
                            有 <b>{dirtyCount}</b> 项改动还没保存（切换标签不会丢，但离开页面会丢）
                        </span>
                        <div className="row">
                            <button className="btn btn-sm" disabled={busy} onClick={discardAll}>
                                还原
                            </button>
                            <button className="btn btn-primary btn-sm" disabled={busy} onClick={() => save()}>
                                保存全部改动
                            </button>
                        </div>
                    </div>
                </div>
            )}

            {tab === 'alerts' && (
                <div className="card">
                    <div className="card-head">
                        <div className="card-title">告警与采集参数</div>
                        <button className="btn btn-primary btn-sm" disabled={busy || !isAdmin} onClick={() => save(ALERT_FIELDS.map((f) => f[0]))}>
                            保存
                        </button>
                    </div>
                    <div className="grid grid-2">
                        {ALERT_FIELDS.map(([key, label, ph]) => (
                            <div className="field" key={key}>
                                <label>{label}</label>
                                <input
                                    className="input"
                                    placeholder={ph}
                                    value={settings[key] ?? ''}
                                    disabled={!isAdmin}
                                    onChange={(e) => setField(key, e.target.value)}
                                />
                            </div>
                        ))}
                    </div>
                    {!isAdmin && <p className="mono" style={{ marginTop: 10 }}>只读模式：仅管理员可修改</p>}
                </div>
            )}

            {tab === 'smtp' && (
                <div className="card">
                    <div className="card-head">
                        <div className="card-title">邮件通知（企业邮）</div>
                        <button className="btn btn-primary btn-sm" disabled={busy || !isAdmin} onClick={() => save(SMTP_FIELDS.map((f) => f[0]))}>
                            保存
                        </button>
                    </div>
                    <div className="grid grid-2">
                        {SMTP_FIELDS.map(([key, label, ph]) => (
                            <div className="field" key={key}>
                                <label>{label}</label>
                                <input
                                    className="input"
                                    type={key === 'smtp.pass' ? 'password' : 'text'}
                                    placeholder={ph}
                                    value={settings[key] ?? ''}
                                    disabled={!isAdmin}
                                    onChange={(e) => setField(key, e.target.value)}
                                />
                            </div>
                        ))}
                    </div>
                    <p className="mono" style={{ marginTop: 10 }}>
                        密码保存后显示为 ******，留空不修改。当前邮件通道与官网站点共用企业邮账号。
                    </p>

                    <div className="card" style={{ marginTop: 14, background: 'transparent', border: '1px dashed var(--line, #2a2f3a)' }}>
                        <div className="card-head">
                            <div className="card-title">通道状态</div>
                            <span className={`pill ${mailStatus?.ready ? 'is-online' : 'is-offline'}`}>
                                {mailStatus?.ready ? '配置完整' : '配置不完整'}
                            </span>
                        </div>
                        {mailStatus?.missing?.length > 0 && (
                            <p className="mono" style={{ color: 'var(--warn, #e5a50a)' }}>
                                缺少：{mailStatus.missing.join('、')} —— 补齐后告警与日报才能发出
                            </p>
                        )}
                        <p className="mono">
                            生效配置：{mailStatus?.host || '(空)'}:{mailStatus?.port || '(空)'} · 发件账号 {mailStatus?.user || '(空)'}
                            {mailStatus?.lastMail ? ` · 最近一次发信：${fmtTime(mailStatus.lastMail.at)} ${mailStatus.lastMail.ok ? '成功' : '失败 ' + (mailStatus.lastMail.error || '')}` : ' · 尚无发信记录'}
                        </p>
                        <div className="row" style={{ marginTop: 10 }}>
                            <input
                                className="input"
                                style={{ maxWidth: 280 }}
                                placeholder="测试收件人（留空则发给告警收件人）"
                                value={testTo}
                                onChange={(e) => setTestTo(e.target.value)}
                            />
                            <button
                                className="btn btn-sm"
                                disabled={testing || !isAdmin}
                                onClick={async () => {
                                    setTesting(true);
                                    try {
                                        const r = await api.post('/api/mail/test', { to: testTo.trim() });
                                        toast(`测试邮件已发送：成功 ${r.sent || 0} 封${r.failed ? `，失败 ${r.failed} 封` : ''}`, 'ok');
                                        await load();
                                    } catch (e) {
                                        toast(e.message, 'bad');
                                    } finally {
                                        setTesting(false);
                                    }
                                }}
                            >
                                {testing ? '发送中…' : '发送测试邮件'}
                            </button>
                        </div>
                    </div>
                </div>
            )}

            {tab === 'storage' && (
                <div className="card">
                    <div className="card-head">
                        <div className="card-title">对象存储（七牛云）</div>
                        <button className="btn btn-primary btn-sm" disabled={busy || !isAdmin} onClick={() => save(STORAGE_FIELDS.map((f) => f[0]))}>
                            保存
                        </button>
                    </div>
                    <div className="grid grid-2">
                        {STORAGE_FIELDS.map(([key, label, ph]) => (
                            <div className="field" key={key}>
                                <label>{label}</label>
                                <input
                                    className="input"
                                    type={/sk$|pass$/.test(key) ? 'password' : 'text'}
                                    placeholder={ph}
                                    value={settings[key] ?? ''}
                                    disabled={!isAdmin}
                                    onChange={(e) => setField(key, e.target.value)}
                                />
                            </div>
                        ))}
                    </div>
                    <p className="mono" style={{ marginTop: 10 }}>
                        AK/SK 以 AES-256-GCM 加密存库，接口只回显 ******；留空表示不修改。子账号只需要对象存储的列举/读写权限，按桶前缀授权即可。
                        桶列表由账号实时列举，不写死桶名 —— 新建桶后刷新「对象存储」页即可看到。
                    </p>
                    <p className="mono">
                        软删除会把对象移动到 <code>_trash/日期/</code> 前缀下（需人工清理），不做硬删以免误操作。
                    </p>
                </div>
            )}

            {tab === 'operators' && (
                <>
                    <div className="card">
                        <div className="card-head">
                            <div className="card-title">添加运维</div>
                        </div>
                        <div className="row">
                            <input className="input" style={{ maxWidth: 240 }} placeholder="邮箱" value={newOp.email} onChange={(e) => setNewOp({ ...newOp, email: e.target.value })} />
                            <input className="input" style={{ maxWidth: 160 }} placeholder="姓名" value={newOp.name} onChange={(e) => setNewOp({ ...newOp, name: e.target.value })} />
                            <select className="select" style={{ maxWidth: 140 }} value={newOp.level} onChange={(e) => setNewOp({ ...newOp, level: Number(e.target.value) })}>
                                <option value={1}>只读运维</option>
                                <option value={2}>管理员</option>
                            </select>
                            <button className="btn btn-primary btn-sm" onClick={addOperator} disabled={!isAdmin}>
                                添加
                            </button>
                        </div>
                    </div>
                    <div className="card" style={{ marginTop: 14 }}>
                        <div className="card-head">
                            <div className="card-title">运维名单（{operators.length}）</div>
                        </div>
                        <table className="table">
                            <thead>
                                <tr>
                                    <th>邮箱</th>
                                    <th>姓名</th>
                                    <th>权限</th>
                                    <th>加入时间</th>
                                    <th>操作</th>
                                </tr>
                            </thead>
                            <tbody>
                                {operators.map((o) => (
                                    <tr key={o.id}>
                                        <td className="mono">{o.email}</td>
                                        <td>{o.name || '—'}</td>
                                        <td>
                                            <span className={`pill ${o.level >= 2 ? 'is-online' : ''}`}>{o.level >= 2 ? '管理员' : '只读'}</span>
                                        </td>
                                        <td className="mono">{fmtTime(o.created_at)}</td>
                                        <td>
                                            <button className="btn btn-sm btn-danger" onClick={() => removeOperator(o.id)} disabled={!isAdmin}>
                                                移除
                                            </button>
                                        </td>
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    </div>
                </>
            )}

            {tab === 'report' && (
                <div className="card">
                    <div className="card-head">
                        <div className="card-title">
                            <IconMail className="title-icon" />
                            定时报告
                        </div>
                        <div className="row">
                            <button className="btn btn-sm" onClick={() => window.open('/api/report/preview-html', '_blank')}>
                                预览邮件
                            </button>
                            <button
                                className="btn btn-primary btn-sm"
                                disabled={busy || !isAdmin}
                                onClick={async () => {
                                    const patch = {
                                        'report.enabled': settings['report.enabled'] ?? '1',
                                        'report.frequency': settings['report.frequency'] ?? 'daily',
                                        'report.hour': settings['report.hour'] ?? '9',
                                        'report.weekday': settings['report.weekday'] ?? '1',
                                        'report.recipients': [...(reportRecipients || []), ...splitEmails(extraRecipients)].join(',')
                                    };
                                    setBusy(true);
                                    try {
                                        await api.put('/api/settings', { settings: patch });
                                        // 只合并本次提交的键，不整体重取，避免冲掉其他 tab 未保存的输入
                                        setSettings((prev) => ({ ...prev, ...patch }));
                                        setDirty((prev) => {
                                            const next = { ...prev };
                                            for (const k of Object.keys(patch)) delete next[k];
                                            return next;
                                        });
                                        toast('报告设置已保存', 'ok');
                                    } catch (e) {
                                        toast(e.message, 'bad');
                                    } finally {
                                        setBusy(false);
                                    }
                                }}
                            >
                                保存
                            </button>
                            <button
                                className="btn btn-sm"
                                disabled={!isAdmin}
                                onClick={async () => {
                                    try {
                                        const r = await api.post('/api/report/send', {});
                                        toast((r.weekly ? '周报' : '日报') + '已发送至 ' + (r.to || '收件人'), 'ok');
                                    } catch (e) {
                                        toast(e.message, 'bad');
                                    }
                                }}
                            >
                                立即发送一份
                            </button>
                        </div>
                    </div>

                    <div className="grid grid-3">
                        <div className="field">
                            <label>启用</label>
                            <select
                                className="select"
                                value={settings['report.enabled'] ?? '1'}
                                disabled={!isAdmin}
                                onChange={(e) => setField('report.enabled', e.target.value)}
                            >
                                <option value="1">启用</option>
                                <option value="0">关闭</option>
                            </select>
                        </div>
                        <div className="field">
                            <label>发送频率</label>
                            <select
                                className="select"
                                value={settings['report.frequency'] ?? 'daily'}
                                disabled={!isAdmin}
                                onChange={(e) => setField('report.frequency', e.target.value)}
                            >
                                <option value="daily">每天（日报 · 近 24 小时）</option>
                                <option value="weekly">每周（周报 · 近 7 天）</option>
                            </select>
                        </div>
                        {(settings['report.frequency'] ?? 'daily') === 'weekly' && (
                            <div className="field">
                                <label>每周发送日</label>
                                <select
                                    className="select"
                                    value={settings['report.weekday'] ?? '1'}
                                    disabled={!isAdmin}
                                    onChange={(e) => setField('report.weekday', e.target.value)}
                                >
                                    {[
                                        ['1', '周一'],
                                        ['2', '周二'],
                                        ['3', '周三'],
                                        ['4', '周四'],
                                        ['5', '周五'],
                                        ['6', '周六'],
                                        ['7', '周日']
                                    ].map(([v, label]) => (
                                        <option key={v} value={v}>
                                            {label}
                                        </option>
                                    ))}
                                </select>
                            </div>
                        )}
                        <div className="field">
                            <label>发送时间</label>
                            <select
                                className="select"
                                value={settings['report.hour'] ?? '9'}
                                disabled={!isAdmin}
                                onChange={(e) => setField('report.hour', e.target.value)}
                            >
                                {Array.from({ length: 24 }, (_, i) => (
                                    <option key={i} value={String(i)}>
                                        {String(i).padStart(2, '0')}:00
                                    </option>
                                ))}
                            </select>
                        </div>
                    </div>

                    <div style={{ marginTop: 16 }}>
                        <div className="field">
                            <label>收件人（勾选运维人员，可另加外部邮箱）</label>
                            <div className="recipient-list">
                                {(operators || []).map((o) => {
                                    const on = (reportRecipients || []).includes(o.email);
                                    return (
                                        <label key={o.email} className={`recipient-item ${on ? 'is-on' : ''}`}>
                                            <input
                                                type="checkbox"
                                                checked={on}
                                                disabled={!isAdmin}
                                                onChange={(e) => {
                                                    const cur = new Set(reportRecipients || []);
                                                    if (e.target.checked) cur.add(o.email);
                                                    else cur.delete(o.email);
                                                    setReportRecipients([...cur]);
                                                    setDirty((prev) => ({ ...prev, 'report.recipients': true }));
                                                }}
                                            />
                                            <span className="recipient-name">{o.name || o.email.split('@')[0]}</span>
                                            <span className="recipient-mail">{o.email}</span>
                                        </label>
                                    );
                                })}
                            </div>
                            <div className="row" style={{ marginTop: 10 }}>
                                <input
                                    className="input"
                                    style={{ flex: 1, minWidth: 240 }}
                                    placeholder="额外收件人，多个用英文逗号分隔（可留空）"
                                    value={extraRecipients}
                                    disabled={!isAdmin}
                                    onChange={(e) => {
                                        setExtraRecipients(e.target.value);
                                        setDirty((prev) => ({ ...prev, 'report.recipients': true }));
                                    }}
                                />
                            </div>
                        </div>
                    </div>

                    <p className="mono" style={{ marginTop: 12 }}>
                        日报内容：品牌化 HTML（节点卡片 + CPU/内存/磁盘进度条 + 近 24h 均值/峰值 + 未处理告警），
                        周报则统计近 7 天。当前收件人 {(reportRecipients || []).length} 个。
                    </p>
                </div>
            )}

            {tab === 'audit' && (
                <div className="card">
                    <div className="card-head">
                        <div className="card-title">审计日志（最近 100 条）</div>
                    </div>
                    {auditLog.length ? (
                        <table className="table">
                            <thead>
                                <tr>
                                    <th>时间</th>
                                    <th>操作者</th>
                                    <th>动作</th>
                                    <th>目标</th>
                                    <th>详情</th>
                                </tr>
                            </thead>
                            <tbody>
                                {auditLog.map((a) => (
                                    <tr key={a.id}>
                                        <td className="mono">{fmtTime(a.created_at)}</td>
                                        <td className="mono">{a.actor}</td>
                                        <td>{a.action}</td>
                                        <td className="mono">{a.target}</td>
                                        <td className="mono" style={{ maxWidth: 320, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                                            {a.detail}
                                        </td>
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    ) : (
                        <div className="empty">暂无审计记录</div>
                    )}
                </div>
            )}
        </>
    );
}
