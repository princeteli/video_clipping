import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import './style.css';

const api = async (url, opts) => {
  const r = await fetch(url, opts);
  const d = await r.json();
  if (!r.ok) throw new Error(d.error);
  return d;
};
const json = body => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const secs = t => t.split(':').reduce((a, n) => a * 60 + Number(n), 0);

const toLocalInput = (d) => {
  const dt = d ? new Date(d) : new Date(Date.now() + 5 * 60 * 1000);
  const pad = n => String(n).padStart(2, '0');
  return `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}-${pad(dt.getDate())}T${pad(dt.getHours())}:${pad(dt.getMinutes())}`;
};

function Clip({ clip, draft, onDraft, msg, onUpload, onSchedule, onCancelSchedule, selected, onToggleSelect, accounts, selectedAccount, onUpdated, setMsg }) {
  const [schedAt, setSchedAt] = useState(() => (clip.scheduledAt ? toLocalInput(clip.scheduledAt) : toLocalInput()));

  useEffect(() => {
    if (clip.scheduledAt) setSchedAt(toLocalInput(clip.scheduledAt));
  }, [clip.scheduledAt]);

  useEffect(() => {
    if (clip.title) return;
    let cancelled = false;
    api(`/api/clips/${clip._id}/generate`, { method: 'POST' })
      .then(updated => {
        if (cancelled) return;
        onUpdated?.(updated);
      })
      .catch(e => { if (!cancelled) setMsg(clip._id, e.message); });
    return () => { cancelled = true; };
  }, [clip._id, clip.title]);

  const set = k => e => onDraft(clip._id, { ...draft, [k]: e.target.value });
  const isScheduled = clip.scheduleStatus === 'scheduled';
  const isSchedUploading = clip.scheduleStatus === 'uploading';
  const statusText = msg
    ?? (clip.youtubeId ? 'Uploaded'
      : isSchedUploading ? 'Uploading (Scheduled)…'
      : isScheduled ? `Scheduled: ${new Date(clip.scheduledAt).toLocaleString()}${clip.scheduleError ? ` (${clip.scheduleError})` : ''}`
      : clip.scheduleStatus === 'failed' ? `Schedule failed: ${clip.scheduleError}`
      : '');

  return <article className={selected ? 'selected' : ''}>
    <label className="clip-select">
      <input type="checkbox" checked={selected} onChange={() => onToggleSelect(clip._id)} /> Select
    </label>
    {clip.youtubeId
      ? <div className="yt-done">✅ Uploaded · <a href={`https://youtu.be/${clip.youtubeId}`} target="_blank" rel="noreferrer">Watch on YouTube</a></div>
      : <video src={`/clips/${clip.file}`} controls />}
    <input placeholder="Title" maxLength={100} value={draft.title} onChange={set('title')} />
    <textarea placeholder="Description" value={draft.description} onChange={set('description')} />
    {accounts.length > 1 && (
      <select value={draft.accountId || selectedAccount || accounts[0]?.id} onChange={set('accountId')}>
        {accounts.map(a => <option key={a.id} value={a.id}>{a.title}</option>)}
      </select>
    )}
    <select value={draft.privacy} onChange={set('privacy')}>
      <option>public</option><option>unlisted</option><option>private</option>
    </select>
    <button onClick={() => onUpload(clip)} disabled={!draft.title || statusText === 'Uploading…' || isSchedUploading}>Upload to YouTube</button>
    {!clip.youtubeId && (
      <div className="sched-row">
        <input type="datetime-local" value={schedAt} onChange={e => setSchedAt(e.target.value)} />
        {isScheduled
          ? <button type="button" className="cancel-btn" onClick={() => onCancelSchedule(clip)}>Cancel</button>
          : <button type="button" className="sched-btn" onClick={() => onSchedule(clip, schedAt)} disabled={!draft.title || !schedAt}>Schedule</button>}
      </div>
    )}
    <p>{statusText}</p>
  </article>;
}

