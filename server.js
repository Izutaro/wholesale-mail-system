const express = require('express');
const Datastore = require('nedb-promises');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;

// DB初期化（ファイルに永続化）
const companies = Datastore.create({ filename: 'data/companies.db', autoload: true });
const mailLogs  = Datastore.create({ filename: 'data/maillogs.db',  autoload: true });

companies.ensureIndex({ fieldName: 'company_name' });
mailLogs.ensureIndex({ fieldName: 'company_id' });

app.use(express.json({ limit: '10mb' }));
app.use(express.text({ type: 'text/csv', limit: '10mb' }));
app.use(express.static(path.join(__dirname, 'public')));

const now = () => new Date().toLocaleString('ja-JP');

// ===== 会社API =====

// 一覧取得
app.get('/api/companies', async (req, res) => {
  try {
    const { genre, reply, q } = req.query;
    const query = {};
    if (genre) query.genre = genre;
    if (reply === '1') query.has_reply = true;
    if (reply === '0') query.has_reply = false;
    if (q) query.$or = [
      { company_name: new RegExp(q, 'i') },
      { address: new RegExp(q, 'i') },
      { email: new RegExp(q, 'i') }
    ];

    const rows = await companies.find(query).sort({ updated_at: -1 });

    // メールログ集計を付加
    const result = await Promise.all(rows.map(async r => {
      const logs = await mailLogs.find({ company_id: r._id }).sort({ round: -1 });
      return {
        ...r,
        id: r._id,
        mail_count: logs.length,
        last_round: logs.length > 0 ? logs[0].round : null,
        last_sent: logs.length > 0 ? logs[0].sent_at : null,
      };
    }));

    res.json(result);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// 1件取得
app.get('/api/companies/:id', async (req, res) => {
  try {
    const c = await companies.findOne({ _id: req.params.id });
    if (!c) return res.status(404).json({ error: 'Not found' });
    const logs = await mailLogs.find({ company_id: req.params.id }).sort({ round: 1 });
    res.json({ ...c, id: c._id, logs });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// 新規登録
app.post('/api/companies', async (req, res) => {
  try {
    const { company_name, address, phone, email, genre, memo } = req.body;
    if (!company_name) return res.status(400).json({ error: '会社名は必須です' });
    const doc = await companies.insert({
      company_name, address: address||'', phone: phone||'', email: email||'',
      genre: genre||null, memo: memo||'', has_reply: false,
      created_at: now(), updated_at: now()
    });
    res.json({ id: doc._id });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// 更新
app.put('/api/companies/:id', async (req, res) => {
  try {
    const { company_name, address, phone, email, genre, memo, has_reply } = req.body;
    await companies.update({ _id: req.params.id }, {
      $set: { company_name, address, phone, email, genre, memo,
        has_reply: has_reply === '1' || has_reply === true || has_reply === 1,
        updated_at: now() }
    });
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// 削除
app.delete('/api/companies/:id', async (req, res) => {
  try {
    await companies.remove({ _id: req.params.id });
    await mailLogs.remove({ company_id: req.params.id }, { multi: true });
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// 返信フラグ切り替え
app.patch('/api/companies/:id/reply', async (req, res) => {
  try {
    const c = await companies.findOne({ _id: req.params.id });
    if (!c) return res.status(404).json({ error: 'Not found' });
    const newVal = !c.has_reply;
    await companies.update({ _id: req.params.id }, { $set: { has_reply: newVal, updated_at: now() } });
    res.json({ has_reply: newVal });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ===== メールログAPI =====
app.post('/api/companies/:id/logs', async (req, res) => {
  try {
    const { round, subject, body } = req.body;
    const existing = await mailLogs.findOne({ company_id: req.params.id, round: Number(round) });
    if (existing) {
      await mailLogs.update({ _id: existing._id }, { $set: { subject, body, sent_at: now() } });
    } else {
      await mailLogs.insert({ company_id: req.params.id, round: Number(round), subject, body, sent_at: now() });
    }
    await companies.update({ _id: req.params.id }, { $set: { updated_at: now() } });
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/logs/:id', async (req, res) => {
  try {
    await mailLogs.remove({ _id: req.params.id });
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ===== CSV一括インポート =====
app.post('/api/import', async (req, res) => {
  try {
    const text = typeof req.body === 'string' ? req.body : req.body.toString();
    const lines = text.split('\n').map(l => l.trim()).filter(l => l);
    if (lines.length < 2) return res.status(400).json({ error: 'データがありません' });

    const parseCSVLine = (line) => {
      const result = [];
      let cur = '', inQ = false;
      for (const ch of line) {
        if (ch === '"') { inQ = !inQ; }
        else if (ch === ',' && !inQ) { result.push(cur.trim()); cur = ''; }
        else { cur += ch; }
      }
      result.push(cur.trim());
      return result;
    };

    const headers = parseCSVLine(lines[0]).map(h => h.replace(/"/g,'').toLowerCase());
    const fi = (keywords) => headers.findIndex(h => keywords.some(k => h.includes(k)));
    const idx = {
      name:    fi(['会社','company','名前','name']),
      address: fi(['住所','address']),
      phone:   fi(['電話','phone','tel']),
      email:   fi(['mail','メール','email']),
      genre:   fi(['ジャンル','genre','種別','category']),
    };

    const validGenres = ['アパレル', '美容品', '雑貨', '健康食品'];
    let count = 0;
    for (const line of lines.slice(1)) {
      const cols = parseCSVLine(line).map(c => c.replace(/"/g,''));
      const name = idx.name >= 0 ? cols[idx.name] : cols[0];
      if (!name) continue;
      const genreRaw = idx.genre >= 0 ? cols[idx.genre] : '';
      const genre = validGenres.includes(genreRaw) ? genreRaw : null;
      await companies.insert({
        company_name: name,
        address:  idx.address >= 0 ? cols[idx.address]||'' : '',
        phone:    idx.phone   >= 0 ? cols[idx.phone]||''   : '',
        email:    idx.email   >= 0 ? cols[idx.email]||''   : '',
        genre, memo: '', has_reply: false,
        created_at: now(), updated_at: now()
      });
      count++;
    }
    res.json({ ok: true, count });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ===== 統計API =====
app.get('/api/stats', async (req, res) => {
  try {
    const total   = await companies.count({});
    const replied = await companies.count({ has_reply: true });
    const mailed  = (await mailLogs.find({})).map(l => l.company_id);
    const uniqueMailed = new Set(mailed).size;
    const allGenres = await companies.find({ genre: { $ne: null } });
    const genreMap = {};
    for (const c of allGenres) {
      if (c.genre) genreMap[c.genre] = (genreMap[c.genre] || 0) + 1;
    }
    res.json({ total, replied, mailed: uniqueMailed, genres: Object.entries(genreMap).map(([g,n]) => ({ genre: g, n })) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// データフォルダ作成
const fs = require('fs');
if (!fs.existsSync('data')) fs.mkdirSync('data');

app.listen(PORT, () => {
  console.log(`\n✅ 卸営業メール管理システム 起動完了！`);
  console.log(`👉 ブラウザで開く: http://localhost:${PORT}\n`);
});
