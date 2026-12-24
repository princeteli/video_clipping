import express from 'express';
import multer from 'multer';
import mongoose from 'mongoose';
import ffmpeg from 'ffmpeg-static';
import { google } from 'googleapis';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import path from 'node:path';
import { getFallbackMeta } from './fallbackMeta.js';

const run = promisify(execFile);
fs.mkdirSync('uploads', { recursive: true });
fs.mkdirSync('clips', { recursive: true });
await mongoose.connect(process.env.MONGO_URI);
const Clip = mongoose.model('Clip', {
  file: String,
  start: Number,
  end: Number,
  youtubeId: String,
  uploadedAt: Date,
  title: String,
  description: String,
  privacy: { type: String, default: 'public' },
  accountId: String,
  scheduledAt: Date,
  scheduleStatus: { type: String, default: 'idle' },
  scheduleError: String,
});
const Token = mongoose.model('Token', { channelId: String, title: String, data: Object });

const FRONTEND_URL = (process.env.FRONTEND_URL || '').replace(/\/+$/, '');

const createOAuth = (tokens) => {
  const client = new google.auth.OAuth2(
    process.env.GOOGLE_CLIENT_ID,
    process.env.GOOGLE_CLIENT_SECRET,
    process.env.GOOGLE_REDIRECT_URI || (FRONTEND_URL ? `${FRONTEND_URL}/auth/callback` : 'http://localhost:5000/auth/callback')
  );
  if (tokens) client.setCredentials(tokens);
  return client;
};

const getChannelInfo = async (tokens) => {
  try {
    const auth = createOAuth(tokens);
    const { data } = await google.youtube({ version: 'v3', auth }).channels.list({
      part: ['snippet'],
      mine: true,
    });
    const ch = data.items?.[0];
    return ch ? { channelId: ch.id, title: ch.snippet.title } : null;
  } catch {
    return null;
  }
};

const publicDir = fs.existsSync(path.resolve('public'))
  ? path.resolve('public')
  : fs.existsSync(path.resolve('../client/dist'))
    ? path.resolve('../client/dist')
    : null;

const app = express();
app.use(express.json());
app.use('/clips', express.static('clips'));
if (publicDir) app.use(express.static(publicDir));
const upload = multer({ dest: 'uploads/' });

const generateMetadata = async (file) => {
  const key = process.env.GEMINI_API_KEY;
  if (!key) return getFallbackMeta();
  const filePath = path.join('clips', path.basename(file));
  if (fs.statSync(filePath).size > 15 * 1024 * 1024) {
    return getFallbackMeta();
  }
  const base64 = fs.readFileSync(filePath).toString('base64');
  const r = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent?key=${key}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{
          parts: [
            { inline_data: { mime_type: 'video/mp4', data: base64 } },
            { text: 'Watch this video clip carefully and write a catchy, viral YouTube title (max 90 characters) and an engaging YouTube description with 3-5 relevant hashtags. Return JSON with keys "title" and "description".' },
          ],
        }],
        generationConfig: { responseMimeType: 'application/json' },
      }),
    }
  );
  const resData = await r.json();
  if (!r.ok) throw new Error(resData.error?.message || 'Gemini API error');
  const raw = resData.candidates?.[0]?.content?.parts?.[0]?.text || '{}';
  const parsed = JSON.parse(raw);
  return {
    title: String(parsed.title || '').slice(0, 100),
    description: String(parsed.description || ''),
  };
};

app.post('/api/video', upload.single('video'), (req, res) => res.json({ id: req.file.filename }));

