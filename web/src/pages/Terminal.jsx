import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../lib/api.js';
import { IconTerminal, IconRefresh } from '../components/icons.jsx';

/** 去掉 ANSI 颜色码（后端回显里带 \x1b[36m） */
const stripAnsi = (s) => String(s || '').replace(/\x1b\[[0-9;]*m/g, '');

const QUICK = [
    'uptime',
    'df -h',
    'free -m',
    'top -bn1 | head -20',
    'ss -lntp | head -20',
    'systemctl --failed',
    'docker ps --format "{{.Names}}\\t{{.Status}}"',
    'last -n 10'
];

const HISTORY_KEY = 'nl_term_history';

export default function Terminal({ toast, session }) {
    const isAdmin = session && session.level >= 2;

    const [servers, setServers] = useState([]);
    const [serverId, setServerId] = useState('');
    const [shell, setShell] = useState('bash');
    const [termId, setTermId] = useState('');
    const [status, setStatus] = useState('');
    const [lines, setLines] = useState('');
    const [input, setInput] = useState('');
    const [busy, setBusy] = useState(false);
    const [history, setHistory] = useState(() => {
        try {
            return JSON.parse(localStorage.getItem(HISTORY_KEY) || '[]');
        } catch {
            return [];
        }
    });
    const [histIdx, setHistIdx] = useState(-1);

    const cursorRef = useRef(0);
    const outRef = useRef(null);
    const pollRef = useRef(null);

    const loadServers = useCallback(async () => {
        const r = await api.get('/api/servers');
        const list = r.servers || [];
        setServers(list);
        setServerId((prev) => prev || String((list[0] && list[0].id) || ''));
    }, []);

    useEffect(() => {
        loadServers().catch((e) => toast(e.message, 'bad'));
    }, [loadServers, toast]);

    const current = useMemo(() => servers.find((s) => String(s.id) === String(serverId)) || null, [servers, serverId]);

    const scrollDown = () => {
        const el = outRef.current;
        if (el) el.scrollTop = el.scrollHeight;
    };

    const append = (text) => {
        if (!text) return;
        setLines((prev) => (prev + text).slice(-400000));
        requestAnimationFrame(scrollDown);
    };

    /** 拉增量输出 */
    const poll = useCallback(
        async (id, pull = true) => {
            if (!id) return;
            try {
                const r = await api.get(`/api/terminals/${id}/output?cursor=${cursorRef.current}${pull ? '&pull=1' : ''}`);
                cursorRef.current = r.cursor || cursorRef.current;
                if (r.text) append(r.text);
                if (r.status) setStatus(r.status);
                if (r.status === 'closed') stopPoll();
            } catch (e) {
                stopPoll();
                toast(e.message, 'bad');
            }
        },
        [toast]
    );

    const stopPoll = () => {
        if (pollRef.current) {
            clearInterval(pollRef.current);
            pollRef.current = null;
        }
    };

    const startPoll = (id) => {
        stopPoll();
        pollRef.current = setInterval(() => poll(id), 1200);
    };

    useEffect(() => () => stopPoll(), []);

    const open = async () => {
        if (!serverId) return toast('先选一个节点', 'warn');
        setBusy(true);
        try {
            const r = await api.post('/api/terminals', { serverId: Number(serverId), shell });
            cursorRef.current = 0;
            setLines('');
            setTermId(r.id);
            setStatus('open');
            await poll(r.id, false);
            startPoll(r.id);
            toast(`已连接 ${r.server}`, 'ok');
        } catch (e) {
            toast(e.message, 'bad');
        } finally {
            setBusy(false);
        }
    };

    const close = async () => {
        if (!termId) return;
        try {
            await api.post(`/api/terminals/${termId}/close`, {});
        } catch {
            /* 节点可能已断线，忽略 */
        }
        stopPoll();
        setStatus('closed');
        setTermId('');
        append('\n[会话已关闭]\n');
    };

    const run = async (cmd) => {
        const text = (cmd === undefined ? input : cmd).trim();
        if (!termId) return toast('先连接终端', 'warn');
        if (!text) return;
        setInput('');
        const next = [text, ...history.filter((h) => h !== text)].slice(0, 100);
        setHistory(next);
        setHistIdx(-1);
        localStorage.setItem(HISTORY_KEY, JSON.stringify(next));
        setBusy(true);
        try {
            const r = await api.post(`/api/terminals/${termId}/input`, { data: text + '\n' });
            cursorRef.current = r.cursor || cursorRef.current;
            if (r.alive === false) setStatus('closed');
            await poll(termId, true);
        } catch (e) {
            append(`[执行失败] ${e.message}\n`);
            toast(e.message, 'bad');
        } finally {
            setBusy(false);
        }
    };

    const onKeyDown = (e) => {
        if (e.key === 'Enter') {
            e.preventDefault();
            run();
        } else if (e.key === 'ArrowUp') {
            e.preventDefault();
            if (!history.length) return;
            const idx = Math.min(histIdx + 1, history.length - 1);
            setHistIdx(idx);
            setInput(history[idx]);
        } else if (e.key === 'ArrowDown') {
            e.preventDefault();
            const idx = Math.max(histIdx - 1, -1);
            setHistIdx(idx);
            setInput(idx === -1 ? '' : history[idx]);
        } else if (e.key === 'c' && e.ctrlKey) {
            e.preventDefault();
            setInput('');
            append('^C\n');
        } else if (e.key === 'l' && e.ctrlKey) {
            e.preventDefault();
            setLines('');
        }
    };

    const alive = termId && status === 'open';

    return (
        <>
            <div className="page-head">
                <div>
                    <h1 className="page-title">节点终端</h1>
                    <p className="page-sub">
                        通过 Agent 长轮询下发命令，不需要在节点上开 SSH 端口；每条命令单独执行，延迟约 1 秒
                    </p>
                </div>
                <button className="btn btn-sm" onClick={() => loadServers().catch((e) => toast(e.message, 'bad'))}>
                    <IconRefresh /> 刷新节点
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
                <select className="select" style={{ maxWidth: 120 }} value={shell} onChange={(e) => setShell(e.target.value)}>
                    <option value="bash">bash</option>
                    <option value="sh">sh</option>
                </select>
                {!alive && (
                    <button className="btn btn-primary btn-sm" disabled={busy || !isAdmin} onClick={open}>
                        <IconTerminal /> {termId ? '重连' : '连接'}
                    </button>
                )}
                {alive && (
                    <>
                        <button className="btn btn-sm" onClick={() => setLines('')}>
                            清屏
                        </button>
                        <button className="btn btn-danger btn-sm" onClick={close}>
                            断开
                        </button>
                    </>
                )}
                <div className="spacer" />
                <span className="mono" style={{ fontSize: 12, opacity: 0.7 }}>
                    {current ? `${current.hostname} · ${current.status === 'online' ? '在线' : '离线'}` : '未选择节点'}
                    {alive ? ' · 会话进行中' : ''}
                </span>
            </div>

            {!isAdmin && <p className="mono" style={{ marginBottom: 10 }}>只读模式：仅管理员可使用终端</p>}

            <div className="console-wrap">
                <div className="console-head">
                    <span className={`dot ${alive ? '' : 'is-off'}`} />
                    <span>{alive ? `已连接 ${current ? current.hostname : ''}（${shell}）` : '未连接'}</span>
                    <span className="spacer" style={{ flex: 1 }} />
                    <span>↑↓ 历史命令 · Ctrl+L 清屏 · Ctrl+C 清输入</span>
                </div>
                <pre className="console-out" ref={outRef}>
                    {lines || '（还没有输出：先点「连接」，然后输入命令）'}
                </pre>
                <div className="console-input-row">
                    <span className="prompt">$</span>
                    <input
                        value={input}
                        disabled={!alive || busy}
                        placeholder={alive ? '输入命令，回车执行' : '先点「连接」'}
                        onChange={(e) => setInput(e.target.value)}
                        onKeyDown={onKeyDown}
                    />
                    <button className="btn btn-primary btn-sm" disabled={!alive || busy} onClick={() => run()}>
                        执行
                    </button>
                </div>
            </div>

            <div className="chips">
                {QUICK.map((c) => (
                    <button key={c} className="chip" disabled={!alive} onClick={() => run(c)}>
                        {c}
                    </button>
                ))}
            </div>

            <p className="console-tip">
                说明：Agent 用 <span className="mono">spawn('bash', ['-i'])</span> 起一个无 PTY 的交互 shell，
                因此 vim / top 这类需要终端的全屏程序无法使用（请用 <span className="mono">top -bn1</span> 这类一次性命令）。
                每条命令都会写进审计日志；危险命令请自行确认目标节点。
            </p>
        </>
    );
}
