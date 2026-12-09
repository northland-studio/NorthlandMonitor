import { useCallback, useEffect, useMemo, useState } from 'react';
import { api } from '../lib/api.js';
import { IconShield, IconKey, IconRefresh } from '../components/icons.jsx';

/** sshd -T 输出的键名 → 展示名 */
const LABELS = {
    port: '端口',
    permitrootlogin: 'Root 登录',
    passwordauthentication: '密码登录',
    pubkeyauthentication: '公钥登录',
    kbdinteractiveauthentication: '键盘交互',
    maxauthtries: '最大认证次数',
    clientaliveinterval: '保活间隔（秒）',
    x11forwarding: 'X11 转发'
};

const FORM = [
    { key: 'port', label: '端口（1-65535）', type: 'number', ph: '22' },
    {
        key: 'permitRootLogin',
        label: 'Root 登录',
        type: 'select',
        options: [
            ['prohibit-password', 'prohibit-password（只允许密钥，推荐）'],
            ['no', 'no（禁止 root 登录）'],
            ['yes', 'yes（允许密码 + 密钥，不推荐）'],
            ['forced-commands-only', 'forced-commands-only（仅强制命令）']
        ]
    },
    { key: 'PasswordAuthentication', label: '密码登录', type: 'yesno' },
    { key: 'PubkeyAuthentication', label: '公钥登录', type: 'yesno' },
    { key: 'KbdInteractiveAuthentication', label: '键盘交互认证', type: 'yesno' },
    { key: 'maxAuthTries', label: '最大认证次数（1-10）', type: 'number', ph: '3' },
    { key: 'clientAliveInterval', label: '保活间隔（秒，0-3600）', type: 'number', ph: '300' }
];