app.post('/api/clip', async (req, res) => {
  const { id, ranges, vertical, keepInput } = req.body;
  const input = path.join('uploads', path.basename(id));
  const out = [];
  for (const [i, { start, end }] of ranges.entries()) {
    if (!(start >= 0 && end > start)) return res.status(400).json({ error: 'Start/end time galat hai' });
    const file = `${Date.now()}-${i}.mp4`;
    const vf = vertical ? ['-vf', "crop='min(iw,ih*9/16)':ih,scale=720:1280,setsar=1"] : [];
    await run(ffmpeg, ['-loglevel', 'error', '-ss', String(start), '-i', input, '-t', String(end - start), ...vf,
      '-threads', '1', '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'aac', `clips/${file}`], { maxBuffer: 10 * 1024 * 1024 });
    let meta = {};
    if (process.env.GEMINI_API_KEY) {
      try { meta = await generateMetadata(file); } catch {}
    }
    out.push(await Clip.create({ file, start, end, ...meta }));
  }
  if (!keepInput) fs.unlink(input, () => {});
  res.json(out);
});

app.post('/api/clips/:id/generate', async (req, res) => {
  const clip = await Clip.findById(req.params.id);
  if (!clip) return res.status(404).json({ error: 'Clip nahi mila' });
  const meta = await generateMetadata(clip.file);
  clip.title = meta.title;
  clip.description = meta.description;
  await clip.save();
  res.json(clip);
});

const cleanupUploadedClips = async () => {
  const cutoff = new Date(Date.now() - 3600 * 1000);
  await Clip.updateMany(
    { youtubeId: { $nin: [null, ''] }, uploadedAt: null },
    { $set: { uploadedAt: new Date() } }
  );
  const expired = await Clip.find({
    youtubeId: { $nin: [null, ''] },
    uploadedAt: { $lte: cutoff },
  });
  for (const c of expired) {
    if (c.file) fs.unlink(path.join('clips', path.basename(c.file)), () => {});
  }
  if (expired.length) {
    await Clip.deleteMany({ _id: { $in: expired.map(c => c._id) } });
  }
};

app.get('/api/clips', async (req, res) => {
  await cleanupUploadedClips();
  res.json(await Clip.find().sort({ _id: -1 }));
});

app.get('/auth', (req, res) => res.redirect(createOAuth().generateAuthUrl({
  access_type: 'offline', prompt: 'consent',
  scope: [
    'https://www.googleapis.com/auth/youtube.upload',
    'https://www.googleapis.com/auth/youtube.readonly',
  ] })));

app.get('/auth/callback', async (req, res) => {
  const oauth = createOAuth();
  const { tokens } = await oauth.getToken(req.query.code);
  const info = await getChannelInfo(tokens);
  if (info?.channelId) {
    await Token.findOneAndUpdate(
      { channelId: info.channelId },
      { channelId: info.channelId, title: info.title, data: tokens },
      { upsert: true }
    );
  } else {
    await Token.create({ title: 'YouTube Connected', data: tokens });
  }
  res.redirect(FRONTEND_URL || process.env.CLIENT_URL || (publicDir ? '/' : 'http://localhost:5173'));
});

app.get('/api/youtube/accounts', async (req, res) => {
  const docs = await Token.find();
  const accounts = [];
  for (const doc of docs) {
    if (!doc.title && doc.data) {
      const info = await getChannelInfo(doc.data);
      if (info) {
        doc.channelId = info.channelId;
        doc.title = info.title;
        await doc.save();
      }
    }
    accounts.push({
      id: doc._id,
      channelId: doc.channelId || null,
      title: doc.title || 'YouTube Connected',
    });
  }
  res.json(accounts);
});

const uploadClipToYouTube = async (clip, { title, description, privacy, accountId }) => {
  const token = accountId ? await Token.findById(accountId) : await Token.findOne();
  if (!token) throw new Error('YouTube account connected nahi hai');
  const auth = createOAuth(token.data);
  const { data } = await google.youtube({ version: 'v3', auth }).videos.insert({
    part: ['snippet', 'status'],
    requestBody: {
      snippet: { title, description },
      status: { privacyStatus: privacy || 'public', selfDeclaredMadeForKids: false },
    },
    media: { body: fs.createReadStream(`clips/${clip.file}`) },
  });
  clip.youtubeId = data.id;
  clip.uploadedAt = new Date();
  clip.title = title;
  clip.description = description;
  clip.privacy = privacy || 'public';
  if (accountId) clip.accountId = accountId;
  clip.scheduledAt = null;
  clip.scheduleStatus = 'uploaded';
  clip.scheduleError = '';
  await clip.save();
  fs.unlink(path.join('clips', path.basename(clip.file)), () => {});
  return clip;
};

app.post('/api/youtube/:id', async (req, res) => {
  const clip = await Clip.findById(req.params.id);
  if (!clip) return res.status(404).json({ error: 'Clip nahi mila' });
  const updated = await uploadClipToYouTube(clip, req.body);
  res.json(updated);
});

app.post('/api/clips/:id/schedule', async (req, res) => {
  const clip = await Clip.findById(req.params.id);
  if (!clip) return res.status(404).json({ error: 'Clip nahi mila' });
  const { title, description, privacy, accountId, scheduledAt } = req.body;
  const date = new Date(scheduledAt);
  if (!title?.trim()) return res.status(400).json({ error: 'Title zaroori hai' });
  if (Number.isNaN(date.getTime())) return res.status(400).json({ error: 'Valid date/time select karein' });
  clip.title = title;
  clip.description = description || '';
  clip.privacy = privacy || 'public';
  clip.accountId = accountId || '';
  clip.scheduledAt = date;
  clip.scheduleStatus = 'scheduled';
  clip.scheduleError = '';
  await clip.save();
  res.json(clip);
});

app.delete('/api/clips/:id/schedule', async (req, res) => {
  const clip = await Clip.findById(req.params.id);
  if (!clip) return res.status(404).json({ error: 'Clip nahi mila' });
  clip.scheduledAt = null;
  clip.scheduleStatus = 'idle';
  clip.scheduleError = '';
  await clip.save();
  res.json(clip);
});

app.post('/api/clips/delete-bulk', async (req, res) => {
  const { ids = [] } = req.body;
  if (!Array.isArray(ids) || !ids.length) return res.json({ deleted: [] });
  const docs = await Clip.find({ _id: { $in: ids } });
  for (const c of docs) {
    if (c.file) fs.unlink(path.join('clips', path.basename(c.file)), () => {});
  }
  await Clip.deleteMany({ _id: { $in: ids } });
  res.json({ deleted: ids });
});

app.post('/api/clips/schedule-bulk', async (req, res) => {
  const { items = [], startAt, mode = 'daily', perDay = 5, intervalHours = 4 } = req.body;
  const base = startAt ? new Date(startAt) : new Date();
  if (Number.isNaN(base.getTime())) return res.status(400).json({ error: 'Valid start time select karein' });
  const perDayNum = Math.max(1, Number(perDay) || 5);
  const intervalMs = Math.max(1, Number(intervalHours) || 4) * 3600 * 1000;

  const updated = [];
  for (const [idx, item] of items.entries()) {
    const clip = await Clip.findById(item.id);
    if (!clip || clip.youtubeId || !item.title?.trim()) continue;
    let at;
    if (mode === 'interval') {
      at = new Date(base.getTime() + idx * intervalMs);
    } else {
      const dayOffset = Math.floor(idx / perDayNum);
      const slotInDay = idx % perDayNum;
      at = new Date(base.getTime() + dayOffset * 24 * 3600 * 1000 + slotInDay * 2 * 60 * 1000);
    }
    clip.title = item.title;
    clip.description = item.description || '';
    clip.privacy = item.privacy || 'public';
    clip.accountId = item.accountId || '';
    clip.scheduledAt = at;
    clip.scheduleStatus = 'scheduled';
    clip.scheduleError = '';
    await clip.save();
    updated.push(clip);
  }
  res.json(updated);
});

let schedulerBusy = false;
setInterval(async () => {
  if (schedulerBusy) return;
  schedulerBusy = true;
  try {
    await cleanupUploadedClips();
    const due = await Clip.findOne({
      scheduleStatus: 'scheduled',
      youtubeId: { $in: [null, ''] },
      scheduledAt: { $lte: new Date() },
    }).sort({ scheduledAt: 1 });
    if (!due) return;

    due.scheduleStatus = 'uploading';
    await due.save();
    try {
      await uploadClipToYouTube(due, {
        title: due.title,
        description: due.description,
        privacy: due.privacy,
        accountId: due.accountId,
      });
      console.log(`Scheduled upload done: ${due._id}`);
    } catch (err) {
      const msg = err?.message || 'Upload failed';
      if (/quota/i.test(msg)) {
        due.scheduledAt = new Date(Date.now() + 24 * 3600 * 1000);
        due.scheduleStatus = 'scheduled';
        due.scheduleError = 'Quota exceeded — auto-rescheduled +24h';
      } else {
        due.scheduleStatus = 'failed';
        due.scheduleError = msg;
      }
      await due.save();
    }
  } catch (e) {
    console.error('Scheduler error:', e.message);
  } finally {
    schedulerBusy = false;
  }
}, 30000);

app.get('/api/health', (req, res) => res.json({ ok: true, time: new Date().toISOString() }));

const PORT = process.env.PORT || 5000;
if (publicDir) {
  app.get('/{*splat}', (req, res) => res.sendFile(path.join(publicDir, 'index.html')));
}
app.use((err, req, res, next) => res.status(500).json({ error: err.message }));
app.listen(PORT, () => console.log(`Server: http://localhost:${PORT}`));

if (FRONTEND_URL && /^https?:\/\//i.test(FRONTEND_URL)) {
  setInterval(() => {
    fetch(`${FRONTEND_URL}/api/health`)
      .then(r => console.log(`Keep-alive ping: ${r.status}`))
      .catch(e => console.error('Keep-alive ping failed:', e.message));
  }, 10 * 60 * 1000);
}