function App() {
  const [video, setVideo] = useState(null);
  const [duration, setDuration] = useState(0);
  const [text, setText] = useState('0:00-0:30');
  const [every, setEvery] = useState(30);
  const [vertical, setVertical] = useState(true);
  const [clips, setClips] = useState([]);
  const [drafts, setDrafts] = useState({});
  const [msgs, setMsgs] = useState({});
  const [bulk, setBulk] = useState(null);
  const [selectedIds, setSelectedIds] = useState([]);
  const [clipProg, setClipProg] = useState(null);
  const [schedStart, setSchedStart] = useState(() => toLocalInput());
  const [schedMode, setSchedMode] = useState('daily');
  const [schedPerDay, setSchedPerDay] = useState(5);
  const [schedHours, setSchedHours] = useState(4);
  const [accounts, setAccounts] = useState([]);
  const [selectedAccount, setSelectedAccount] = useState('');
  const [status, setStatus] = useState('');
  const load = () => api('/api/clips').then(setClips).catch(e => setStatus(e.message));
  const loadAccounts = () => api('/api/youtube/accounts').then(list => {
    setAccounts(list);
    if (list.length && !selectedAccount) setSelectedAccount(list[0].id);
  }).catch(e => setStatus(`YouTube accounts load error: ${e.message}`));
  useEffect(() => { load(); loadAccounts(); }, []);

  useEffect(() => {
    const hasActive = clips.some(c => c.scheduleStatus === 'scheduled' || c.scheduleStatus === 'uploading');
    if (!hasActive) return;
    const t = setInterval(load, 15000);
    return () => clearInterval(t);
  }, [clips]);

  const getDraft = c => drafts[c._id] || {
    title: c.title || '',
    description: c.description || '',
    privacy: 'public',
    accountId: '',
  };
  const setDraft = (id, next) => setDrafts(prev => ({ ...prev, [id]: next }));
  const setClipMsg = (id, m) => setMsgs(prev => ({ ...prev, [id]: m }));

  const uploadOne = async (c) => {
    const d = getDraft(c);
    setClipMsg(c._id, 'Uploading…');
    try {
      const updated = await api(`/api/youtube/${c._id}`, json({
        ...d,
        accountId: d.accountId || selectedAccount || accounts[0]?.id,
      }));
      setClips(prev => prev.map(x => (x._id === c._id ? updated : x)));
      setClipMsg(c._id, 'Uploaded');
      return true;
    } catch (e) {
      setClipMsg(c._id, e.message);
      return false;
    }
  };

  const scheduleOne = async (c, scheduledAt) => {
    const d = getDraft(c);
    try {
      const updated = await api(`/api/clips/${c._id}/schedule`, json({
        ...d,
        accountId: d.accountId || selectedAccount || accounts[0]?.id,
        scheduledAt: new Date(scheduledAt).toISOString(),
      }));
      setClips(prev => prev.map(x => (x._id === c._id ? updated : x)));
      setClipMsg(c._id, null);
    } catch (e) { setClipMsg(c._id, e.message); }
  };

  const cancelSchedule = async (c) => {
    try {
      const updated = await api(`/api/clips/${c._id}/schedule`, { method: 'DELETE' });
      setClips(prev => prev.map(x => (x._id === c._id ? updated : x)));
      setClipMsg(c._id, null);
    } catch (e) { setClipMsg(c._id, e.message); }
  };

  const scheduleAll = async () => {
    if (!pendingClips.length) return;
    try {
      setStatus('Clips schedule ho rahi hain…');
      const items = pendingClips.map(c => {
        const d = getDraft(c);
        return {
          id: c._id,
          title: d.title,
          description: d.description,
          privacy: d.privacy,
          accountId: d.accountId || selectedAccount || accounts[0]?.id,
        };
      });
      const updatedList = await api('/api/clips/schedule-bulk', json({
        items,
        startAt: new Date(schedStart).toISOString(),
        mode: schedMode,
        perDay: schedPerDay,
        intervalHours: schedHours,
      }));
      const map = new Map(updatedList.map(u => [u._id, u]));
      setClips(prev => prev.map(x => map.get(x._id) || x));
      setStatus(`${updatedList.length} clips schedule ho gayi`);
    } catch (e) { setStatus(e.message); }
  };

  const toggleSelect = (id) => setSelectedIds(prev => (
    prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id]
  ));

  const deleteSelected = async () => {
    if (!selectedIds.length) return;
    try {
      await api('/api/clips/delete-bulk', json({ ids: selectedIds }));
      const removed = new Set(selectedIds);
      setClips(prev => prev.filter(c => !removed.has(c._id)));
      setSelectedIds([]);
      setStatus(`${removed.size} clips delete ho gayi`);
    } catch (e) { setStatus(e.message); }
  };

  const pendingClips = clips.filter(c => !c.youtubeId && getDraft(c).title.trim());

  const uploadAll = async () => {
    if (!pendingClips.length) return;
    let done = 0;
    let failed = 0;
    const total = pendingClips.length;
    setBulk({ total, done: 0, failed: 0, running: true });
    for (const c of pendingClips) {
      const ok = await uploadOne(c);
      if (ok) done++; else failed++;
      setBulk({ total, done, failed, running: true });
    }
    setBulk({ total, done, failed, running: false });
  };

  const auto = () => setText(Array.from({ length: Math.ceil(duration / every) },
    (_, i) => `${i * every}-${Math.min((i + 1) * every, Math.floor(duration))}`).join('\n'));

  const make = async () => {
    try {
      const ranges = text.trim().split('\n').filter(Boolean).map(l => {
        const [start, end] = l.split('-').map(secs);
        return { start, end };
      });
      if (!ranges.length) return setStatus('Clip times daalein');
      setClipProg({ total: ranges.length, done: 0 });
      setStatus('Video upload ho rahi hai…');
      const body = new FormData();
      body.append('video', video.file);
      const { id } = await api('/api/video', { method: 'POST', body });
      setStatus('Clips ban rahi hain…');
      for (let i = 0; i < ranges.length; i++) {
        const created = await api('/api/clip', json({
          id,
          ranges: [ranges[i]],
          vertical,
          keepInput: i < ranges.length - 1,
        }));
        setClips(prev => [...created, ...prev]);
        setClipProg({ total: ranges.length, done: i + 1 });
      }
      setClipProg(null);
      setStatus('Saari clips ready hain');
    } catch (e) {
      setClipProg(null);
      setStatus(e.message);
    }
  };

  return <main>
    <header>
      <h1>Clipper</h1>
      <div className="yt-conn">
        {accounts.length > 0 ? <>
          {accounts.length === 1
            ? <span className="yt-badge">{accounts[0].title}</span>
            : <select value={selectedAccount} onChange={e => setSelectedAccount(e.target.value)}>
                {accounts.map(a => <option key={a.id} value={a.id}>{a.title}</option>)}
              </select>}
          <a className="yt-add" href="/auth">+ Add Connection</a>
        </> : <a href="/auth">Connect YouTube</a>}
      </div>
    </header>
    <input type="file" accept="video/*" onChange={e => {
      const file = e.target.files[0];
      if (file) setVideo({ file, url: URL.createObjectURL(file) });
    }} />
    {video && <video src={video.url} controls onLoadedMetadata={e => setDuration(e.target.duration)} />}
    <label>Clip times (har line me start-end)
      <textarea rows={6} value={text} onChange={e => setText(e.target.value)} /></label>
    <div><input type="number" min="5" value={every} onChange={e => setEvery(Number(e.target.value))} />
      <button onClick={auto} disabled={!duration || every < 5}>Har itne second par split karo</button></div>
    <label><input type="checkbox" checked={vertical} onChange={e => setVertical(e.target.checked)} /> Vertical 9:16 (Shorts)</label>
    <button onClick={make} disabled={!video || !!clipProg}>
      {clipProg ? 'Clips ban rahi hain…' : 'Clips banao'}
    </button>
    {clipProg && (
      <div className="progress-wrap">
        <progress value={clipProg.done} max={clipProg.total} />
        <span>{clipProg.done} / {clipProg.total} clips bani · {clipProg.total - clipProg.done} baaki</span>
      </div>
    )}
    <p>{status}</p>
    {clips.length > 0 && (
      <div className="bulk-box">
        <div className="bulk-actions">
          <button onClick={uploadAll} disabled={!pendingClips.length || bulk?.running}>
            {bulk?.running ? 'Uploading All…' : `Upload All to YouTube (${pendingClips.length})`}
          </button>
          <button type="button" className="cancel-btn" onClick={deleteSelected} disabled={!selectedIds.length}>
            Delete Selected ({selectedIds.length})
          </button>
        </div>
        {bulk && (
          <div className="progress-wrap">
            <progress value={bulk.done + bulk.failed} max={bulk.total} />
            <span>
              {bulk.done} / {bulk.total} uploaded · {bulk.total - bulk.done - bulk.failed} baaki
              {bulk.failed ? ` · ${bulk.failed} failed` : ''}
            </span>
          </div>
        )}
        <div className="bulk-sched">
          <input type="datetime-local" value={schedStart} onChange={e => setSchedStart(e.target.value)} />
          <select value={schedMode} onChange={e => setSchedMode(e.target.value)}>
            <option value="daily">Daily limit (clips/day)</option>
            <option value="interval">Every X hours</option>
          </select>
          {schedMode === 'daily'
            ? <input type="number" min="1" max="50" value={schedPerDay} onChange={e => setSchedPerDay(Number(e.target.value))} title="Clips per day" />
            : <input type="number" min="1" max="168" value={schedHours} onChange={e => setSchedHours(Number(e.target.value))} title="Hours between uploads" />}
          <button type="button" className="sched-btn" onClick={scheduleAll} disabled={!pendingClips.length}>
            Schedule All ({pendingClips.length})
          </button>
        </div>
      </div>
    )}
    <section>{clips.map(c => (
      <Clip
        key={c._id}
        clip={c}
        draft={getDraft(c)}
        onDraft={setDraft}
        msg={msgs[c._id]}
        setMsg={setClipMsg}
        onUpload={uploadOne}
        onSchedule={scheduleOne}
        onCancelSchedule={cancelSchedule}
        selected={selectedIds.includes(c._id)}
        onToggleSelect={toggleSelect}
        accounts={accounts}
        selectedAccount={selectedAccount}
        onUpdated={u => {
          setClips(prev => prev.map(x => (x._id === u._id ? u : x)));
          setDrafts(prev => ({
            ...prev,
            [u._id]: { ...getDraft(u), title: u.title || '', description: u.description || '' },
          }));
        }}
      />
    ))}</section>
  </main>;
}
createRoot(document.getElementById('root')).render(<App />);