export default function SSH({ toast, session }) {
    const isAdmin = session && session.level >= 2;

    const [servers, setServers] = useState([]);
    const [serverId, setServerId] = useState('');
    const [info, setInfo] = useState(null);
    const [busy, setBusy] = useState(false);
    const [form, setForm] = useState({});
    const [armed, setArmed] = useState(null);

    const [user, setUser] = useState('root');
    const [keys, setKeys] = useState([]);
    const [keyInput, setKeyInput] = useState('');
    const [keyComment, setKeyComment] = useState('');

    const loadServers = useCallback(async () => {
        const r = await api.get('/api/servers');
        const list = r.servers || [];
        setServers(list);
        setServerId((prev) => prev || String((list[0] && list[0].id) || ''));
    }, []);

    const loadSsh = useCallback(
        async (id) => {
            if (!id) return;
            setBusy(true);
            try {
                const r = await api.get(`/api/servers/${id}/ssh`);
                setInfo(r);
                setArmed(r.rollbackTimer ? r : null);
                const eff = r.effective || {};
                setForm({
                    port: eff.port || '22',
                    permitRootLogin: (eff.permitrootlogin || 'prohibit-password').toLowerCase(),
                    PasswordAuthentication: eff.passwordauthentication || 'no',
                    PubkeyAuthentication: eff.pubkeyauthentication || 'yes',
                    KbdInteractiveAuthentication: eff.kbdinteractiveauthentication || 'no',
                    maxAuthTries: eff.maxauthtries || '3',
                    clientAliveInterval: eff.clientaliveinterval || '300'
                });
            } catch (e) {
                toast(e.message, 'bad');
                setInfo(null);
            } finally {
                setBusy(false);
            }
        },
        [toast]
    );

    const loadKeys = useCallback(
        async (id, u) => {
            if (!id) return;
            try {
                const r = await api.get(`/api/servers/${id}/ssh/keys?user=${encodeURIComponent(u)}`);
                setKeys(r.keys || []);
            } catch (e) {
                setKeys([]);
                toast(e.message, 'bad');
            }
        },
        [toast]
    );

    useEffect(() => {
        loadServers().catch((e) => toast(e.message, 'bad'));
    }, [loadServers, toast]);

    useEffect(() => {
        if (serverId) {
            loadSsh(serverId);
            loadKeys(serverId, user);
        }
    }, [serverId, user, loadSsh, loadKeys]);

    const current = useMemo(() => servers.find((s) => String(s.id) === String(serverId)) || null, [servers, serverId]);

    const apply = async () => {
        if (!serverId) return;
        setBusy(true);
        try {
            const r = await api.put(`/api/servers/${serverId}/ssh`, form);
            toast(r.note || '配置已应用', 'ok');
            if (r.rollbackArmed) setArmed(r);
            await loadSsh(serverId);
        } catch (e) {
            toast(e.message, 'bad');
        } finally {
            setBusy(false);
        }
    };

    const confirm = async () => {
        if (!serverId) return;
        setBusy(true);
        try {
            await api.post(`/api/servers/${serverId}/ssh/confirm`, {});
            toast('已确认生效，回滚定时器已取消', 'ok');
            setArmed(null);
            await loadSsh(serverId);
        } catch (e) {
            toast(e.message, 'bad');
        } finally {
            setBusy(false);
        }
    };

    const addKey = async () => {
        if (!serverId) return;
        if (!keyInput.trim()) return toast('把公钥内容粘进来', 'warn');
        setBusy(true);
        try {
            const r = await api.post(`/api/servers/${serverId}/ssh/keys`, { user, key: keyInput.trim(), comment: keyComment });
            toast(`已添加：${r.fingerprint || '指纹未知'}`, 'ok');
            setKeyInput('');
            setKeyComment('');
            await loadKeys(serverId, user);
        } catch (e) {
            toast(e.message, 'bad');
        } finally {
            setBusy(false);
        }
    };

    const removeKey = async (fp) => {
        if (!serverId) return;
        setBusy(true);
        try {
            await api.del(`/api/servers/${serverId}/ssh/keys?user=${encodeURIComponent(user)}&fingerprint=${encodeURIComponent(fp)}`);
            toast('已删除', 'ok');
            await loadKeys(serverId, user);
        } catch (e) {
            toast(e.message, 'bad');
        } finally {
            setBusy(false);
        }
    };

    const refreshAll = () => {
        loadServers().catch((e) => toast(e.message, 'bad'));
        if (serverId) {
            loadSsh(serverId);
            loadKeys(serverId, user);
        }
    };

    const eff = (info && info.effective) || {};

    return (
        <>
            <div className="page-head">
                <div>
                    <h1 className="page-title">SSH 管理</h1>
                    <p className="page-sub">
                        读写节点上的 sshd 配置与 authorized_keys；改动经 <span className="mono">sshd -t</span> 校验，
                        并在 10 分钟内未确认时自动回滚
                    </p>
                </div>
                <button className="btn btn-sm" onClick={refreshAll}>
                    <IconRefresh /> 刷新
                </button>
            </div>

            <div className="toolbar">
                <select className="select node-pick" value={serverId} onChange={(e) => setServerId(e.target.value)}>
                    {servers.map((s) => (
                        <option key={s.id} value={s.id}>
                            #{s.id} {s.label || s.hostname} · {s.status === 'online' ? '在线' : '离线'}
                        </option>
                    ))}
                </select>
                <span className="mono" style={{ fontSize: 12, opacity: 0.7 }}>
                    {current ? `${current.hostname} · ${current.status === 'online' ? '在线' : '离线'}` : '未选择节点'}
                </span>
            </div>

            {armed && (
                <div className="warn-box">
                    <b>配置已应用，但还需要确认。</b>
                    节点上有一个 <span className="mono">systemd-run --on-active=Nmin</span> 的回滚定时器：
                    如果你现在<b>断开并且连不上</b>，到点会自动恢复旧配置。
                    请先用新配置另开一个 SSH 会话验证能登录，再回来点「我已确认生效」。
                    <div style={{ marginTop: 10 }}>
                        <button className="btn btn-primary btn-sm" disabled={busy} onClick={confirm}>
                            我已确认生效（取消回滚）
                        </button>
                    </div>
                </div>
            )}

            {!isAdmin && <p className="mono" style={{ marginBottom: 10 }}>只读模式：仅管理员可修改</p>}

            <div className="grid grid-2">
                <div className="card">
                    <div className="card-head">
                        <div className="card-title">
                            <IconShield className="title-icon" />
                            当前生效配置
                        </div>
                        <span className="mono" style={{ fontSize: 11, opacity: 0.65 }}>
                            sshd -T
                        </span>
                    </div>
                    {info ? (
                        <table className="table kv-table">
                            <tbody>
                                {Object.keys(eff)
                                    .filter((k) => LABELS[k])
                                    .map((k) => (
                                        <tr key={k}>
                                            <td>{LABELS[k]}</td>
                                            <td>
                                                {String(eff[k])}
                                                {k === 'port' ? '' : ''}
                                            </td>
                                        </tr>
                                    ))}
                                <tr>
                                    <td>托管文件</td>
                                    <td>{info.managed || '—'}</td>
                                </tr>
                                <tr>
                                    <td>回滚定时器</td>
                                    <td>{info.rollbackTimer || '无'}</td>
                                </tr>
                            </tbody>
                        </table>
                    ) : (
                        <p className="mono" style={{ padding: 12 }}>
                            读取中或节点离线…
                        </p>
                    )}
                </div>

                <div className="card">
                    <div className="card-head">
                        <div className="card-title">修改配置</div>
                        <button className="btn btn-primary btn-sm" disabled={busy || !isAdmin} onClick={apply}>
                            应用
                        </button>
                    </div>
                    <div className="grid grid-2">
                        {FORM.map((f) => (
                            <div className="field" key={f.key}>
                                <label>{f.label}</label>
                                {f.type === 'select' ? (
                                    <select
                                        className="select"
                                        value={form[f.key] || ''}
                                        disabled={!isAdmin}
                                        onChange={(e) => setForm({ ...form, [f.key]: e.target.value })}
                                    >
                                        {f.options.map(([v, label]) => (
                                            <option key={v} value={v}>
                                                {label}
                                            </option>
                                        ))}
                                    </select>
                                ) : f.type === 'yesno' ? (
                                    <select
                                        className="select"
                                        value={form[f.key] || 'no'}
                                        disabled={!isAdmin}
                                        onChange={(e) => setForm({ ...form, [f.key]: e.target.value })}
                                    >
                                        <option value="yes">yes</option>
                                        <option value="no">no</option>
                                    </select>
                                ) : (
                                    <input
                                        className="input"
                                        type="number"
                                        placeholder={f.ph}
                                        value={form[f.key] ?? ''}
                                        disabled={!isAdmin}
                                        onChange={(e) => setForm({ ...form, [f.key]: e.target.value })}
                                    />
                                )}
                            </div>
                        ))}
                    </div>
                    <p className="console-tip">
                        提示：把 <b>Root 登录</b> 改成 <span className="mono">no</span> 或改<b>端口</b>前，先确认你有别的可登录账号/端口，
                        否则确认前请保持当前会话不关。
                    </p>
                    {info && info.main && (
                        <>
                            <div className="card-title" style={{ marginTop: 14, fontSize: 13 }}>
                                主配置尾部（参考）
                            </div>
                            <div className="code-box">{info.main}</div>
                        </>
                    )}
                </div>
            </div>

            <div className="card" style={{ marginTop: 14 }}>
                <div className="card-head">
                    <div className="card-title">
                        <IconKey className="title-icon" />
                        authorized_keys
                    </div>
                    <div className="row">
                        <input
                            className="input"
                            style={{ maxWidth: 140 }}
                            value={user}
                            disabled={!isAdmin}
                            onChange={(e) => setUser(e.target.value.trim())}
                            placeholder="用户"
                        />
                        <button className="btn btn-sm" disabled={busy} onClick={() => loadKeys(serverId, user)}>
                            加载
                        </button>
                    </div>
                </div>

                {keys.length ? (
                    <table className="table">
                        <thead>
                            <tr>
                                <th>类型</th>
                                <th>注释</th>
                                <th>指纹</th>
                                <th style={{ width: 80 }}>操作</th>
                            </tr>
                        </thead>
                        <tbody>
                            {keys.map((k) => (
                                <tr key={k.fingerprint}>
                                    <td className="mono">{k.type}</td>
                                    <td>{k.comment || '—'}</td>
                                    <td className="key-line">{k.fingerprint}</td>
                                    <td>
                                        <button className="btn btn-danger btn-sm" disabled={busy || !isAdmin} onClick={() => removeKey(k.fingerprint)}>
                                            删除
                                        </button>
                                    </td>
                                </tr>
                            ))}
                        </tbody>
                    </table>
                ) : (
                    <p className="mono" style={{ padding: 12 }}>
                        {user} 的 authorized_keys 为空或不存在
                    </p>
                )}

                <div style={{ padding: '0 14px 14px' }}>
                    <div className="field">
                        <label>新增公钥（ssh-ed25519 / ssh-rsa / ecdsa-sha2-nistp256…）</label>
                        <textarea
                            className="input"
                            rows={3}
                            style={{ fontFamily: 'ui-monospace, monospace', fontSize: 12 }}
                            placeholder="ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI... you@laptop"
                            value={keyInput}
                            disabled={!isAdmin}
                            onChange={(e) => setKeyInput(e.target.value)}
                        />
                    </div>
                    <div className="row" style={{ marginTop: 8 }}>
                        <input
                            className="input"
                            style={{ maxWidth: 220 }}
                            placeholder="注释（可选）"
                            value={keyComment}
                            disabled={!isAdmin}
                            onChange={(e) => setKeyComment(e.target.value)}
                        />
                        <button className="btn btn-primary btn-sm" disabled={busy || !isAdmin} onClick={addKey}>
                            添加到 {user}
                        </button>
                    </div>
                </div>
            </div>
        </>
    );
}
