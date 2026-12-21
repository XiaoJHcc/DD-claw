import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Db } from './db.js';
import { UndoStore } from './undo.js';

test('内容审计跨重启保留，两段独立更新不覆盖彼此', (t) => {
  let db: Db;
  const dir = tmpdir_(t, () => db.close());
  const path = join(dir, 'audit.db');
  db = new Db(path);
  db.recordContentAudit('post', 'twitter:9001', 'analysis', { status: 'done', categories: [], results: [] });
  db.recordContentAudit('post', 'twitter:9001', 'push', { status: 'failed', reason: 'timeout', rules: [], channels: [] });
  db.close();
  db = new Db(path);
  const audit = db.getContentAudit('post', 'twitter:9001')!;
  assert.equal(audit.analysis!.status, 'done');
  assert.equal(audit.push!.reason, 'timeout');
  assert.equal(db.getContentAudit('live', 'twitter:9001'), null);
});

/** 临时目录；afterClose 先跑（关连接）再删目录，避免 Windows 文件锁 EBUSY */
function tmpdir_(t: import('node:test').TestContext, afterClose: () => void): string {
  const dir = mkdtempSync(join(tmpdir(), 'ddclaw-'));
  t.after(() => {
    afterClose();
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

/** 手工建一个「旧 schema」库：room_state / streamers / follows 均不含后加的展示列 */
function makeOldDb(path: string): void {
  const raw = new Database(path);
  raw.exec(`
    CREATE TABLE room_state (
      uid TEXT PRIMARY KEY, room_id TEXT NOT NULL, is_live INTEGER NOT NULL,
      live_time INTEGER NOT NULL, title TEXT, updated_at INTEGER NOT NULL
    );
    CREATE TABLE streamers (
      uid TEXT PRIMARY KEY, uname TEXT NOT NULL DEFAULT '', alias TEXT,
      room_id TEXT, weibo_uid TEXT,
      watch INTEGER NOT NULL DEFAULT 1, analyze INTEGER NOT NULL DEFAULT 0,
      notify INTEGER NOT NULL DEFAULT 1, profile_note TEXT,
      source TEXT NOT NULL DEFAULT 'manual' CHECK(source IN ('follows','manual')),
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
    CREATE TABLE follows (
      uid TEXT PRIMARY KEY, uname TEXT NOT NULL DEFAULT '',
      first_seen INTEGER NOT NULL, last_seen INTEGER NOT NULL,
      is_followed INTEGER NOT NULL DEFAULT 1
    );
    INSERT INTO room_state VALUES ('1', '80397', 1, 1785310737, '旧标题', 1800000000);
    INSERT INTO streamers (uid, uname, source, created_at, updated_at)
      VALUES ('1', '旧主播', 'manual', 1800000000, 1800000000);
    INSERT INTO follows VALUES ('1', '旧关注', 1800000000, 1800000000, 1);
  `);
  raw.close();
}

function columns(path: string, table: string): string[] {
  const raw = new Database(path, { readonly: true });
  const cols = (raw.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>)
    .map((c) => c.name);
  raw.close();
  return cols;
}

test('旧库迁移：新列补齐，旧数据原样保留', (t) => {
  let db: Db | undefined;
  const path = join(tmpdir_(t, () => db?.close()), 'old.db');
  makeOldDb(path);

  db = new Db(path);

  for (const col of ['area_name', 'parent_area_name', 'keyframe', 'cover', 'online', 'last_live_at']) {
    assert.ok(columns(path, 'room_state').includes(col), `room_state 应补列 ${col}`);
  }
  for (const col of ['face', 'watch', 'notify', 'weibo_nick']) {
    assert.ok(columns(path, 'streamers').includes(col), `streamers 应补列 ${col}`);
  }
  assert.ok(columns(path, 'follows').includes('face'), 'follows 应补列 face');

  // 旧数据还在，新列读出为缺省值
  const state = db.loadRoomStates().get('1');
  assert.equal(state?.title, '旧标题');
  assert.equal(state?.isLive, true);
  assert.equal(state?.areaName, '');
  assert.equal(state?.online, 0);
  const st = db.getStreamer('1')!;
  assert.equal(st.uname, '旧主播');
  assert.equal(st.face, null);
  assert.equal(st.watch, true);
  assert.equal(st.notify, true);
  assert.equal(st.weiboNick, null);
  assert.equal(db.listFollows().find((f) => f.uid === '1')?.uname, '旧关注');
});

test('全新库直接建出 v2 push_rules + categories + verdicts（身份键版）', (t) => {
  let db: Db | undefined;
  const path = join(tmpdir_(t, () => db?.close()), 'new.db');
  db = new Db(path);
  for (const table of ['categories', 'verdicts', 'push_rules']) {
    const cols = columns(path, table);
    assert.ok(cols.length > 0, `${table} 表应存在`);
  }
  assert.ok(!columns(path, 'push_rules').includes('uid'), '新库 push_rules 无 uid 列');
  const vcols = columns(path, 'verdicts');
  for (const col of ['subject_type', 'subject_id', 'rule_id', 'pass']) {
    assert.ok(vcols.includes(col), `verdicts 应有身份键列 ${col}`);
  }
  assert.ok(!vcols.includes('room_id') && !vcols.includes('live_time'), '新库 verdicts 无 room_id/live_time 列');
});

test('categories A.1 列迁移：旧表补 applies_to/post_types/require_quote/require_media，旧行读出缺省值', (t) => {
  let db: Db | undefined;
  const dir = tmpdir_(t, () => db?.close());
  const path = join(dir, 'old-cat.db');
  // 「旧 schema」categories：只有 keywords/areas 两组条件（A.1 之前的形状）
  {
    const raw = new Database(path);
    raw.exec(`
      CREATE TABLE categories (
        id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, llm_prompt TEXT,
        keywords TEXT NOT NULL DEFAULT '[]', areas TEXT NOT NULL DEFAULT '[]',
        cond_mode TEXT NOT NULL DEFAULT 'and' CHECK(cond_mode IN ('and','or')),
        enabled INTEGER NOT NULL DEFAULT 1, sort INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      INSERT INTO categories (name, llm_prompt, keywords, areas, cond_mode, enabled, sort, created_at, updated_at)
        VALUES ('歌回', NULL, '["歌回"]', '[]', 'and', 1, 0, 1000, 1000);
    `);
    raw.close();
  }

  db = new Db(path);
  for (const col of ['applies_to', 'post_types', 'require_quote', 'require_media', 'is_primary', 'judge_mode', 'judge_conditions']) {
    assert.ok(columns(path, 'categories').includes(col), `categories 应补列 ${col}`);
  }
  const old = db.listCategories().find((c) => c.name === '歌回')!;
  assert.equal(old.appliesTo, 'live', '旧行默认直播分类');
  assert.equal(old.primary, false, '旧行默认不进主分类组');
  assert.equal(old.judgeMode, 'simple', '旧行默认简单模式（行为与升级前一致）');
  assert.deepEqual(old.judgeConditions, [], '旧行没有精确条件');
  assert.deepEqual(old.postTypes, []);
  assert.equal(old.requireQuote, false);
  assert.equal(old.requireMedia, false);
  assert.deepEqual(old.keywords, ['歌回'], '旧条件原样保留');

  // 新列可写可读（含图文分类的条件组）
  const id = db.upsertCategory({
    name: '转发抽奖', appliesTo: 'post', postTypes: ['original', 'retweet'],
    requireQuote: false, requireMedia: true, keywords: ['抽奖'], condMode: 'and', enabled: true,
    llmPrompt: null, areas: [],
  });
  const created = db.listCategories().find((c) => c.id === id)!;
  assert.equal(created.appliesTo, 'post');
  assert.deepEqual(created.postTypes, ['original', 'retweet']);
  assert.equal(created.requireMedia, true);
});

/** 手工建一个「旧身份键」的 verdicts 表：(room_id, live_time, category_id) 唯一 */
function makeOldVerdictsDb(path: string): void {
  const raw = new Database(path);
  raw.exec(`
    CREATE TABLE verdicts (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      room_id       TEXT    NOT NULL,
      live_time     INTEGER NOT NULL,
      uid           TEXT    NOT NULL,
      category_id   INTEGER NOT NULL,
      category_name TEXT    NOT NULL,
      source        TEXT    NOT NULL CHECK(source IN ('llm','rule')),
      confidence    REAL,
      evidence      TEXT    NOT NULL DEFAULT '',
      created_at    INTEGER NOT NULL,
      UNIQUE(room_id, live_time, category_id)
    );
    INSERT INTO verdicts (room_id, live_time, uid, category_id, category_name, source, confidence, evidence, created_at)
      VALUES ('80397', 1785310737, '1', 3, '歌回', 'llm', 0.9, '在唱歌', 1800000000),
             ('80397', 1785310737, '1', 4, '杂谈', 'rule', NULL, '关键词「杂谈」', 1800000001),
             ('80397', 99, '2', 3, '歌回', 'rule', NULL, '关键词「歌」', 1800000002);
  `);
  raw.close();
}

test('verdicts 身份键迁移：老行搬迁成 subject_type=live / subject_id=room_id:live_time，id 保留', (t) => {
  let db: Db | undefined;
  let raw: Database.Database | undefined;
  const path = join(tmpdir_(t, () => { db?.close(); raw?.close(); }), 'vmig.db');
  makeOldVerdictsDb(path);
  db = new Db(path);
  raw = new Database(path);

  const vcols = columns(path, 'verdicts');
  for (const col of ['subject_type', 'subject_id', 'rule_id', 'pass', 'effective']) {
    assert.ok(vcols.includes(col), `重建后应有 ${col}`);
  }
  assert.ok(!vcols.includes('room_id') && !vcols.includes('live_time'), '重建后无 room_id/live_time 列');

  const rows = raw.prepare('SELECT * FROM verdicts ORDER BY id').all() as Array<{
    id: number; subject_type: string; subject_id: string; uid: string;
    category_id: number; rule_id: number; category_name: string;
    source: string; pass: number; confidence: number | null; effective: number;
  }>;
  assert.equal(rows.length, 3, '三行老判定全部搬迁');
  assert.deepEqual(
    rows.map((r) => [r.id, r.subject_type, r.subject_id, r.category_id, r.rule_id, r.pass, r.effective]),
    [
      [1, 'live', '80397:1785310737', 3, 0, 1, 1],
      [2, 'live', '80397:1785310737', 4, 0, 1, 1],
      [3, 'live', '80397:99', 3, 0, 1, 1],
    ],
    'subject_id 拼 room_id:live_time；rule_id 取 0 哨兵、pass/effective 取 1；id 原样保留',
  );
  assert.equal(rows[0]!.confidence, 0.9);
  assert.equal(rows[1]!.confidence, null, 'rule 路径 NULL 置信度原样保留');

  assert.equal(db.listVerdicts('live', '80397:1785310737').length, 2);
  assert.equal(db.listVerdicts('live', '80397:99').length, 1);
  // 唯一键 = (主体, 分类, 规则, 来源)：同分类同来源重复插不进，换来源/规则另占一行
  db.insertVerdict({
    subjectType: 'live', subjectId: '80397:1785310737', uid: '1',
    categoryId: 3, ruleId: 0, categoryName: '歌回', source: 'llm', confidence: null,
    evidence: '重复', effective: false,
  });
  db.insertVerdict({
    subjectType: 'live', subjectId: '80397:1785310737', uid: '1',
    categoryId: 3, ruleId: 5, categoryName: '歌回', source: 'rule', confidence: null,
    evidence: '规则级', effective: false,
  });
  assert.equal(db.listVerdicts('live', '80397:1785310737').length, 3);
});

test('verdicts 身份键迁移：幂等重跑不搬两次；空老表 / 无老表也安全', (t) => {
  let db: Db | undefined;
  const path = join(tmpdir_(t, () => db?.close()), 'vmig2.db');
  makeOldVerdictsDb(path);
  db = new Db(path);
  db.close();
  db = new Db(path); // 幂等重跑：room_id 列已消失，跳过

  assert.equal(db.listVerdicts('live', '80397:1785310737').length, 2, '重跑不搬两次');
  assert.equal(db.listVerdicts('live', '80397:99').length, 1);

  // 空老表：重建后仍是空表，后续插入正常
  db.close();
  const raw = new Database(path);
  raw.exec(`DROP TABLE verdicts; CREATE TABLE verdicts (
    id INTEGER PRIMARY KEY AUTOINCREMENT, room_id TEXT NOT NULL, live_time INTEGER NOT NULL,
    uid TEXT NOT NULL, category_id INTEGER NOT NULL, category_name TEXT NOT NULL,
    source TEXT NOT NULL CHECK(source IN ('llm','rule')), confidence REAL,
    evidence TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL,
    UNIQUE(room_id, live_time, category_id))`);
  raw.close();
  db = new Db(path);
  assert.equal(db.listVerdicts('live', 'x:1').length, 0, '空老表迁移后仍为空');
  db.insertVerdict({
    subjectType: 'post', subjectId: 'twitter:1', uid: 'u',
    categoryId: 0, ruleId: 7, categoryName: '图文规则', source: 'decision', pass: false,
    confidence: 0.5, evidence: '决策模型判否', effective: true,
  });
  assert.equal(db.listVerdicts('post', 'twitter:1').length, 1, '迁移后新键插入正常');
});

/** 手工建一个「单档时代」的 verdicts 表：身份键已通用，但没有 effective 列、唯一键不含 source */
function makePreEffectiveVerdictsDb(path: string): void {
  const raw = new Database(path);
  raw.exec(`
    CREATE TABLE verdicts (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      subject_type  TEXT    NOT NULL CHECK(subject_type IN ('live','post')),
      subject_id    TEXT    NOT NULL,
      uid           TEXT    NOT NULL,
      category_id   INTEGER NOT NULL DEFAULT 0,
      rule_id       INTEGER NOT NULL DEFAULT 0,
      category_name TEXT    NOT NULL,
      source        TEXT    NOT NULL CHECK(source IN ('llm','rule','decision')),
      pass          INTEGER NOT NULL DEFAULT 1,
      confidence    REAL,
      evidence      TEXT    NOT NULL DEFAULT '',
      created_at    INTEGER NOT NULL,
      UNIQUE(subject_type, subject_id, category_id, rule_id)
    );
    INSERT INTO verdicts (subject_type, subject_id, uid, category_id, rule_id, category_name, source, pass, confidence, evidence, created_at)
      VALUES ('live', '80397:1785310737', '1', 3, 0, '歌回', 'llm', 1, NULL, '在唱歌', 1800000000),
             ('post', 'twitter:9001', 'u', 0, 4, '直播预告', 'rule', 0, NULL, '关键词未命中', 1800000001);
  `);
  raw.close();
}

test('verdicts 判据列迁移：老行 effective=1、唯一键加 source，重跑幂等', (t) => {
  let db: Db | undefined;
  let raw: Database.Database | undefined;
  const path = join(tmpdir_(t, () => { db?.close(); raw?.close(); }), 'vmig3.db');
  makePreEffectiveVerdictsDb(path);
  db = new Db(path);
  raw = new Database(path);

  const vcols = columns(path, 'verdicts');
  assert.ok(vcols.includes('effective'), '重建后应有 effective 列');
  const rows = raw.prepare('SELECT * FROM verdicts ORDER BY id').all() as Array<{
    id: number; subject_type: string; subject_id: string; category_name: string;
    source: string; pass: number; effective: number;
  }>;
  assert.deepEqual(
    rows.map((r) => [r.id, r.subject_type, r.subject_id, r.source, r.pass, r.effective]),
    [
      [1, 'live', '80397:1785310737', 'llm', 1, 1],
      [2, 'post', 'twitter:9001', 'rule', 0, 1],
    ],
    '老行全部补 effective=1（单档时代每行都是生效结论），pass/source/id 原样',
  );

  // 新唯一键：同分类同规则但不同来源可以并存（逐档落库）
  db.insertVerdict({
    subjectType: 'live', subjectId: '80397:1785310737', uid: '1',
    categoryId: 3, ruleId: 0, categoryName: '歌回', source: 'llm', confidence: null,
    evidence: '重复', effective: true,
  });
  db.insertVerdict({
    subjectType: 'live', subjectId: '80397:1785310737', uid: '1',
    categoryId: 3, ruleId: 0, categoryName: '歌回', source: 'rule', confidence: null,
    evidence: '确定性', effective: false,
  });
  assert.equal(db.listVerdicts('live', '80397:1785310737').length, 2);

  // 幂等重跑：effective 列已在 → 跳过重建，行数与内容不变
  db.close();
  db = new Db(path);
  assert.equal(db.listVerdicts('live', '80397:1785310737').length, 2, '重跑不搬两次');
  assert.equal(db.listVerdicts('post', 'twitter:9001')[0]!.effective, true);
});

test('primary_verdicts：新库建表、按来源去重、主分类行往返一致', (t) => {
  let db: Db | undefined;
  const path = join(tmpdir_(t, () => db?.close()), 'primary.db');
  db = new Db(path);
  assert.ok(columns(path, 'primary_verdicts').length > 0, 'primary_verdicts 表由 SCHEMA 建出');
  assert.deepEqual(db.listPrimaryVerdicts('live', 'r1:100'), [], '无记录 = 空数组');

  db.insertPrimaryVerdict({
    subjectType: 'live', subjectId: 'r1:100', uid: '1', categoryId: 7, name: '歌回',
    source: 'llm', distribution: null, evidence: '整场都在唱', effective: true,
  });
  db.insertPrimaryVerdict({
    subjectType: 'live', subjectId: 'r1:100', uid: '1', categoryId: 8, name: '游戏',
    source: 'llm', distribution: null, evidence: '重复判定不覆盖', effective: false,
  });
  db.insertPrimaryVerdict({
    subjectType: 'live', subjectId: 'r1:100', uid: '1', categoryId: 0, name: '其他',
    source: 'rule', distribution: { 歌回: 0.2, 其他: 0.8 }, evidence: '确定性回退', effective: false,
  });
  const rows = db.listPrimaryVerdicts('live', 'r1:100');
  assert.deepEqual(
    rows.map((r) => [r.source, r.categoryId, r.name, r.effective]),
    [['llm', 7, '歌回', true], ['rule', 0, '其他', false]],
    'UNIQUE(subject_type, subject_id, source) 去重',
  );
  assert.deepEqual(rows[1]!.distribution, { 歌回: 0.2, 其他: 0.8 }, '分布 JSON 往返');
  assert.deepEqual(db.listPrimaryVerdicts('post', 'r1:100'), [], '主体类型命名空间隔离');
});

test('saveRoomState / loadRoomStates 新字段往返一致', (t) => {
  let db: Db | undefined;
  const path = join(tmpdir_(t, () => db?.close()), 'old.db');
  makeOldDb(path);
  db = new Db(path);

  db.saveRoomState('1', {
    roomId: '80397', isLive: true, liveTime: 1_785_310_737, title: '新标题',
    areaName: '无畏契约', parentAreaName: '网游', keyframe: 'k.jpg',
    cover: 'c.jpg', online: 1234, face: '',
  });
  const s = db.loadRoomStates().get('1')!;
  assert.equal(s.areaName, '无畏契约');
  assert.equal(s.parentAreaName, '网游');
  assert.equal(s.keyframe, 'k.jpg');
  assert.equal(s.cover, 'c.jpg');
  assert.equal(s.online, 1234);
  assert.equal(s.title, '新标题', '旧行被更新而不是丢失');
});

test('last_live_at：在播时刷新，下播后保留（下播时长锚点）', async (t) => {
  let db: Db | undefined;
  let raw: Database.Database | undefined;
  const path = join(tmpdir_(t, () => { db?.close(); raw?.close(); }), 'old.db');
  makeOldDb(path);
  db = new Db(path);
  raw = new Database(path);
  const lastLiveAt = () =>
    (raw!.prepare('SELECT last_live_at FROM room_state WHERE uid = ?').get('1') as { last_live_at: number | null }).last_live_at;

  const base = {
    roomId: '80397', liveTime: 1_785_310_737, title: 't',
    areaName: '', parentAreaName: '', keyframe: '', cover: '', online: 0, face: '',
  };

  db.saveRoomState('1', { ...base, isLive: true });
  const t1 = lastLiveAt();
  assert.ok(t1 !== null && t1 > 0, '在播时写入当前时间');
  assert.equal(db.countLiveRooms(), 1);

  await new Promise((r) => setTimeout(r, 1100)); // 秒级时间戳，跨一秒才能区分
  db.saveRoomState('1', { ...base, isLive: true });
  const t2 = lastLiveAt();
  assert.ok(t2 !== null && t2 > t1!, '仍在播：last_live_at 刷新');

  db.saveRoomState('1', { ...base, isLive: false, liveTime: 0 });
  assert.equal(lastLiveAt(), t2, '下播后保留旧值');
  assert.equal(db.countLiveRooms(), 0);
});

test('countLiveRooms 统计在播房间数', (t) => {
  let db: Db | undefined;
  db = new Db(join(tmpdir_(t, () => db?.close()), 'new.db'));
  const base = {
    roomId: 'r', liveTime: 1, title: '', areaName: '', parentAreaName: '',
    keyframe: '', cover: '', online: 0, face: '',
  };
  assert.equal(db.countLiveRooms(), 0);
  db.saveRoomState('1', { ...base, isLive: true });
  db.saveRoomState('2', { ...base, isLive: false, liveTime: 0 });
  db.saveRoomState('3', { ...base, isLive: true });
  assert.equal(db.countLiveRooms(), 2);
});

// ---- 时间轴：live_sessions 新列 + live_segments + listTimeline ----

function session(over: Partial<Parameters<Db['recordSession']>[0]> = {}): Parameters<Db['recordSession']>[0] {
  return {
    roomId: 'r1', liveTime: 100, uid: '1', uname: '主播1', title: '打游戏',
    areaName: '网游', parentAreaName: '电子竞技', keyframe: 'k1.jpg', cover: 'c1.jpg',
    ...over,
  };
}

test('live_sessions 新列迁移幂等，live_segments / service_runs 建表', (t) => {
  let db: Db | undefined;
  const path = join(tmpdir_(t, () => db?.close()), 'tl.db');
  db = new Db(path);
  for (const col of ['last_seen', 'end_seen', 'closed_at', 'keyframe', 'cover']) {
    assert.ok(columns(path, 'live_sessions').includes(col), `live_sessions 应补列 ${col}`);
  }
  assert.ok(columns(path, 'live_segments').length > 0, 'live_segments 应存在');
  assert.ok(columns(path, 'service_runs').length > 0, 'service_runs 应存在');
  db.close();
  db = new Db(path);
  assert.ok(columns(path, 'live_segments').length > 0, '二次打开幂等不报错');
});

test('recordSession 写开场快照并插首段；重复 recordSession 不重复开段', (t) => {
  let db: Db | undefined;
  let raw: Database.Database | undefined;
  const path = join(tmpdir_(t, () => { db?.close(); raw?.close(); }), 'tl.db');
  db = new Db(path);
  raw = new Database(path);
  const segs = () => raw!
    .prepare('SELECT * FROM live_segments WHERE room_id = ? ORDER BY start_ts, id')
    .all('r1') as Array<{ title: string; end_ts: number | null }>;

  db.recordSession(session());
  const s = raw
    .prepare('SELECT keyframe, cover, last_seen FROM live_sessions WHERE room_id = ?')
    .get('r1') as { keyframe: string; cover: string; last_seen: number | null };
  assert.equal(s.keyframe, 'k1.jpg', '开场快照入库');
  assert.equal(s.cover, 'c1.jpg');
  assert.ok(s.last_seen !== null && s.last_seen > 0, 'recordSession 本身即一次在线观测');
  assert.equal(segs().length, 1, '首个 segment');
  assert.equal(segs()[0]!.title, '打游戏');
  assert.equal(segs()[0]!.end_ts, null, '首段开口（进行中）');

  db.recordSession(session({ keyframe: undefined, cover: undefined }));
  assert.equal(segs().length, 1, '冲突无操作不重复开段');
});

test('recordSession 首段从真实 liveTime 开始，不从观测时刻开始', (t) => {
  const db = new Db(':memory:');
  t.after(() => db.close());
  const liveTime = Math.floor(Date.now() / 1000) - 600;
  db.recordSession(session({ liveTime }));
  const seg = db.raw
    .prepare('SELECT start_ts FROM live_segments WHERE room_id = ? AND live_time = ?')
    .get('r1', liveTime) as { start_ts: number };
  assert.equal(seg.start_ts, liveTime, '首段起点 = 真实开播');
  const e = db.listTimeline(liveTime - 10, liveTime + 10)[0]!;
  assert.equal(e.startTs, liveTime);
});

test('touchLiveSessions：刷 last_seen；非空 keyframe 覆盖、空 keyframe 保留', (t) => {
  let db: Db | undefined;
  let raw: Database.Database | undefined;
  const path = join(tmpdir_(t, () => { db?.close(); raw?.close(); }), 'tl.db');
  db = new Db(path);
  raw = new Database(path);
  const row = () => raw!
    .prepare('SELECT last_seen, keyframe FROM live_sessions WHERE room_id = ?')
    .get('r1') as { last_seen: number | null; keyframe: string };

  db.recordSession(session());
  db.touchLiveSessions([{ roomId: 'r1', liveTime: 100, keyframe: 'k2.jpg' }]);
  assert.ok(row().last_seen !== null && row().last_seen! > 0, 'last_seen 刷新');
  assert.equal(row().keyframe, 'k2.jpg', '非空 keyframe 覆盖');

  db.touchLiveSessions([{ roomId: 'r1', liveTime: 100, keyframe: '' }]);
  assert.equal(row().keyframe, 'k2.jpg', '空 keyframe 不覆盖');
  db.touchLiveSessions([]);
});

test('endSession：关闭该房间最新一场（last_seen 取大、开口段收尾），未知房间无操作', (t) => {
  let db: Db | undefined;
  let raw: Database.Database | undefined;
  const path = join(tmpdir_(t, () => { db?.close(); raw?.close(); }), 'tl.db');
  db = new Db(path);
  raw = new Database(path);

  db.recordSession(session({ liveTime: 100 }));
  // 把第一场的时间回溯到小值，保证「最新一场」区分得开（recordSession 用秒级 now）
  raw.prepare('UPDATE live_sessions SET first_seen = 1000 WHERE live_time = 100').run();
  db.recordSession(session({ liveTime: 200, title: '第二场' }));

  db.endSession('r1', 9_999_999_999);
  const s100 = raw
    .prepare('SELECT last_seen, end_seen, closed_at FROM live_sessions WHERE live_time = 100')
    .get() as { last_seen: number | null; end_seen: number | null; closed_at: number | null };
  assert.equal(s100.closed_at, null, '旧场次不被误关');
  assert.equal(s100.end_seen, null);
  const s200 = raw
    .prepare('SELECT last_seen, end_seen, closed_at FROM live_sessions WHERE live_time = 200')
    .get() as { last_seen: number | null; end_seen: number | null; closed_at: number | null };
  assert.deepEqual([s200.last_seen, s200.end_seen, s200.closed_at],
    [9_999_999_999, 9_999_999_999, 9_999_999_999], '最新一场被关闭（观测下播）');
  const open = raw
    .prepare('SELECT COUNT(*) AS c FROM live_segments WHERE live_time = 200 AND end_ts IS NULL')
    .get() as { c: number };
  assert.equal(open.c, 0, '开口段已收尾');

  db.endSession('r1', 1);
  const again = raw.prepare('SELECT last_seen FROM live_sessions WHERE live_time = 200').get() as { last_seen: number };
  assert.equal(again.last_seen, 9_999_999_999, '已关闭场次不再被误关');

  db.endSession('no-such-room', 123); // 无场次房间：静默无操作
});

test('endSession 未观测下播：只封口不伪造 end_seen；同场 live_start 可恢复', (t) => {
  let db: Db | undefined;
  let raw: Database.Database | undefined;
  const path = join(tmpdir_(t, () => { db?.close(); raw?.close(); }), 'tl-restart.db');
  db = new Db(path);
  raw = new Database(path);

  db.recordSession(session({ liveTime: 300 }));
  raw.prepare('UPDATE live_sessions SET first_seen = 1000, last_seen = 5000 WHERE live_time = 300').run();
  raw.prepare('UPDATE live_segments SET start_ts = 1000 WHERE live_time = 300').run();

  // 停机后重启才发现下播：发现时刻 9999 不能成为下播时间
  db.endSession('r1', 9999, false);
  const closed = raw
    .prepare('SELECT last_seen, end_seen, closed_at FROM live_sessions WHERE live_time = 300')
    .get() as { last_seen: number | null; end_seen: number | null; closed_at: number | null };
  assert.deepEqual([closed.last_seen, closed.end_seen, closed.closed_at], [5000, null, 9999]);
  const openSeg = raw
    .prepare('SELECT COUNT(*) AS c FROM live_segments WHERE live_time = 300 AND end_ts IS NULL')
    .get() as { c: number };
  assert.equal(openSeg.c, 1, '未观测结束不关段（数据里没有伪下播时间）');

  // 同一场在重启后继续：恢复在播，开口段续上
  db.recordSession(session({ liveTime: 300, title: '续上' }));
  const resumed = raw
    .prepare('SELECT last_seen, end_seen, closed_at FROM live_sessions WHERE live_time = 300')
    .get() as { last_seen: number | null; end_seen: number | null; closed_at: number | null };
  assert.equal(resumed.closed_at, null, '同场恢复在播');
  assert.equal(resumed.end_seen, null);
  const segs1 = raw
    .prepare('SELECT COUNT(*) AS c FROM live_segments WHERE live_time = 300')
    .get() as { c: number };
  assert.equal(segs1.c, 1, '开口段续上，不重复开段');

  // 在线观测到下播：这次写入真实 end_seen，并收尾开口段
  const observedEnd = Math.floor(Date.now() / 1000) + 10;
  db.endSession('r1', observedEnd, true);
  const ended = raw
    .prepare('SELECT last_seen, end_seen, closed_at FROM live_sessions WHERE live_time = 300')
    .get() as { last_seen: number | null; end_seen: number | null; closed_at: number | null };
  assert.deepEqual([ended.last_seen, ended.end_seen, ended.closed_at],
    [observedEnd, observedEnd, observedEnd]);
  const openAfter = raw
    .prepare('SELECT COUNT(*) AS c FROM live_segments WHERE live_time = 300 AND end_ts IS NULL')
    .get() as { c: number };
  assert.equal(openAfter.c, 0);

  // 观测下播后同一 live_time 以不同标题再次出现：恢复在播并补开内容分段
  db.recordSession(session({ liveTime: 300, title: '再续' }));
  const reopened = raw
    .prepare('SELECT closed_at, end_seen FROM live_sessions WHERE live_time = 300')
    .get() as { closed_at: number | null; end_seen: number | null };
  assert.deepEqual([reopened.closed_at, reopened.end_seen], [null, null]);
  const segs2 = raw
    .prepare('SELECT COUNT(*) AS c FROM live_segments WHERE live_time = 300')
    .get() as { c: number };
  assert.equal(segs2.c, 2, '观测下播后的同场恢复补开一段');
});

test('同场恢复：标题分区不变接回原段，内容变化才开新段', (t) => {
  const db = new Db(':memory:');
  t.after(() => db.close());
  const segs = () => db.raw
    .prepare('SELECT title, area_name, end_ts FROM live_segments ORDER BY start_ts, id')
    .all() as Array<{ title: string; area_name: string; end_ts: number | null }>;
  const nowSec = Math.floor(Date.now() / 1000);

  db.recordSession(session({ liveTime: 300 }));
  db.endSession('r1', nowSec + 10);
  db.recordSession(session({ liveTime: 300 }));
  assert.equal(segs().length, 1, '同场同内容恢复不新增分段');
  assert.equal(segs()[0]!.end_ts, null, '原段重新开口');

  db.endSession('r1', nowSec + 20);
  db.recordSession(session({ liveTime: 300, title: '唱歌', areaName: '虚拟Singer', parentAreaName: '虚拟主播' }));
  assert.equal(segs().length, 2, '标题或分区变化开新段');

  db.endSession('r1', nowSec + 30);
  db.recordSession(session({ liveTime: 300, title: '唱歌', areaName: '虚拟Singer', parentAreaName: '虚拟主播' }));
  assert.equal(segs().length, 2, '变化后的同内容再次恢复仍接回原段');
});

test('同场同内容旧分段一次性归并，重复打开幂等', (t) => {
  let db: Db | undefined;
  const path = join(tmpdir_(t, () => db?.close()), 'tl-merge.db');
  db = new Db(path);
  db.recordSession(session({ liveTime: 300 }));
  db.raw.prepare('DELETE FROM live_segments').run();
  const insert = db.raw.prepare(
    `INSERT INTO live_segments
      (room_id, live_time, start_ts, end_ts, title, area_name, parent_area_name, keyframe, created_at)
     VALUES ('r1', 300, ?, ?, ?, ?, '电子竞技', NULL, 1)`,
  );
  insert.run(100, 200, '打游戏', '网游');
  insert.run(300, 400, '打游戏', '网游');
  insert.run(500, 600, '唱歌', '虚拟Singer');
  insert.run(700, 800, '唱歌', '虚拟Singer');
  insert.run(900, 950, '唱歌', '虚拟Singer');
  insert.run(1000, null, '唱歌', '网游');
  db.deleteSetting('migrated_continuous_live_segments_v1');
  db.close();

  db = new Db(path);
  const segs = db.raw
    .prepare('SELECT start_ts, end_ts, title, area_name FROM live_segments ORDER BY start_ts, id')
    .all();
  assert.deepEqual(segs, [
    { start_ts: 100, end_ts: 400, title: '打游戏', area_name: '网游' },
    { start_ts: 500, end_ts: 950, title: '唱歌', area_name: '虚拟Singer' },
    { start_ts: 1000, end_ts: null, title: '唱歌', area_name: '网游' },
  ]);
  db.close();
  db = new Db(path);
  assert.equal((db.raw.prepare('SELECT COUNT(*) AS n FROM live_segments').get() as { n: number }).n, 3, '二次打开不重复改写');
});

test('rotateSegment：关闭开口段并开新段；场次不存在则不动', (t) => {
  let db: Db | undefined;
  let raw: Database.Database | undefined;
  const path = join(tmpdir_(t, () => { db?.close(); raw?.close(); }), 'tl.db');
  db = new Db(path);
  raw = new Database(path);

  db.recordSession(session());
  db.rotateSegment('r1', 100, 5000, {
    title: '唱歌', areaName: '虚拟Singer', parentAreaName: '虚拟主播', keyframe: 'k2.jpg',
  });
  const segs = raw
    .prepare('SELECT * FROM live_segments WHERE room_id = ? ORDER BY id')
    .all('r1') as Array<{ start_ts: number; end_ts: number | null; title: string; keyframe: string | null }>;
  assert.equal(segs.length, 2);
  assert.equal(segs[0]!.end_ts, 5000, '旧段以 ts 收尾');
  assert.deepEqual(
    [segs[1]!.start_ts, segs[1]!.end_ts, segs[1]!.title, segs[1]!.keyframe],
    [5000, null, '唱歌', 'k2.jpg'],
    '新段从 ts 开始、开口',
  );

  db.rotateSegment('r1', 999, 6000, { title: 'x', areaName: '', parentAreaName: '' });
  const orphan = raw.prepare('SELECT COUNT(*) AS c FROM live_segments WHERE live_time = 999').get() as { c: number };
  assert.equal(orphan.c, 0, '场次不存在不开孤儿段');
});

test('listTimeline：场次 + 段 + verdicts + 主播信息归并；旧场次无段回退单段', (t) => {
  let db: Db | undefined;
  let raw: Database.Database | undefined;
  const path = join(tmpdir_(t, () => { db?.close(); raw?.close(); }), 'tl.db');
  db = new Db(path);
  raw = new Database(path);
  db.upsertStreamer({ uid: '1', uname: '主播1', alias: '阿梓', face: 'f.jpg' });

  // 新场次：两段 + 一条分类判定
  db.recordSession(session());
  // 真实开播 900 早于首次观测 1000：时间轴起点应回推到 900，首段跟着回推
  raw.prepare('UPDATE live_sessions SET live_time = 900, first_seen = 1000, last_seen = 9000 WHERE live_time = 100').run();
  raw.prepare('UPDATE live_segments SET live_time = 900, start_ts = 1000 WHERE live_time = 100').run();
  db.rotateSegment('r1', 900, 5000, { title: '唱歌', areaName: '虚拟Singer', parentAreaName: '虚拟主播' });
  // 生效属于的行才进时间线；未生效行与非 pass 行都不进
  db.insertVerdict({
    subjectType: 'live', subjectId: 'r1:900', uid: '1', categoryId: 1, ruleId: 0,
    categoryName: '歌回', source: 'llm', confidence: 0.9, evidence: '在唱歌', effective: true,
  });
  db.insertVerdict({
    subjectType: 'live', subjectId: 'r1:900', uid: '1', categoryId: 1, ruleId: 0,
    categoryName: '歌回', source: 'rule', confidence: null, evidence: '命中关键词「歌」', effective: false,
  });
  db.insertVerdict({
    subjectType: 'live', subjectId: 'r1:900', uid: '1', categoryId: 2, ruleId: 0,
    categoryName: '游戏', source: 'llm', confidence: 0.3, evidence: '不像游戏', pass: false, effective: true,
  });
  db.insertPrimaryVerdict({
    subjectType: 'live', subjectId: 'r1:900', uid: '1', categoryId: 1,
    name: '歌回', source: 'llm', distribution: null, evidence: '整场都在唱', effective: true,
  });
  // 旧场次：手工插入，无 segment（模拟 segments 表建立前归档的场次）
  raw.prepare(
    `INSERT INTO live_sessions (room_id, live_time, uid, uname, title, area_name, first_seen, notified_at, last_seen)
     VALUES ('r2', 2000, '2', '主播2', '旧场', '网游', 2000, NULL, 8000)`,
  ).run();
  // r1 在线观测到下播：end_seen 落库、开口段收尾（时间轴终点只认这个事实）
  db.endSession('r1', 9000);

  const entries = db.listTimeline(0, 2_000_000_000);
  assert.equal(entries.length, 2);
  const e1 = entries.find((e) => e.roomId === 'r1')!;
  assert.equal(e1.name, '阿梓', 'alias 优先于 uname');
  assert.equal(e1.face, 'f.jpg');
  assert.deepEqual([e1.startTs, e1.endTs], [900, 9000], '起点用真实开播 900，不是观测 1000');
  assert.deepEqual([e1.live, e1.lastLiveTs], [false, 9000], '观测下播：live=false，终点只认 end_seen');
  assert.deepEqual([e1.keyframe, e1.cover], ['k1.jpg', 'c1.jpg']);
  assert.deepEqual(
    e1.segments.map((s) => [s.startTs, s.endTs, s.title, s.areaName]),
    [[900, 5000, '打游戏', '网游'], [5000, 9000, '唱歌', '虚拟Singer']],
    '首段回推到真实开播；两段按 startTs 归并，开口段收在观测到的下播',
  );
  assert.deepEqual(
    e1.verdicts.map((v) => [v.categoryName, v.source, v.confidence]),
    [['歌回', 'llm', 0.9]],
    '只返回生效且属于的行（未生效的 rule 行与 pass=0 的 llm 行都不进）',
  );
  assert.deepEqual(e1.primary, { categoryName: '歌回', source: 'llm' }, '生效主分类随场次返回');
  const e2 = entries.find((e) => e.roomId === 'r2')!;
  assert.equal(e2.name, '主播2', '不在监听名单用 uname');
  assert.equal(e2.primary, null, '没有主分类行 = null');
  assert.deepEqual([e2.live, e2.lastLiveTs], [false, 8000], '旧场次保留原始终点，不算未知下播');
  assert.deepEqual(
    e2.segments,
    [{ startTs: 2000, endTs: 8000, title: '旧场', areaName: '网游', parentAreaName: '' }],
    '无段旧场次回退为单段 [first_seen, last_seen]',
  );

  assert.equal(db.listTimeline(10000, 20000).length, 0, '范围外不返回');
});

test('listTimeline 在播判定：last_seen 新鲜 = endTs null（在播）；无打点 legacy 场 = 零长终点', (t) => {
  let db: Db | undefined;
  let raw: Database.Database | undefined;
  const path = join(tmpdir_(t, () => { db?.close(); raw?.close(); }), 'tl-live.db');
  db = new Db(path);
  raw = new Database(path);
  const nowS = Math.floor(Date.now() / 1000);

  // 在播场：last_seen 刚打点 → endTs null，开口段保持开口
  raw.prepare(
    `INSERT INTO live_sessions (room_id, live_time, uid, uname, title, area_name, first_seen, notified_at, last_seen)
     VALUES ('rl', ?, '1', '主播1', '在播', '网游', ?, NULL, ?)`,
  ).run(nowS - 3600, nowS - 3600, nowS - 10);
  raw.prepare(
    `INSERT INTO live_segments (room_id, live_time, start_ts, end_ts, title, created_at)
     VALUES ('rl', ?, ?, NULL, '在播', 1)`,
  ).run(nowS - 3600, nowS - 3600);
  // legacy 场：last_seen NULL → endTs = first_seen（零长，前端不画）
  raw.prepare(
    `INSERT INTO live_sessions (room_id, live_time, uid, uname, title, area_name, first_seen, notified_at, last_seen)
     VALUES ('ro', ?, '2', '主播2', '旧场', '网游', ?, NULL, NULL)`,
  ).run(nowS - 7200, nowS - 7200);

  const entries = db.listTimeline(0, nowS + 100);
  const live = entries.find((e) => e.roomId === 'rl')!;
  assert.equal(live.live, true, 'last_seen 新鲜 = 在播');
  assert.equal(live.endTs, null, '在播没有下播时间');
  assert.equal(live.lastLiveTs, nowS - 10, '在播把 last_seen 作为最后一次在播观测');
  assert.equal(live.segments[0]!.endTs, null, '在播场开口段保持开口');
  const legacy = entries.find((e) => e.roomId === 'ro')!;
  assert.equal(legacy.live, false, '无打点 legacy 场不算在播');
  assert.equal(legacy.endTs, legacy.startTs, '无打点 legacy 场终点 = first_seen（零长）');
  assert.equal(legacy.lastLiveTs, null);
});

test('listTimeline：观测下播用 end_seen；停机未观测只收到最后一次在播观测，不写下播时间', (t) => {
  const db = new Db(':memory:');
  t.after(() => db.close());
  const raw = db.raw;
  // 停机期间结束：closed_at（发现时刻）9999 不能进时间轴，也没有下播时间可写；
  // 只把「最后一次确认在播」last_seen 5000 暴露给前端画散尾
  raw.prepare(
    `INSERT INTO live_sessions
       (room_id, live_time, uid, uname, title, area_name, first_seen, notified_at, last_seen, end_seen, closed_at)
     VALUES ('r1', 1100, '1', '主播1', '停机结束', '网游', 1100, NULL, 5000, NULL, 9999)`,
  ).run();
  raw.prepare(
    `INSERT INTO live_segments (room_id, live_time, start_ts, end_ts, title, created_at)
     VALUES ('r1', 1100, 1100, NULL, '停机结束', 1)`,
  ).run();
  // 在线观测到下播：终点 = end_seen 6000（即使 last_seen 更晚）
  raw.prepare(
    `INSERT INTO live_sessions
       (room_id, live_time, uid, uname, title, area_name, first_seen, notified_at, last_seen, end_seen, closed_at)
     VALUES ('r2', 2100, '2', '主播2', '观测结束', '网游', 2100, NULL, 7000, 6000, 7000)`,
  ).run();
  raw.prepare(
    `INSERT INTO live_segments (room_id, live_time, start_ts, end_ts, title, created_at)
     VALUES ('r2', 2100, 2100, NULL, '观测结束', 1)`,
  ).run();
  // 旧版观测下播（没有 end_seen 列，但 endSession 收尾了开口段）：不能整段变成未知
  raw.prepare(
    `INSERT INTO live_sessions
       (room_id, live_time, uid, uname, title, area_name, first_seen, notified_at, last_seen, end_seen, closed_at)
     VALUES ('r3', 3100, '3', '主播3', '旧版结束', '网游', 3100, NULL, 6200, NULL, 6200)`,
  ).run();
  raw.prepare(
    `INSERT INTO live_segments (room_id, live_time, start_ts, end_ts, title, created_at)
     VALUES ('r3', 3100, 3100, 6200, '旧版结束', 1)`,
  ).run();
  // room_state.last_live_at：旧版重启写坏 last_seen 之前的最后在播观测，可往早收口
  raw.prepare(
    `INSERT INTO room_state (uid, room_id, is_live, live_time, last_live_at, updated_at)
     VALUES ('1', 'r1', 0, 0, 4500, 9999), ('2', 'r2', 0, 0, 5500, 9999)`,
  ).run();

  const entries = db.listTimeline(1000, 10000);
  const r1 = entries.find((e) => e.roomId === 'r1')!;
  assert.deepEqual([r1.live, r1.endTs, r1.lastLiveTs], [false, null, 4500],
    '未观测下播：没有 endTs，lastLiveTs 收到 last_live_at，不取发现时刻');
  assert.equal(r1.segments[0]!.endTs, null, '未知下播的开口段保持开口（没有终点可收）');
  const r2 = entries.find((e) => e.roomId === 'r2')!;
  assert.deepEqual([r2.live, r2.endTs, r2.lastLiveTs], [false, 6000, 7000],
    '观测下播 = end_seen，优先于 last_live_at');
  assert.equal(r2.segments[0]!.endTs, 6000);
  const r3 = entries.find((e) => e.roomId === 'r3')!;
  assert.deepEqual([r3.live, r3.endTs, r3.lastLiveTs], [false, 6200, 6200],
    '旧版已收尾的开口段仍是观测下播，不能因缺 end_seen 退回未知');
  assert.equal(r3.segments[0]!.endTs, 6200);

  // 只许往早收口：last_live_at 晚于 last_seen 时不得把收口点向后延伸
  raw.prepare("UPDATE room_state SET last_live_at = 5500 WHERE uid = '1'").run();
  const r1b = db.listTimeline(1000, 10000).find((e) => e.roomId === 'r1')!;
  assert.deepEqual([r1b.endTs, r1b.lastLiveTs], [null, 5000]);
});

test('service_runs：启动/心跳/正常停机/崩溃补封/心跳断档与查询裁剪', (t) => {
  const db = new Db(':memory:');
  t.after(() => db.close());

  db.beginServiceRun(1000);
  db.heartbeatServiceRun(1030);
  db.heartbeatServiceRun(1060);
  assert.deepEqual(db.listServiceRuns(0, 5000, 1090),
    { online: [{ startTs: 1000, endTs: 1090 }], trackedFrom: 1000 },
    '心跳新鲜：在线到现在');
  assert.deepEqual(db.listServiceRuns(0, 5000, 1200),
    { online: [{ startTs: 1000, endTs: 1060 }], trackedFrom: 1000 },
    '心跳超过宽限：在线区间收在最后心跳');

  db.endServiceRun(1100);
  db.beginServiceRun(2000);
  db.heartbeatServiceRun(2030);
  assert.deepEqual(db.listServiceRuns(0, 5000, 2100).online,
    [{ startTs: 1000, endTs: 1100 }, { startTs: 2000, endTs: 2100 }],
    '正常停机封口 + 新 run');
  assert.deepEqual(db.listServiceRuns(1050, 2050, 2100).online,
    [{ startTs: 1050, endTs: 1100 }, { startTs: 2000, endTs: 2050 }],
    '按查询范围裁剪');

  // 崩溃：没有 endServiceRun，下次启动按最后心跳补封
  db.beginServiceRun(3000);
  const rows = db.raw
    .prepare('SELECT started_at, last_heartbeat_at, stopped_at, stop_kind FROM service_runs ORDER BY id')
    .all() as Array<{ started_at: number; last_heartbeat_at: number; stopped_at: number | null; stop_kind: string | null }>;
  assert.deepEqual(rows[1], {
    started_at: 2000, last_heartbeat_at: 2030, stopped_at: 2030, stop_kind: 'unclean',
  }, '遗留开口 run 以最后心跳封口');
  assert.deepEqual(rows[2], {
    started_at: 3000, last_heartbeat_at: 3000, stopped_at: null, stop_kind: null,
  });

  // 休眠 / 卡死：心跳断档超过宽限 = 这段服务不可用。下一次心跳把旧 run 收在最后心跳上，
  // 自己另开一条 run；断档区间没有任何 run 覆盖，时间轴据此画停机。
  db.heartbeatServiceRun(3030);
  db.heartbeatServiceRun(3060);
  db.heartbeatServiceRun(6000);
  assert.deepEqual(db.listServiceRuns(0, 7000, 6030).online,
    [
      { startTs: 1000, endTs: 1100 }, { startTs: 2000, endTs: 2030 },
      { startTs: 3000, endTs: 3060 }, { startTs: 6000, endTs: 6030 },
    ],
    '断档不在线：按最后心跳截断，恢复后的心跳另起一段');
  const stalled = db.raw
    .prepare("SELECT started_at, last_heartbeat_at, stopped_at, stop_kind FROM service_runs WHERE stop_kind = 'stalled'")
    .all();
  assert.deepEqual(stalled, [{
    started_at: 3000, last_heartbeat_at: 3060, stopped_at: 3060, stop_kind: 'stalled',
  }], '断档 run 以最后心跳封口并标 stalled');
  assert.deepEqual(db.listServiceRuns(0, 7000, 6060).online.at(-1),
    { startTs: 6000, endTs: 6060 }, '恢复后的心跳是新的开口 run');

  // 卡死很久后才收到停止信号：停机封口也不越过最后一次心跳
  db.endServiceRun(7000);
  assert.deepEqual(db.raw
    .prepare('SELECT stopped_at, stop_kind FROM service_runs ORDER BY id DESC LIMIT 1')
    .get(), { stopped_at: 6000, stop_kind: 'shutdown' }, '停机时刻不能把无心跳时段补成在线');
});

test('nearestSnapshot：取距 ts 最近一帧；无缓存 null', (t) => {
  const db = new Db(':memory:');
  t.after(() => db.close());

  assert.equal(db.nearestSnapshot('r1', 100, 5000), null, '空表 null');

  db.insertSnapshot({ roomId: 'r1', liveTime: 100, ts: 1000, path: '/kf/r1/100/1000.jpg', bytes: 10 });
  db.insertSnapshot({ roomId: 'r1', liveTime: 100, ts: 2000, path: '/kf/r1/100/2000.jpg', bytes: 10 });
  db.insertSnapshot({ roomId: 'r1', liveTime: 200, ts: 1500, path: '/kf/r1/200/1500.jpg', bytes: 10 }); // 另一场

  assert.equal(db.nearestSnapshot('r1', 100, 1100)!.path, '/kf/r1/100/1000.jpg', '靠近第一帧');
  assert.equal(db.nearestSnapshot('r1', 100, 1800)!.path, '/kf/r1/100/2000.jpg', '靠近第二帧');
  assert.equal(db.nearestSnapshot('r1', 200, 1400)!.path, '/kf/r1/200/1500.jpg', '按场次隔离');
  assert.equal(db.nearestSnapshot('rX', 100, 1100), null, '别的房间 null');
});

// ---- weibo_accounts：微博独立名单（含从 streamers.weibo_uid 的一次性数据搬家）----

const LEGACY_SCHEMA = `
  CREATE TABLE streamers (
    uid TEXT PRIMARY KEY, uname TEXT NOT NULL DEFAULT '', alias TEXT,
    room_id TEXT, weibo_uid TEXT, weibo_nick TEXT,
    watch INTEGER NOT NULL DEFAULT 1, analyze INTEGER NOT NULL DEFAULT 0,
    notify INTEGER NOT NULL DEFAULT 1, profile_note TEXT,
    source TEXT NOT NULL DEFAULT 'manual' CHECK(source IN ('follows','manual')),
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
  );
  CREATE TABLE posts (
    id INTEGER PRIMARY KEY AUTOINCREMENT, platform TEXT NOT NULL, uid TEXT NOT NULL,
    item_id TEXT NOT NULL, type TEXT NOT NULL, text TEXT, pics TEXT NOT NULL DEFAULT '[]',
    pub_ts INTEGER NOT NULL, url TEXT, raw TEXT, created_at INTEGER NOT NULL,
    UNIQUE(platform, item_id)
  );
`;

test('微博迁移：weibo_uid 种入独立名单 + 历史微博帖归属由 B站 uid 改写成微博 uid', (t) => {
  let db: Db | undefined;
  const path = join(tmpdir_(t, () => db?.close()), 'legacy-weibo.db');
  const raw = new Database(path);
  raw.exec(LEGACY_SCHEMA);
  raw.exec(`
    INSERT INTO streamers (uid, uname, weibo_uid, weibo_nick, watch, created_at, updated_at)
      VALUES ('1', '阿梓', '2203177060', '阿梓从小就很可爱', 1, 1800000000, 1800000000);
    INSERT INTO streamers (uid, uname, weibo_uid, watch, created_at, updated_at)
      VALUES ('2', '没微博的', NULL, 1, 1800000000, 1800000000);
    INSERT INTO streamers (uid, uname, weibo_uid, watch, created_at, updated_at)
      VALUES ('3', '停用的', '991122', 0, 1800000000, 1800000000);
    INSERT INTO posts (platform, uid, item_id, type, text, pics, pub_ts, url, raw, created_at)
      VALUES ('weibo', '1', '5001', 'mblog', '今晚九点直播！', '[]', 1789549200, 'u', NULL, 1800000000);
    INSERT INTO posts (platform, uid, item_id, type, text, pics, pub_ts, url, raw, created_at)
      VALUES ('bili_dynamic', '1', 'd1', 'DYNAMIC_TYPE_WORD', 'B站动态', '[]', 1789549100, 'u', NULL, 1800000000);
  `);
  raw.close();

  db = new Db(path);
  const accs = db.listWeiboAccounts();
  assert.equal(accs.length, 2, '两个绑了微博的主播各得一行');
  const a1 = accs.find((a) => a.uid === '2203177060')!;
  assert.equal(a1.nickname, '阿梓从小就很可爱');
  assert.equal(a1.biliUid, '1', '关联回原主播');
  assert.equal(a1.enabled, true, 'watch=1 → 启用');
  assert.equal(accs.find((a) => a.uid === '991122')!.enabled, false, 'watch=0 → 停用（不再抓）');

  // 历史微博帖的 uid 改写成微博 uid；B站动态纹丝不动
  assert.equal(db.listRecentPosts(['2203177060'], 5).get('2203177060')!.length, 1);
  const biliOnly = db.listRecentPosts(['1'], 5).get('1')!;
  assert.equal(biliOnly.length, 1, 'B站 uid 下只剩动态');
  assert.equal(biliOnly[0]!.platform, 'bili_dynamic');

  // 幂等：再开一次不重复种、不再改写（闸门 + UNIQUE(uid) 双保险）
  db.close();
  db = new Db(path);
  assert.equal(db.listWeiboAccounts().length, 2);
  assert.equal(db.listRecentPosts(['2203177060'], 5).get('2203177060')!.length, 1);
});

test('dropLiveRcmdPosts：开播动态（LIVE_RCMD）一次性清理，其余动态不动，幂等', (t) => {
  let db: Db | undefined;
  const path = join(tmpdir_(t, () => db?.close()), 'live-rcmd.db');
  db = new Db(path);
  db.insertPosts([
    { platform: 'bili_dynamic', uid: '1', itemId: 'r1', type: 'DYNAMIC_TYPE_LIVE_RCMD', text: '开播', pics: [], pubTs: 100, url: null, raw: null },
    { platform: 'bili_dynamic', uid: '1', itemId: 'r2', type: 'DYNAMIC_TYPE_LIVE_RCMD', text: '又开播', pics: [], pubTs: 200, url: null, raw: null },
    { platform: 'bili_dynamic', uid: '1', itemId: 'w1', type: 'DYNAMIC_TYPE_WORD', text: '正常动态', pics: [], pubTs: 300, url: null, raw: null },
    { platform: 'bili_dynamic', uid: '1', itemId: 'f1', type: 'DYNAMIC_TYPE_FORWARD', text: '旧转发', pics: [], pubTs: 400, url: null, raw: null },
    { platform: 'weibo', uid: '2', itemId: 'm1', type: 'mblog', text: '微博不受影响', pics: [], pubTs: 500, url: null, raw: null },
  ]);
  // 拨回「未迁移」状态再重开，模拟带 LIVE_RCMD 存量的旧库（构造器里跑迁移）
  db.deleteSetting('migrated_drop_live_rcmd_posts_v1');
  db.close();

  db = new Db(path);
  const types = db.searchPosts({ platform: 'bili_dynamic', limit: 50 }).map((p) => p.type);
  assert.deepEqual([...new Set(types)].sort(), ['DYNAMIC_TYPE_FORWARD', 'DYNAMIC_TYPE_WORD'],
    'LIVE_RCMD 已清，WORD/FORWARD 保留');
  assert.equal(db.searchPosts({ platform: 'weibo' }).length, 1, '微博帖不受影响');
  db.close();

  db = new Db(path);
  assert.equal(db.searchPosts({ platform: 'bili_dynamic' }).length, 2, '再开一次不重复删（闸门幂等）');
});

test('weibo_accounts CRUD：uid 唯一、抓取回写只动传入字段、解关联保留行', (t) => {
  const db = new Db(':memory:');
  t.after(() => db.close());

  const id = db.upsertWeiboAccount({ uid: '2203177060', nickname: '渡瀬結月', biliUid: '1', enabled: true });
  assert.equal(db.getWeiboAccountByUid('2203177060')!.id, id);
  assert.equal(db.getWeiboAccount(id)!.nickname, '渡瀬結月');

  db.touchWeiboAccount(id, { lastPostId: '5001', lastPostAt: 1789549200, lastOkAt: 1800000000, avatar: 'a.jpg' });
  const after = db.getWeiboAccount(id)!;
  assert.equal(after.lastPostId, '5001');
  assert.equal(after.lastPostAt, 1789549200);
  assert.equal(after.lastOkAt, 1800000000);
  assert.equal(after.avatar, 'a.jpg');
  assert.equal(after.nickname, '渡瀬結月', 'touch 不碰没传的字段');

  // 空昵称不回写（抓到空值不该把好昵称擦掉）
  db.touchWeiboAccount(id, { nickname: null });
  assert.equal(db.getWeiboAccount(id)!.nickname, '渡瀬結月');

  db.upsertWeiboAccount({ id, enabled: false });
  assert.equal(db.getWeiboAccount(id)!.enabled, false);
  assert.equal(db.getWeiboAccount(id)!.uid, '2203177060', '未传 uid 保留原值');

  assert.equal(db.unlinkWeiboAccountsFromBili('1'), 1);
  assert.equal(db.getWeiboAccount(id)!.biliUid, null);
  assert.ok(db.getWeiboAccount(id), '解关联不删行（历史微博还在）');

  assert.equal(db.deleteWeiboAccount(id), true);
  assert.equal(db.deleteWeiboAccount(id), false);
});

test('listRecentPostsMixed：主播卡第三栏按「关联主播」反查混排微博与动态；未关联的不串台', (t) => {
  const db = new Db(':memory:');
  t.after(() => db.close());

  // 主播 1 关联微博 2203；微博 9999 未关联任何主播
  db.upsertWeiboAccount({ uid: '2203177060', nickname: '渡瀬結月', biliUid: '1', enabled: true });
  db.upsertWeiboAccount({ uid: '9999', nickname: '独立博主', biliUid: null, enabled: true });
  db.insertPosts([
    { platform: 'bili_dynamic', uid: '1', itemId: 'd1', type: 'WORD', text: '动态', pics: [], pubTs: 100, url: null, raw: null },
    { platform: 'weibo', uid: '2203177060', itemId: 'w1', type: 'mblog', text: '微博', pics: [], pubTs: 200, url: null, raw: null },
    { platform: 'weibo', uid: '9999', itemId: 'w2', type: 'mblog', text: '别人的微博', pics: [], pubTs: 300, url: null, raw: null },
  ]);

  const mixed = db.listRecentPostsMixed(['1'], 5).get('1')!;
  assert.deepEqual(mixed.map((p) => p.text), ['微博', '动态'], '按时间倒序混排，未关联的微博不进卡');
  assert.equal(mixed.length, 2);

  // perUid 截断在两路混合之后做
  assert.equal(db.listRecentPostsMixed(['1'], 1).get('1')!.length, 1);
  assert.equal(db.listRecentPostsMixed([], 5).size, 0, '空名单不查库');
});

// ---- P2 迁移（附录 A.2/A.3）：push_rules 形态重建（uids→scope）+ post_rules 搬家成分类+规则 + 账号 rule_ids 删列 ----

/** 迁移前的「中途库」schema：push_rules 还带 uids、categories 无 A.1 列、post_rules 还在、三账号表带 rule_ids */
const PRE_P2_SCHEMA = `
  CREATE TABLE push_rules (
    id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL DEFAULT '',
    category_id INTEGER, uids TEXT NOT NULL DEFAULT '[]',
    channels TEXT NOT NULL DEFAULT '[]', message_template TEXT,
    enabled INTEGER NOT NULL DEFAULT 1, sort INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
  );
  CREATE TABLE categories (
    id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, llm_prompt TEXT,
    keywords TEXT NOT NULL DEFAULT '[]', areas TEXT NOT NULL DEFAULT '[]',
    cond_mode TEXT NOT NULL DEFAULT 'and' CHECK(cond_mode IN ('and','or')),
    enabled INTEGER NOT NULL DEFAULT 1, sort INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
  );
  CREATE TABLE post_rules (
    id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL DEFAULT '',
    platform TEXT NOT NULL DEFAULT 'twitter', account_ids TEXT NOT NULL DEFAULT '[]',
    channels TEXT NOT NULL DEFAULT '[]', filters TEXT NOT NULL DEFAULT '{}',
    message_template TEXT, llm_judge INTEGER NOT NULL DEFAULT 0, judge_prompt TEXT,
    llm_translate INTEGER NOT NULL DEFAULT 0, enabled INTEGER NOT NULL DEFAULT 1,
    sort INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
  );
  CREATE TABLE x_accounts (
    id INTEGER PRIMARY KEY AUTOINCREMENT, screen_name TEXT NOT NULL UNIQUE,
    nickname TEXT, display_name TEXT, bili_uid TEXT, enabled INTEGER NOT NULL DEFAULT 1,
    rule_ids TEXT NOT NULL DEFAULT '[]',
    last_tweet_id TEXT, last_tweet_at INTEGER, last_ok_at INTEGER, avatar TEXT,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
  );
  CREATE TABLE weibo_accounts (
    id INTEGER PRIMARY KEY AUTOINCREMENT, uid TEXT NOT NULL UNIQUE,
    nickname TEXT, display_name TEXT, bili_uid TEXT, enabled INTEGER NOT NULL DEFAULT 1,
    rule_ids TEXT NOT NULL DEFAULT '[]',
    last_post_id TEXT, last_post_at INTEGER, last_ok_at INTEGER, avatar TEXT,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
  );
  CREATE TABLE bili_accounts (
    id INTEGER PRIMARY KEY AUTOINCREMENT, uid TEXT NOT NULL UNIQUE,
    uname TEXT, display_name TEXT, enabled INTEGER NOT NULL DEFAULT 1,
    rule_ids TEXT NOT NULL DEFAULT '[]',
    last_ok_at INTEGER, avatar TEXT,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
  );
`;

/**
 * 种一个「中途库」：账号侧 rule_ids 已是生效范围的事实来源（account_ids 恒 '[]'），
 * 且老迁移闸门已在（真实中途库跑过 migratePostRuleScopes——fixture 不落闸门的话
 * 「account_ids 空 = 全平台」会把 rule_ids 污染成全账号）。
 */
function seedPreP2(path: string): void {
  const raw = new Database(path);
  raw.exec(PRE_P2_SCHEMA);
  raw.exec(`
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    INSERT INTO settings VALUES ('migrated_post_rule_scopes_v1', '1');
    INSERT INTO push_rules (name, uids, channels, message_template, enabled, sort, created_at, updated_at)
      VALUES ('开播规则', '["1","2"]', '[1]', '{liver} 开播了', 1, 0, 100, 100);
    INSERT INTO x_accounts (screen_name, enabled, rule_ids, created_at, updated_at)
      VALUES ('aaa', 1, '[1]', 0, 0), ('bbb', 1, '[]', 0, 0);
    INSERT INTO weibo_accounts (uid, nickname, enabled, rule_ids, created_at, updated_at)
      VALUES ('w1', '微博昵称', 1, '[3]', 0, 0);
    INSERT INTO bili_accounts (uid, uname, enabled, rule_ids, created_at, updated_at)
      VALUES ('80397', '阿梓', 1, '[4]', 0, 0);
    INSERT INTO post_rules (name, platform, account_ids, channels, filters, message_template,
      llm_judge, judge_prompt, llm_translate, enabled, sort, created_at, updated_at) VALUES
      ('r1 有选用', 'twitter', '[]', '[1]', '{"original":true,"retweet":false,"quote":false,"media":false,"keywords":["歌回"]}',
       '转发了', 1, '只推直播预告', 1, 1, 5, 200, 200),
      ('r2 无选用', 'twitter', '[]', '[1]', '{"original":false,"retweet":true,"quote":true,"media":true,"keywords":[]}',
       NULL, 0, '有提示词但没开判定', 0, 1, 6, 300, 300),
      ('r3 停用', 'weibo', '[]', '[2]', '{"original":true,"retweet":true,"quote":false,"media":false,"keywords":[]}',
       NULL, 1, NULL, 0, 0, 7, 400, 400),
      ('r4 bili', 'bili_dynamic', '[]', '[1]', '{}', NULL, 0, NULL, 0, 1, 8, 500, 500);
  `);
  raw.close();
}

test('A.2/A.3 搬家：uids→scope 重建、post_rules→分类+规则、账号 rule_ids 删列；filters 各组合映射正确', (t) => {
  let db: Db | undefined;
  const path = join(tmpdir_(t, () => db?.close()), 'pre-p2.db');
  seedPreP2(path);

  db = new Db(path);
  // ---- A.2 形态重建：列与表的去留 ----
  const ruleCols = columns(path, 'push_rules');
  assert.ok(!ruleCols.includes('uids'), 'uids 列随重建消失');
  for (const col of ['scope', 'subject_kind', 'llm_translate']) {
    assert.ok(ruleCols.includes(col), `push_rules 应有 ${col} 列`);
  }
  for (const tname of ['x_accounts', 'weibo_accounts', 'bili_accounts']) {
    assert.ok(!columns(path, tname).includes('rule_ids'), `${tname} 的 rule_ids 列已删`);
  }
  assert.equal(
    db.raw.prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name='post_rules'`).get(),
    undefined,
    'post_rules 表搬完即 DROP',
  );

  // ---- 老 push_rules 行：uids 搬成 scope（subject_kind='live'） ----
  const live = db.listPushRules().find((r) => r.name === '开播规则')!;
  assert.equal(live.subjectKind, 'live');
  assert.deepEqual(live.scope, ['1', '2'], 'uids 原样搬成 scope');
  assert.equal(live.llmTranslate, false);
  assert.deepEqual(live.channels, [1]);

  // ---- A.3：r1 = 有账号选用的主案例（llm_judge + judgePrompt 上移进分类）----
  const r1 = db.listPushRules().find((r) => r.name === 'r1 有选用')!;
  assert.equal(r1.subjectKind, 'post');
  assert.deepEqual(r1.scope, ['twitter:aaa'], 'scope = rule_ids 反查出的账号引用');
  assert.deepEqual(r1.channels, [1], 'channels 原样');
  assert.equal(r1.messageTemplate, '转发了', 'message_template 原样');
  assert.equal(r1.llmTranslate, true, 'llmTranslate 随规则');
  assert.equal(r1.enabled, true, '有选用 → 随原启用态');
  const c1 = db.listCategories().find((c) => c.id === r1.categoryId)!;
  assert.equal(c1.appliesTo, 'post');
  assert.equal(c1.name, 'r1 有选用', '分类名 = 规则名');
  assert.equal(c1.llmPrompt, '只推直播预告', 'llmJudge 且 judgePrompt 非空 → 上移进 llm_prompt');
  assert.deepEqual(c1.keywords, ['歌回'], 'filters.keywords 上移');
  assert.deepEqual(c1.postTypes, ['original'], 'filters.original 勾选集合映射');
  assert.equal(c1.requireQuote, false);
  assert.equal(c1.requireMedia, false);
  assert.equal(c1.condMode, 'and', '旧 filters 各条件是 AND，cond_mode 取 and');
  assert.equal(c1.enabled, true);
  // sort 不进 Category 行对象（面板拖拽序），直接看库
  assert.equal(
    (db.raw.prepare('SELECT sort FROM categories WHERE id = ?').get(c1.id) as { sort: number }).sort,
    5,
    '分类 sort 随规则',
  );

  // ---- A.3 行为保持闸：无账号选用的规则 enabled=0（原语义永不生效，scope 空翻转行为）----
  const r2 = db.listPushRules().find((r) => r.name === 'r2 无选用')!;
  assert.deepEqual(r2.scope, []);
  assert.equal(r2.enabled, false, '无账号选用 → enabled=0 落地（行为保持闸）');
  const c2 = db.listCategories().find((c) => c.id === r2.categoryId)!;
  assert.deepEqual(c2.postTypes, ['retweet'], 'filters.retweet 映射');
  assert.equal(c2.requireQuote, true, 'filters.quote 映射');
  assert.equal(c2.requireMedia, true, 'filters.media 映射');
  assert.deepEqual(c2.keywords, []);
  assert.equal(c2.llmPrompt, null, 'llm_judge=0 → judgePrompt 不上移（留给判定的口径不存在）');

  // ---- 停用规则随规则（enabled/sort 随规则）；llm_judge=1 但 judgePrompt 空 → llm_prompt null ----
  const r3 = db.listPushRules().find((r) => r.name === 'r3 停用')!;
  assert.equal(r3.enabled, false, '原 enabled=0 随规则');
  assert.deepEqual(r3.scope, ['weibo:w1']);
  const c3 = db.listCategories().find((c) => c.id === r3.categoryId)!;
  assert.equal(c3.enabled, false);
  assert.equal(c3.llmPrompt, null, 'judgePrompt 空 → 不上移');
  assert.deepEqual(c3.postTypes, ['original', 'retweet'], '两勾选全映射');

  // ---- 平台引用格式：bili_dynamic → `bili:uid`；空 filters 回落默认（只推原创） ----
  const r4 = db.listPushRules().find((r) => r.name === 'r4 bili')!;
  assert.deepEqual(r4.scope, ['bili:80397']);
  const c4 = db.listCategories().find((c) => c.id === r4.categoryId)!;
  assert.deepEqual(c4.postTypes, ['original'], '空 filters 回落默认（original=true）');

  // ---- 搬家规则的 sort 接现有全局序追加（老 push_rules sort=0 → 新规则从 1 起），顺序按 post_rules sort ----
  const migrated = db.listPushRules().filter((r) => r.subjectKind === 'post');
  assert.deepEqual(migrated.map((r) => r.name), ['r1 有选用', 'r2 无选用', 'r3 停用', 'r4 bili'], '按 post_rules sort 序');
  assert.equal(db.listPushRules().length, 5, '1 条老开播规则 + 4 条搬家规则');

  // ---- 幂等：重开是空操作（post_rules 已 DROP、uids/rule_ids 已消失） ----
  db.close();
  db = new Db(path);
  assert.equal(db.listPushRules().length, 5, '重跑不重复搬家');
  assert.equal(db.listCategories().length, 4);
  assert.deepEqual(
    db.listPushRules().find((r) => r.name === 'r1 有选用')!.scope,
    ['twitter:aaa'],
  );
});

test('A.3 老库路径：account_ids（无 rule_ids 列）也能搬出 scope（中转列随 A.2 一并删除）', (t) => {
  let db: Db | undefined;
  const path = join(tmpdir_(t, () => db?.close()), 'old-era.db');
  const raw = new Database(path);
  raw.exec(PRE_P2_SCHEMA);
  // 老迁移未跑过（无闸门）、账号表没有 rule_ids 列、post_rules.account_ids 是真实生效范围
  raw.exec(`
    DROP TABLE x_accounts;
    CREATE TABLE x_accounts (
      id INTEGER PRIMARY KEY AUTOINCREMENT, screen_name TEXT NOT NULL UNIQUE,
      nickname TEXT, display_name TEXT, bili_uid TEXT, enabled INTEGER NOT NULL DEFAULT 1,
      last_tweet_id TEXT, last_tweet_at INTEGER, last_ok_at INTEGER, avatar TEXT,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
    INSERT INTO x_accounts (screen_name, enabled, created_at, updated_at) VALUES ('aaa', 1, 0, 0);
    INSERT INTO post_rules (name, platform, account_ids, channels, filters, created_at, updated_at)
      VALUES ('老规则', 'twitter', '[1]', '[1]', '{"original":true}', 100, 100),
             ('全平台规则', 'twitter', '[]', '[1]', '{"original":true}', 100, 100);
  `);
  raw.close();

  db = new Db(path);
  const named = db.listPushRules().find((r) => r.name === '老规则')!;
  assert.deepEqual(named.scope, ['twitter:aaa'], 'account_ids 指定账号 → scope 该账号引用');
  const all = db.listPushRules().find((r) => r.name === '全平台规则')!;
  assert.deepEqual(all.scope, ['twitter:aaa'], 'account_ids 空 = 该平台全部账号（老语义）');
  assert.ok(!columns(path, 'x_accounts').includes('rule_ids'), '中转列最终被删');
  assert.equal(columns(path, 'post_rules').length, 0, 'post_rules 不存在（PRAGMA 空）');
});

test('无 post_rules 的库：搬家整体跳过（幂等闸门），push_rules 形态迁移照做', (t) => {
  let db: Db | undefined;
  const path = join(tmpdir_(t, () => db?.close()), 'clean.db');
  const raw = new Database(path);
  raw.exec(`
    CREATE TABLE push_rules (
      id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL DEFAULT '',
      category_id INTEGER, uids TEXT NOT NULL DEFAULT '[]',
      channels TEXT NOT NULL DEFAULT '[]', message_template TEXT,
      enabled INTEGER NOT NULL DEFAULT 1, sort INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
    INSERT INTO push_rules (name, uids, enabled, sort, created_at, updated_at)
      VALUES ('只有开播', '[]', 1, 0, 1, 1);
  `);
  raw.close();

  db = new Db(path);
  assert.equal(db.listPushRules().length, 1);
  assert.deepEqual(db.listPushRules()[0]!.scope, []);
  assert.equal(db.listPushRules()[0]!.subjectKind, 'live');
  assert.equal(db.listCategories().length, 0);
});

test('touchXAccount：昵称拿到非空才回写（X 的平台显示名，同 weibo nickname 纪律）', (t) => {
  const db = new Db(':memory:');
  t.after(() => db.close());

  const id = db.upsertXAccount({ screenName: 'watase_yuzuki', displayName: null, biliUid: null, enabled: true });
  db.touchXAccount(id, { lastOkAt: 1800000000, nickname: '渡瀬 結月' });
  assert.equal(db.getXAccount(id)!.nickname, '渡瀬 結月', '非空昵称回写');

  db.touchXAccount(id, { nickname: null });
  assert.equal(db.getXAccount(id)!.nickname, '渡瀬 結月', '空昵称不擦好名字');

  db.touchXAccount(id, { nickname: '改名了' });
  assert.equal(db.getXAccount(id)!.nickname, '改名了', '拿到新名就更新（昵称会改）');
});

// ---- bili_accounts：B站动态独立账号名单 ----

test('bili_accounts CRUD：uid 唯一、upsert 保留未传字段、touch 只动传入字段', (t) => {
  const db = new Db(':memory:');
  t.after(() => db.close());

  // uname 是平台事实（抓取回写）：upsert 输入面不收，测试里用 touch 模拟抓取种入
  const id = db.upsertBiliAccount({ uid: '80397' });
  db.touchBiliAccount(id, { uname: '阿梓从小就很可爱' });
  assert.equal(db.getBiliAccountByUid('80397')!.id, id);
  assert.equal(db.getBiliAccount(id)!.enabled, true, '默认启用');
  assert.equal(db.getBiliAccount(id)!.uname, '阿梓从小就很可爱', 'touch 能种入 uname');

  db.touchBiliAccount(id, { lastOkAt: 1800000000, avatar: 'a.jpg' });
  const after = db.getBiliAccount(id)!;
  assert.equal(after.lastOkAt, 1800000000);
  assert.equal(after.avatar, 'a.jpg');
  assert.equal(after.uname, '阿梓从小就很可爱', 'touch 不碰没传的字段');

  // 空用户名不回写（抓到空值不该把好名字擦掉）
  db.touchBiliAccount(id, { uname: null });
  assert.equal(db.getBiliAccount(id)!.uname, '阿梓从小就很可爱');

  db.upsertBiliAccount({ id, enabled: false, displayName: '改名' });
  const edited = db.getBiliAccount(id)!;
  assert.equal(edited.enabled, false);
  assert.equal(edited.displayName, '改名');
  assert.equal(edited.uid, '80397', '未传 uid 保留原值');

  assert.deepEqual(db.listBiliAccounts().map((a) => a.uid), ['80397']);
  assert.equal(db.listBiliAccounts(true).length, 0, 'onlyEnabled 过滤停用账号');

  assert.equal(db.deleteBiliAccount(id), true);
  assert.equal(db.deleteBiliAccount(id), false);
});


test('silent_next（主动关闭恢复位）：重新启用置位、编辑不停位、touch 清位、批量置位只动启用行', (t) => {
  const db = new Db(':memory:');
  t.after(() => db.close());

  const x = db.upsertXAccount({ screenName: 'a', displayName: null, biliUid: null, enabled: true });
  assert.equal(db.getXAccount(x)!.silentNext, false, '新账号新列默认 0');

  db.upsertXAccount({ id: x, enabled: false });
  assert.equal(db.getXAccount(x)!.silentNext, false, '停用本身不置位（置位在重新启用那一刻）');

  db.upsertXAccount({ id: x, enabled: true });
  assert.equal(db.getXAccount(x)!.silentNext, true, '重新启用 = 主动暂停结束 → 下轮静默');

  db.upsertXAccount({ id: x, displayName: '备注' });
  assert.equal(db.getXAccount(x)!.silentNext, true, '置位期间编辑别的字段不丢位');

  db.touchXAccount(x, { lastOkAt: 123, silentNext: false });
  assert.equal(db.getXAccount(x)!.silentNext, false, '源消费后清位');

  const w = db.upsertWeiboAccount({ uid: '100', nickname: null, biliUid: null, enabled: true });
  db.upsertWeiboAccount({ id: w, enabled: false });
  db.upsertWeiboAccount({ id: w, enabled: true });
  assert.equal(db.getWeiboAccount(w)!.silentNext, true, '微博同一语义');
  db.touchWeiboAccount(w, { lastOkAt: 1, silentNext: false });
  assert.equal(db.getWeiboAccount(w)!.silentNext, false);

  const b = db.upsertBiliAccount({ uid: '80397' });
  db.upsertBiliAccount({ id: b, enabled: false });
  db.upsertBiliAccount({ id: b, enabled: true });
  assert.equal(db.getBiliAccount(b)!.silentNext, true, 'B站名单同一语义');
  db.touchBiliAccount(b, { lastOkAt: 1, silentNext: false });
  assert.equal(db.getBiliAccount(b)!.silentNext, false);

  // 批量置位（图文开关手动重开用）：只动启用行
  db.upsertXAccount({ id: x, enabled: false });
  const x2 = db.upsertXAccount({ screenName: 'b', displayName: null, biliUid: null, enabled: true });
  db.markXAccountsSilentNext();
  assert.equal(db.getXAccount(x2)!.silentNext, true, '启用行置位');
  assert.equal(db.getXAccount(x)!.silentNext, false, '停用行不动');

  const w2 = db.upsertWeiboAccount({ uid: '200', nickname: null, biliUid: null, enabled: true });
  db.markWeiboAccountsSilentNext();
  assert.equal(db.getWeiboAccount(w2)!.silentNext, true);
  const b2 = db.upsertBiliAccount({ uid: '2' });
  db.markBiliAccountsSilentNext();
  assert.equal(db.getBiliAccount(b2)!.silentNext, true);
});

// ---- 分类试判的样本（只读）----

test('sampleLiveSessions：按主播与开播时间过滤，父分区取首段，limit 钳制；无图场次不进抽样池', (t) => {
  let db: Db | undefined;
  const path = join(tmpdir_(t, () => db?.close()), 'sample-live.db');
  db = new Db(path);
  const nowSec = Math.floor(Date.now() / 1000);
  db.recordSession({
    roomId: 'r1', liveTime: 1_700_000_000, uid: '1', uname: '主播1', title: '歌回',
    areaName: '唱见', parentAreaName: '虚拟主播', keyframe: 'k1.jpg', cover: 'c1.jpg',
  });
  // 第二段换了父分区：样本必须报**首段**那个（场次行本身不存父分区）
  db.rotateSegment('r1', 1_700_000_000, nowSec + 5, {
    title: '换标题', areaName: '单机', parentAreaName: '单机游戏',
  });
  db.recordSession({
    roomId: 'r2', liveTime: 1_700_100_000, uid: '2', uname: '主播2', title: '打游戏',
    areaName: '单机', parentAreaName: '单机游戏', cover: 'c2.jpg',
  });
  // 无关键帧也无封面：列表没有缩略图可显示 → 不进抽样池（但精确复读仍可读，见下一个用例）
  db.recordSession({
    roomId: 'r3', liveTime: 1_700_200_000, uid: '3', uname: '主播3', title: '杂谈',
    areaName: '杂谈', parentAreaName: '虚拟主播',
  });

  const all = db.sampleLiveSessions();
  assert.equal(all.length, 2, 'limit 缺省 10；r3 无图被排除');
  assert.deepEqual(all.map((s) => s.roomId).sort(), ['r1', 'r2'], '抽不到无图场次');
  const first = all.find((s) => s.roomId === 'r1')!;
  assert.equal(first.parentAreaName, '虚拟主播', '父分区取首段');
  assert.equal(first.title, '歌回');
  assert.equal(first.areaName, '唱见');
  assert.equal(first.keyframe, 'k1.jpg');
  assert.equal(first.cover, 'c1.jpg');
  assert.equal(all.find((s) => s.roomId === 'r2')!.keyframe, '', '无关键帧读成空串');

  assert.deepEqual(db.sampleLiveSessions({ uid: '2' }).map((s) => s.roomId), ['r2']);
  assert.deepEqual(db.sampleLiveSessions({ uid: '3' }), [], '无图场次即使被 uid 指名也不抽');
  assert.deepEqual(db.sampleLiveSessions({ fromTs: 1_700_050_000 }).map((s) => s.roomId), ['r2']);
  assert.deepEqual(db.sampleLiveSessions({ toTs: 1_700_050_000 }).map((s) => s.roomId), ['r1']);
  assert.equal(db.sampleLiveSessions({ limit: 1 }).length, 1);
  assert.equal(db.sampleLiveSessions({ limit: 999 }).length, 2, '超过样本上限只钳条数（池里只有 2 条）');

  // 只有封面的场次同样在池里（keyframe || cover 任一即可）
  db.raw.prepare("UPDATE live_sessions SET keyframe = '' WHERE room_id = 'r1'").run();
  assert.deepEqual(db.sampleLiveSessions({ limit: 10 }).map((s) => s.roomId).sort(), ['r1', 'r2'], '有封面就够了');
  db.close();
});

test('samplePosts：按 uid / 平台 / 发布时间过滤，pics 解成数组，随机取样；pics 空的帖子不进抽样池', (t) => {
  let db: Db | undefined;
  const path = join(tmpdir_(t, () => db?.close()), 'sample-post.db');
  db = new Db(path);
  db.insertPosts([
    { platform: 'twitter', uid: 'alice', itemId: 't1', type: 'tweet', text: '一', pics: ['https://pbs.twimg.com/a.jpg'], pubTs: 100, url: 'https://x.com/alice/status/t1', raw: '{"isQuote":true}' },
    { platform: 'twitter', uid: 'alice', itemId: 't2', type: 'retweet', text: '二', pics: ['https://pbs.twimg.com/b.jpg'], pubTs: 200, url: null, raw: '{"isQuote":false}' },
    { platform: 'twitter', uid: 'bob', itemId: 't3', type: 'tweet', text: '三', pics: ['https://pbs.twimg.com/c.jpg'], pubTs: 300, url: null, raw: null },
    { platform: 'weibo', uid: '2203177060', itemId: 'm1', type: 'mblog', text: '四', pics: ['https://wx1.sinaimg.cn/x.jpg'], pubTs: 400, url: null, raw: null },
    // 无配图：纯文字动态不进抽样池（精确复读仍可读，见下一个用例）
    { platform: 'bili_dynamic', uid: '80397', itemId: 'd1', type: 'DYNAMIC_TYPE_WORD', text: '五', pics: [], pubTs: 500, url: null, raw: null },
    { platform: 'bili_dynamic', uid: '80397', itemId: 'd2', type: 'DYNAMIC_TYPE_FORWARD', text: '六', pics: [], pubTs: 600, url: null, raw: null },
  ]);

  assert.equal(db.samplePosts().length, 4, 'limit 缺省 10；d1/d2 的 pics 是空数组被排除');
  assert.deepEqual(db.samplePosts({ limit: 20 }).map((p) => p.itemId).sort(), ['m1', 't1', 't2', 't3']);
  assert.equal(db.samplePosts({ limit: 2 }).length, 2);
  assert.deepEqual(db.samplePosts({ platform: 'weibo' }).map((p) => p.itemId), ['m1']);
  assert.deepEqual(db.samplePosts({ uid: 'alice', limit: 10 }).map((p) => p.itemId).sort(), ['t1', 't2']);
  assert.deepEqual(db.samplePosts({ fromTs: 300, toTs: 400 }).map((p) => p.itemId).sort(), ['m1', 't3']);
  assert.deepEqual(
    db.samplePosts({ platform: 'twitter', uid: 'bob' }).map((p) => [p.itemId, p.text, p.pubTs]),
    [['t3', '三', 300]],
  );
  assert.deepEqual(db.samplePosts({ platform: 'bili_dynamic' }), [], '该平台只有纯文字动态 → 抽不到');
  const withPic = db.samplePosts({ platform: 'twitter', uid: 'alice' }).find((p) => p.itemId === 't1')!;
  assert.deepEqual(withPic.pics, ['https://pbs.twimg.com/a.jpg'], 'pics 走 rowToPost 解成数组');
  assert.equal(withPic.raw, '{"isQuote":true}', 'raw 原样带回（X 的 isQuote 靠它）');

  // 随机：4 条池子里全取的话每次都是不同排列（同一顺序重复 4 次概率 ~ 1e-11）
  const draws = new Set(Array.from({ length: 5 }, () => db!.samplePosts({ limit: 20 }).map((p) => p.itemId).join(',')));
  assert.ok(draws.size > 1, 'ORDER BY RANDOM() 应给出不同顺序');
  db.close();
});

test('getSampledLiveSession / getSampledPost：按身份精确复读，投影与抽样逐字一致，缺失回 null', (t) => {
  let db: Db | undefined;
  const path = join(tmpdir_(t, () => db?.close()), 'sample-exact.db');
  db = new Db(path);
  const nowSec = Math.floor(Date.now() / 1000);
  db.recordSession({
    roomId: 'r1', liveTime: 1_700_000_000, uid: '1', uname: '主播1', title: '歌回',
    areaName: '唱见', parentAreaName: '虚拟主播', keyframe: 'k1.jpg', cover: 'c1.jpg',
  });
  db.rotateSegment('r1', 1_700_000_000, nowSec + 5, {
    title: '换标题', areaName: '单机', parentAreaName: '单机游戏',
  });
  db.recordSession({ roomId: 'r2', liveTime: 1_700_100_000, uid: '2', uname: '主播2', title: '打游戏' });
  db.insertPosts([
    { platform: 'twitter', uid: 'alice', itemId: 't1', type: 'tweet', text: '一', pics: ['https://pbs.twimg.com/a.jpg'], pubTs: 100, url: 'https://x.com/alice/status/t1', raw: '{"isQuote":true}' },
    { platform: 'weibo', uid: '2203177060', itemId: 'm1', type: 'mblog', text: '四', pics: [], pubTs: 400, url: null, raw: null },
  ]);

  // 与抽样投影逐字一致（同一段 SELECT / 同一个 rowToPost，不靠两处手抄对齐）
  const sampled = db.sampleLiveSessions({ limit: 20 });
  for (const row of sampled) {
    assert.deepEqual(db.getSampledLiveSession(row.roomId, row.liveTime), row, `${row.roomId} 精确复读同形`);
  }
  const exact = db.getSampledLiveSession('r1', 1_700_000_000)!;
  assert.equal(exact.parentAreaName, '虚拟主播', '父分区同样取首段');
  assert.equal(exact.keyframe, 'k1.jpg');
  assert.equal(db.getSampledLiveSession('r1', 1_700_000_001), null, '时间不对 = 没有这一场');
  assert.equal(db.getSampledLiveSession('r9', 1_700_000_000), null);
  assert.equal(db.getSampledLiveSession('r1', 1_700_100_000), null, '场次身份是 (room_id, live_time) 而不是单看主播');

  for (const post of db.samplePosts({ limit: 20 })) {
    assert.deepEqual(db.getSampledPost(post.platform, post.itemId), post, `${post.itemId} 精确复读同形`);
  }
  const withPic = db.getSampledPost('twitter', 't1')!;
  assert.deepEqual(withPic.pics, ['https://pbs.twimg.com/a.jpg'], 'pics 同样解成数组');
  assert.equal(withPic.raw, '{"isQuote":true}', 'raw 原样带回');
  assert.equal(db.getSampledPost('twitter', 'm1'), null, '平台也进身份键：同 itemId 跨平台不算同一条');
  assert.equal(db.getSampledPost('weibo', 'nope'), null);

  // 旧锚点可读：抽样池要求带图，但「当年抽中、如今没图（或被清理了图）」的记录照样按身份读得出来
  assert.deepEqual(db.samplePosts({ platform: 'weibo' }), [], 'm1 没配图 → 不进抽样池');
  assert.deepEqual(db.getSampledPost('weibo', 'm1')!.pics, [], '精确复读不要求带图');
  assert.equal(db.sampleLiveSessions({ uid: '2' }).length, 0, 'r2 没有关键帧/封面 → 不进抽样池');
  const legacyLive = db.getSampledLiveSession('r2', 1_700_100_000)!;
  assert.deepEqual([legacyLive.keyframe, legacyLive.cover], ['', ''], '精确复读不要求带图');
  db.close();
});

test('供应商 ID 迁移：保留 key 与 Agent 选择，不改写 baseURL，重跑稳定', (t) => {
  let db: Db | undefined;
  const path = join(tmpdir_(t, () => db?.close()), 'provider-ids.db');
  db = new Db(path);
  db.close();
  const raw = new Database(path);
  const insert = raw.prepare('INSERT INTO settings (key, value) VALUES (?, ?)');
  insert.run('llm_providers', JSON.stringify([{ name: 'DeepSeek', baseURL: 'https://api.deepseek.com/v1/', model: 'm' }]));
  insert.run('decision_providers', JSON.stringify([{ name: 'Jev', baseURL: 'https://api.typesafe.ai/v1', model: 'j' }]));
  insert.run('llm_key:DeepSeek', 'sk-llm');
  insert.run('decision_key:Jev', 'sk-decision');
  insert.run('chat_provider', 'DeepSeek');
  raw.prepare("DELETE FROM settings WHERE key = 'migrated_provider_ids_v1'").run();
  raw.close();

  db = new Db(path);
  const llm = JSON.parse(db.getSetting('llm_providers')!) as Array<{ id: string; name: string; baseURL: string }>;
  const decision = JSON.parse(db.getSetting('decision_providers')!) as Array<{ id: string; baseURL: string }>;
  assert.ok(llm[0]!.id);
  assert.ok(decision[0]!.id);
  assert.equal(llm[0]!.baseURL, 'https://api.deepseek.com/v1/', '迁移不碰 baseURL，版本段与尾斜杠原样保留');
  assert.equal(decision[0]!.baseURL, 'https://api.typesafe.ai/v1');
  assert.equal(db.getSetting(`llm_key:${llm[0]!.id}`), 'sk-llm');
  assert.equal(db.getSetting(`decision_key:${decision[0]!.id}`), 'sk-decision');
  assert.equal(db.getSetting('llm_key:DeepSeek'), null);
  assert.equal(db.getSetting('decision_key:Jev'), null);
  assert.equal(db.getSetting('chat_provider'), llm[0]!.id);
  db.close();

  db = new Db(path);
  const again = JSON.parse(db.getSetting('llm_providers')!) as Array<{ id: string }>;
  assert.equal(again[0]!.id, llm[0]!.id, '重跑不重新生成 ID');
  assert.equal(db.getSetting(`llm_key:${llm[0]!.id}`), 'sk-llm');
  db.close();
});

// ---- 多次判定的当前结论替换与历史（直播分类时机）----

test('replaceSubjectVerdicts：同一主体多次判定只留最新一轮（含主分类），不做 OR IGNORE 累积', (t) => {
  const db = memDb(t);
  const subject = 'r1:1785310737';
  const first = { subjectType: 'live' as const, subjectId: subject, uid: '1', ruleId: 0,
    categoryId: 1, categoryName: '歌回', source: 'rule' as const, confidence: null, evidence: '关键词', effective: true };
  db.replaceSubjectVerdicts('live', subject, [first], [{
    subjectType: 'live', subjectId: subject, uid: '1', categoryId: 1, name: '歌回', source: 'rule',
    distribution: null, evidence: '组内首个', effective: true,
  }]);
  assert.equal(db.listVerdicts('live', subject).length, 1);

  // 第二轮：分类换成游戏，主分类变成「其他」
  db.replaceSubjectVerdicts('live', subject, [
    { ...first, categoryId: 1, categoryName: '歌回', pass: false },
    { ...first, categoryId: 2, categoryName: '游戏', pass: true },
  ], [{
    subjectType: 'live', subjectId: subject, uid: '1', categoryId: 0, name: '其他', source: 'rule',
    distribution: null, evidence: '组内没有生效且属于的分类', effective: true,
  }]);

  const rows = db.listVerdicts('live', subject);
  assert.deepEqual(rows.map((v) => [v.categoryName, v.pass, v.effective]),
    [['歌回', false, true], ['游戏', true, true]], '旧行被清掉，只剩最新一轮');
  const primaries = db.listPrimaryVerdicts('live', subject).filter((p) => p.effective);
  assert.deepEqual(primaries.map((p) => [p.categoryId, p.name]), [[0, '其他']], '主分类同样被替换');

  // 第三轮：空结果 = 该主体当前没有生效结论
  db.replaceSubjectVerdicts('live', subject, [], []);
  assert.deepEqual(db.listVerdicts('live', subject), []);
  assert.deepEqual(db.listPrimaryVerdicts('live', subject), []);
});

test('live_classification_runs：按 ts 升序读回，触发器种类与结论 JSON 保真', (t) => {
  const db = memDb(t);
  const verdict = { categoryId: 1, categoryName: '歌回', source: 'rule' as const, confidence: null, evidence: '关键词' };
  db.insertLiveClassificationRun({
    roomId: 'r1', liveTime: 1785310737, triggerKind: 'start', ts: 1_785_310_737,
    verdicts: [verdict], primary: { categoryId: 1, categoryName: '歌回', source: 'rule' },
  });
  db.insertLiveClassificationRun({
    roomId: 'r1', liveTime: 1785310737, triggerKind: 'titleChange', ts: 1_785_311_000,
    verdicts: [], primary: null,
  });
  db.insertLiveClassificationRun({
    roomId: 'r2', liveTime: 1, triggerKind: 'periodic', ts: 1, verdicts: [], primary: null,
  });

  const runs = db.listLiveClassificationRuns('r1', 1785310737);
  assert.deepEqual(runs.map((r) => r.triggerKind), ['start', 'titleChange']);
  assert.deepEqual(runs[0]!.verdicts, [verdict]);
  assert.deepEqual(runs[0]!.primary, { categoryId: 1, categoryName: '歌回', source: 'rule' });
  assert.deepEqual(runs[1]!.verdicts, [], '空结果如实保留');
  assert.equal(runs[1]!.primary, null);
  assert.deepEqual(db.listLiveClassificationRuns('r1', 999), [], '按场次隔离');
});

/** 本段用的内存库（函数声明提升，放在段末不影响上面的用例） */
function memDb(t: import('node:test').TestContext): Db {
  const db = new Db(':memory:');
  t.after(() => db.close());
  return db;
}
// ---- 撤销记录里的凭据明文清理（search_key / apify_key）----

/** 旧版本 UndoStore 落库的 settings 行：before/after 是整行（含明文值），没有 redacted 标记 */
function legacySettingsImage(
  key: string, before: string | null, after: string | null,
): Record<string, unknown> {
  return {
    table: 'settings',
    pk: { key },
    before: before === null ? null : { key, value: before },
    after: after === null ? null : { key, value: after },
    beforeExists: before !== null,
    afterExists: after !== null,
  };
}

test('撤销记录凭据迁移：undo_changes 尚未建表时不落闸，建表后下次启动再清', (t) => {
  let db: Db | undefined;
  const dir = tmpdir_(t, () => db?.close());
  const path = join(dir, 'undo-late.db');

  // 首次启动：Db 构造早于装配根的 UndoStore.migrate()，表还不存在
  db = new Db(path);
  assert.equal(db.getSetting('migrated_undo_secret_rows_v1'), null, '表不存在 → 不落闸（留给下次启动）');
  db.close();

  {
    const raw = new Database(path);
    new UndoStore(raw).migrate();
    raw.prepare(
      `INSERT INTO undo_changes (scope, actor, entry, tool, at, rows, has_redacted)
       VALUES ('admin', 'panel', 'panel', 'set_search_key', 1, ?, 0)`,
    ).run(JSON.stringify([legacySettingsImage('search_key', 'sk-late-SECRET', null)]));
    raw.close();
  }

  db = new Db(path);
  assert.equal(db.getSetting('migrated_undo_secret_rows_v1'), '1', '表已建出 → 本次启动清除并落闸');
  const rec = JSON.parse(
    (db.raw.prepare('SELECT rows FROM undo_changes').get() as { rows: string }).rows,
  ) as Array<Record<string, unknown>>;
  assert.deepEqual(rec[0], {
    table: 'settings',
    pk: { key: 'search_key' },
    before: null,
    after: null,
    beforeExists: true,
    afterExists: false,
    redacted: true,
  });
});

test('撤销记录凭据迁移：search_key / apify_key 改为 redacted，其他 key 与记录列不动，明文从库里清除', (t) => {
  let db: Db | undefined;
  const dir = tmpdir_(t, () => db?.close());
  const path = join(dir, 'undo-secret.db');
  const SEARCH_SECRET = 'sk-legacy-search-SECRET-0001';
  const APIFY_SECRET = 'apify_api_legacy_SECRET_0002';
  const BACKUP_SECRET = 'sk-legacy-backup-SECRET-0003';

  const untouchedRule = {
    table: 'push_rules',
    pk: { id: 3 },
    before: { id: 3, name: '旧名', sort: 1 },
    after: { id: 3, name: '新名', sort: 2 },
    beforeExists: true,
    afterExists: true,
  };
  const untouchedOtherKeys = [
    legacySettingsImage('push_enabled', '1', '0'),
    // 相似前缀但不是凭据键：只按精确键名清理
    legacySettingsImage('search_key_backup', BACKUP_SECRET, null),
  ];

  {
    const raw = new Database(path);
    new UndoStore(raw).migrate();
    const ins = raw.prepare(
      `INSERT INTO undo_changes (scope, actor, entry, tool, note, at, rows, has_redacted, undone_at, undone_note)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    // ① 更新形状：前后像都带 search_key 明文
    ins.run('admin', 'panel', 'panel', 'set_search_key', null, 111,
      JSON.stringify([legacySettingsImage('search_key', 'sk-legacy-search-OLD', SEARCH_SECRET), untouchedRule]),
      0, null, null);
    // ② 新增形状：只有后像带 apify_key 明文
    ins.run('admin', 'panel', 'panel', 'set_apify_key', '一次写', 222,
      JSON.stringify([legacySettingsImage('apify_key', null, APIFY_SECRET)]), 0, null, null);
    // ③ 非凭据 key：原样保留（含相似前缀）
    ins.run('ch:7', 'gw1', 'mcp', null, null, 333, JSON.stringify(untouchedOtherKeys), 0, 444, '需重填: x');
    raw.close();
  }

  // 前置：旧版本的明文确实已经写进库文件（否则后面的「文件里找不到」就是空证明）
  const beforeMigration = readFileSync(path);
  assert.ok(beforeMigration.includes(SEARCH_SECRET) && beforeMigration.includes(APIFY_SECRET));

  db = new Db(path);
  const records = db.raw.prepare('SELECT * FROM undo_changes ORDER BY id').all() as Array<Record<string, unknown>>;
  assert.equal(records.length, 3);

  // ① search_key：前后像清空、只加 redacted；同一记录里的非 settings 行逐字不变
  const searchRows = JSON.parse(String(records[0]!.rows)) as Array<Record<string, unknown>>;
  assert.deepEqual(searchRows[0], {
    table: 'settings',
    pk: { key: 'search_key' },
    before: null,
    after: null,
    beforeExists: true,
    afterExists: true,
    redacted: true,
  });
  assert.deepEqual(searchRows[1], untouchedRule);
  // 记录自身的其它列不动（含 has_redacted：它只是写入端标记，消费端从不读）
  assert.deepEqual(
    {
      scope: records[0]!.scope, actor: records[0]!.actor, entry: records[0]!.entry,
      tool: records[0]!.tool, note: records[0]!.note, at: records[0]!.at,
      has_redacted: records[0]!.has_redacted, undone_at: records[0]!.undone_at, undone_note: records[0]!.undone_note,
    },
    { scope: 'admin', actor: 'panel', entry: 'panel', tool: 'set_search_key', note: null, at: 111, has_redacted: 0, undone_at: null, undone_note: null },
  );

  // ② apify_key：新增形状的存在性照旧（撤销语义靠它）
  const apifyRows = JSON.parse(String(records[1]!.rows)) as Array<Record<string, unknown>>;
  assert.deepEqual(apifyRows[0], {
    table: 'settings',
    pk: { key: 'apify_key' },
    before: null,
    after: null,
    beforeExists: false,
    afterExists: true,
    redacted: true,
  });
  assert.equal(records[1]!.tool, 'set_apify_key');
  assert.equal(records[1]!.note, '一次写');

  // ③ 非凭据键（普通设置 / 相似前缀）与已撤销标记原样保留
  assert.deepEqual(JSON.parse(String(records[2]!.rows)), untouchedOtherKeys);
  assert.equal(records[2]!.undone_at, 444);
  assert.equal(records[2]!.undone_note, '需重填: x');
  assert.equal(db.getSetting('migrated_undo_secret_rows_v1'), '1');

  // 明文真正从库文件里消失（secure_delete 清零 + WAL TRUNCATE），不是只靠展示层遮住
  const snapshot = JSON.stringify(records);
  db.close();
  db = undefined;
  const bytes = readFileSync(path);
  for (const secret of [SEARCH_SECRET, APIFY_SECRET]) {
    assert.ok(!bytes.includes(secret), `SQLite 文件里不得残留明文 ${secret}`);
  }
  assert.ok(!snapshot.includes('sk-legacy-search-OLD') && !snapshot.includes(SEARCH_SECRET));

  // 幂等：删掉闸门后重跑，已 redacted 的行不再改写，其他行逐字不变
  {
    const raw = new Database(path);
    raw.prepare(`DELETE FROM settings WHERE key = 'migrated_undo_secret_rows_v1'`).run();
    raw.close();
  }
  db = new Db(path);
  const again = db.raw.prepare('SELECT * FROM undo_changes ORDER BY id').all() as Array<Record<string, unknown>>;
  assert.deepEqual(again, records, '重跑不产生任何差量');
  assert.equal(db.getSetting('migrated_undo_secret_rows_v1'), '1');
});
