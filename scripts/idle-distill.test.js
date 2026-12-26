// idle-distill.test.js — 跑法：node install.js --test（或直接 node idle-distill.test.js）
// 全部用暫存資料夾與假 AI（IDLE_DISTILL_MOCK_*），不碰真專案、不花額度。
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const assert = require('assert');

const fwd = (p) => String(p).split(String.fromCharCode(92)).join('/');
const SCRIPT = fwd(path.join(__dirname, 'idle-distill.js'));
const TMP = fwd(fs.mkdtempSync(path.join(os.tmpdir(), 'idle-distill-test-')));
const ROOT = TMP + '/projects';
const PROJ = ROOT + '/客戶A/測試專案';
const NOSTATUS = ROOT + '/沒有進度檔專案';
const HOME = TMP + '/home';
const INBOX = ROOT + '/_自動整理收件匣.md';
fs.mkdirSync(PROJ, { recursive: true });
fs.mkdirSync(NOSTATUS, { recursive: true });
fs.writeFileSync(PROJ + '/STATUS.md', '# 測試專案 STATUS\n\n原本的內容\n');
fs.writeFileSync(PROJ + '/MEMORY.md', '# 測試專案 MEMORY\n');
fs.writeFileSync(ROOT + '/_專案索引.md', '| 測試專案 | 測試 |\n');

const baseEnv = {
  ...process.env,
  IDLE_DISTILL_CHILD: '',
  IDLE_DISTILL_HOME: HOME,
  IDLE_DISTILL_ROOTS: ROOT,
  IDLE_DISTILL_INBOX: INBOX,
  IDLE_DISTILL_INDEX: ROOT + '/_專案索引.md',
  IDLE_DISTILL_RETRY_TIMES: '0',
  IDLE_DISTILL_TRIM_SCAN: 'off', // 每日掃描另外測；其他測試的 session hook 不能在背景偷叫真的 AI
};

function line(o) { return JSON.stringify(o); }
function transcript(name, withTool) {
  const p = TMP + '/' + name + '.jsonl';
  const rows = [
    line({ type: 'user', cwd: ROOT, message: { role: 'user', content: '幫我改報名表<system-reminder>不要出現</system-reminder>' } }),
    line({ type: 'assistant', message: { content: [{ type: 'text', text: '好，我來改' }] } }),
  ];
  if (withTool) rows.push(line({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Edit', input: { file_path: PROJ + '/Form.html' } }] } }));
  fs.writeFileSync(p, rows.join('\n') + '\n');
  return p;
}
function mock(name, obj) { const p = TMP + '/' + name + '.json'; fs.writeFileSync(p, typeof obj === 'string' ? obj : JSON.stringify(obj)); return p; }
function hook(mode, input, extraEnv) {
  return spawnSync(process.execPath, [SCRIPT, mode], { input: JSON.stringify(input), env: { ...baseEnv, ...extraEnv }, encoding: 'utf8' });
}
function waitFor(fn, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (fn()) return true; spawnSync(process.execPath, ['-e', 'setTimeout(()=>{},100)']); }
  return fn();
}
function logRows() { try { return fs.readFileSync(HOME + '/log.jsonl', 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse); } catch (e) { return []; } }

let passed = 0;
function test(name, fn) { fn(); passed++; console.log('ok -', name); }

const okJSON = { skip: false, entries: [{ kind: 'work', project_dir: PROJ, project_name: '測試專案', status_note: '- 改了 Form.html（未驗證）', memory_pending: '- 使用者拍板：「地址改選填」' }] };

// 1. 摘要：去掉 system-reminder、算得到動作
process.env.IDLE_DISTILL_ROOTS = ROOT;
const lib = require(SCRIPT);
test('buildDigest 去雜訊、統計動作', () => {
  const lines = fs.readFileSync(transcript('t1', true), 'utf8').trim().split('\n');
  const { digest, stats } = lib.buildDigest(lines);
  assert(!digest.includes('不要出現'));
  assert(digest.includes('【使用者】幫我改報名表'));
  assert.strictEqual(stats.toolUses, 1); assert.strictEqual(stats.writes, 1);
});
test('extractJSON 能從雜文字抓 JSON、壞的回 null', () => {
  assert.deepStrictEqual(lib.extractJSON('前言 {"skip":true} 後語').skip, true);
  assert.strictEqual(lib.extractJSON('沒有 json'), null);
  assert.strictEqual(lib.extractJSON('{"skip":false}'), null);
});
test('isUnderAllowed 擋允許範圍外的路徑', () => {
  assert(lib.isUnderAllowed(PROJ));
  assert(!lib.isUnderAllowed(TMP + '/外面'));
  assert(!lib.isUnderAllowed(ROOT + '-假冒'));
});

// 2. 倒數後被取消 → 不整理
test('arm 後 cancel → worker 醒來不做事', () => {
  const t = transcript('t2', true);
  hook('arm', { session_id: 'sess-cancel', transcript_path: t, cwd: ROOT }, { IDLE_DISTILL_DELAY_MS: '1500', IDLE_DISTILL_MOCK_CLAUDE: mock('m2', okJSON) });
  hook('cancel', { session_id: 'sess-cancel', transcript_path: t, cwd: ROOT });
  waitFor(() => false, 3000);
  assert(!logRows().some((r) => r.sid === 'sess-cancel'), '不該有紀錄');
});

// 3. 閒置滿時間 → 寫進 STATUS.md 與 MEMORY.md
test('arm 等滿 → 寫 STATUS／MEMORY（只追加）', () => {
  const t = transcript('t3', true);
  hook('arm', { session_id: 'sess-write', transcript_path: t, cwd: ROOT }, { IDLE_DISTILL_DELAY_MS: '500', IDLE_DISTILL_MOCK_CLAUDE: mock('m3', okJSON) });
  assert(waitFor(() => logRows().some((r) => r.sid === 'sess-write'), 8000), '等不到結果');
  const s = fs.readFileSync(PROJ + '/STATUS.md', 'utf8');
  assert(s.startsWith('# 測試專案 STATUS\n\n原本的內容\n'), '原內容被動到');
  assert(s.includes('## 🤖 自動整理紀錄') && s.includes('改了 Form.html（未驗證）'));
  assert(fs.readFileSync(PROJ + '/MEMORY.md', 'utf8').includes('地址改選填'));
  assert.strictEqual(logRows().find((r) => r.sid === 'sess-write').via, 'claude');
});

// 4. 同一段再跑 → 沒新內容不重複寫
test('沒有新對話 → skip，不重複寫', () => {
  const before = fs.readFileSync(PROJ + '/STATUS.md', 'utf8');
  hook('end', { session_id: 'sess-write', transcript_path: TMP + '/t3.jsonl', cwd: ROOT }, { IDLE_DISTILL_MOCK_CLAUDE: mock('m4', okJSON) });
  assert(waitFor(() => logRows().filter((r) => r.sid === 'sess-write').length >= 2, 8000));
  assert.strictEqual(logRows().filter((r) => r.sid === 'sess-write').pop().reason, 'no-new-lines');
  assert.strictEqual(fs.readFileSync(PROJ + '/STATUS.md', 'utf8'), before);
});

// 5. 只問答沒動作 → 不叫 AI
test('沒有任何工具動作 → 不叫 AI 直接 skip', () => {
  const t = transcript('t5', false);
  hook('end', { session_id: 'sess-qa', transcript_path: t, cwd: ROOT }, { IDLE_DISTILL_MOCK_CLAUDE: 'fail', IDLE_DISTILL_MOCK_CODEX: 'fail' });
  assert(waitFor(() => logRows().some((r) => r.sid === 'sess-qa'), 8000));
  assert.strictEqual(logRows().find((r) => r.sid === 'sess-qa').reason, 'no-tool-use');
});

// 6. Claude 失敗 → 改用 Codex；沒 STATUS.md 的專案 → 收件匣
test('Claude 失敗改 Codex，沒 STATUS.md 進收件匣', () => {
  const t = transcript('t6', true);
  const j = { skip: false, entries: [{ kind: 'work', project_dir: NOSTATUS, project_name: '沒有進度檔專案', status_note: '- 查了東西', memory_pending: '' }] };
  hook('end', { session_id: 'sess-codex', transcript_path: t, cwd: ROOT }, { IDLE_DISTILL_MOCK_CLAUDE: 'fail', IDLE_DISTILL_MOCK_CODEX: mock('m6', j) });
  assert(waitFor(() => logRows().some((r) => r.sid === 'sess-codex'), 8000));
  assert.strictEqual(logRows().find((r) => r.sid === 'sess-codex').via, 'codex');
  const inbox = fs.readFileSync(INBOX, 'utf8');
  assert(inbox.includes('沒有進度檔專案') && inbox.includes('此專案沒有 STATUS.md'));
  assert(!fs.existsSync(NOSTATUS + '/STATUS.md'), '不該自己建 STATUS.md');
});

// 6b. 沒交接卡 → 下次講話／開工時請 AI 問使用者；yes 建卡並從收件匣搬段落，no 之後不再問
test('沒有 STATUS.md → 開口時問；yes 建卡搬段落、no 不再問', () => {
  const card = (dir, ans) => JSON.parse(spawnSync(process.execPath, [SCRIPT, 'status-card', dir, ans], { env: baseEnv, encoding: 'utf8' }).stdout);
  const a1 = hook('cancel', { session_id: 'sess-ask-1', prompt: '繼續' }).stdout;
  assert(a1.includes('沒有進度檔專案') && a1.includes('status-card') && a1.includes(NOSTATUS), '講話時要提醒 AI 問');
  assert.strictEqual(hook('cancel', { session_id: 'sess-ask-1', prompt: '好' }).stdout, '', '同一段對話只問一次');
  assert(hook('session', { session_id: 'sess-ask-2' }).stdout.includes('沒有進度檔專案'), '新對話開工再問');
  const r = card(NOSTATUS, 'yes');
  assert.strictEqual(r.result, 'created'); assert.strictEqual(r.moved, 1);
  const s = fs.readFileSync(NOSTATUS + '/STATUS.md', 'utf8');
  assert(s.startsWith('# 沒有進度檔專案 STATUS') && s.includes('## 🤖 自動整理紀錄') && s.includes('查了東西'));
  assert(!fs.readFileSync(INBOX, 'utf8').includes('此專案沒有 STATUS.md：' + NOSTATUS), '收件匣該段要搬走');
  assert.strictEqual(hook('session', { session_id: 'sess-ask-3' }).stdout, '', '建好就不再問');
  // no：記住不再問
  const NO2 = ROOT + '/不要交接卡專案'; fs.mkdirSync(NO2, { recursive: true });
  const j = { skip: false, entries: [{ kind: 'work', project_dir: NO2, project_name: '不要交接卡專案', status_note: '- 做了事', memory_pending: '' }] };
  hook('end', { session_id: 'sess-no2', transcript_path: transcript('t6b', true), cwd: ROOT }, { IDLE_DISTILL_MOCK_CLAUDE: mock('m6b', j) });
  assert(waitFor(() => logRows().some((x) => x.sid === 'sess-no2'), 8000));
  assert(hook('session', { session_id: 'sess-ask-4' }).stdout.includes('不要交接卡專案'));
  assert.strictEqual(card(NO2, 'no').result, 'declined');
  hook('end', { session_id: 'sess-no3', transcript_path: transcript('t6c', true), cwd: ROOT }, { IDLE_DISTILL_MOCK_CLAUDE: mock('m6c', j) });
  assert(waitFor(() => logRows().some((x) => x.sid === 'sess-no3'), 8000));
  assert.strictEqual(hook('session', { session_id: 'sess-ask-5' }).stdout, '', '說不要就不再問');
  assert(!fs.existsSync(NO2 + '/STATUS.md'));
});

// 7. 範圍外路徑 → 不寫過去，進收件匣
test('AI 給範圍外路徑 → 不寫，進收件匣', () => {
  const outside = TMP + '/outside'; fs.mkdirSync(outside, { recursive: true }); fs.writeFileSync(outside + '/STATUS.md', 'x\n');
  const t = transcript('t7', true);
  hook('end', { session_id: 'sess-outside', transcript_path: t, cwd: ROOT }, { IDLE_DISTILL_MOCK_CLAUDE: mock('m7', { skip: false, entries: [{ kind: 'work', project_dir: outside, status_note: '- 不該寫到外面' }] }) });
  assert(waitFor(() => logRows().some((r) => r.sid === 'sess-outside'), 8000));
  assert.strictEqual(fs.readFileSync(outside + '/STATUS.md', 'utf8'), 'x\n');
  assert(fs.readFileSync(INBOX, 'utf8').includes('不該寫到外面'));
});

// 7b. 沒 STATUS.md 但有 CLAUDE.md（未遷移專案的「目前進度」在這）→ 寫進 CLAUDE.md，不進收件匣
function transcriptAt(name, file) {
  const p = TMP + '/' + name + '.jsonl';
  const rows = [
    line({ type: 'user', cwd: ROOT, message: { role: 'user', content: '幫我改東西' } }),
    line({ type: 'assistant', message: { content: [{ type: 'text', text: '好' }] } }),
    line({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Edit', input: { file_path: file } }] } }),
  ];
  fs.writeFileSync(p, rows.join('\n') + '\n');
  return p;
}
test('沒 STATUS.md 但有 CLAUDE.md → 寫進 CLAUDE.md，不進收件匣', () => {
  const OLD = ROOT + '/客戶A/舊制專案'; fs.mkdirSync(OLD, { recursive: true });
  fs.writeFileSync(OLD + '/CLAUDE.md', '# 舊制專案\n\n## 目前進度\n舊的\n');
  const inboxBefore = fs.existsSync(INBOX) ? fs.readFileSync(INBOX, 'utf8') : '';
  const t = transcriptAt('t7b', OLD + '/Code.gs');
  const j = { skip: false, entries: [{ kind: 'work', project_dir: OLD, project_name: '舊制專案', status_note: '- 改了 Code.gs（未驗證）', memory_pending: '' }] };
  hook('end', { session_id: 'sess-claudemd', transcript_path: t, cwd: ROOT }, { IDLE_DISTILL_MOCK_CLAUDE: mock('m7b', j) });
  assert(waitFor(() => logRows().some((r) => r.sid === 'sess-claudemd'), 8000));
  const c = fs.readFileSync(OLD + '/CLAUDE.md', 'utf8');
  assert(c.includes('## 🤖 自動整理紀錄') && c.includes('改了 Code.gs'), 'CLAUDE.md 要收到進度');
  assert(!fs.existsSync(OLD + '/STATUS.md'), '不該自己建 STATUS.md');
  const added = fs.readFileSync(INBOX, 'utf8').slice(inboxBefore.length);
  assert(!added.includes('改了 Code.gs'), '不該進收件匣');
});

// 7c. STATUS.md 在更深一層子資料夾（元件包那種）→ 寫進深層卡，不進收件匣
test('STATUS.md 在深一層子資料夾 → 寫進深層卡', () => {
  const CONTAINER = ROOT + '/客戶A/_容器';
  const DEEP = CONTAINER + '/元件/深層卡'; fs.mkdirSync(DEEP, { recursive: true });
  fs.writeFileSync(DEEP + '/STATUS.md', '# 深層卡 STATUS\n\n原本\n');
  const inboxBefore = fs.existsSync(INBOX) ? fs.readFileSync(INBOX, 'utf8') : '';
  const t = transcriptAt('t7c', DEEP + '/SPEC.md');
  // AI 照專案索引只指到容器層，真正動到的檔在更深一層
  const j = { skip: false, entries: [{ kind: 'work', project_dir: CONTAINER, project_name: '容器', status_note: '- 做了第 2 包（未驗證）', memory_pending: '' }] };
  hook('end', { session_id: 'sess-deep', transcript_path: t, cwd: ROOT }, { IDLE_DISTILL_MOCK_CLAUDE: mock('m7c', j) });
  assert(waitFor(() => logRows().some((r) => r.sid === 'sess-deep'), 8000));
  const s = fs.readFileSync(DEEP + '/STATUS.md', 'utf8');
  assert(s.includes('## 🤖 自動整理紀錄') && s.includes('做了第 2 包'), '深層卡要收到進度');
  assert(!fs.existsSync(CONTAINER + '/STATUS.md'), '容器層不該被建卡');
  const added = fs.readFileSync(INBOX, 'utf8').slice(inboxBefore.length);
  assert(!added.includes('做了第 2 包'), '不該進收件匣');
});

// 8. 兩個都失敗 → 排隊；SessionStart 提醒並重試成功後清掉
test('兩個 AI 都失敗 → 排隊，下次開工重試', () => {
  const t = transcript('t8', true);
  hook('end', { session_id: 'sess-queue', transcript_path: t, cwd: ROOT }, { IDLE_DISTILL_MOCK_CLAUDE: 'fail', IDLE_DISTILL_MOCK_CODEX: 'fail' });
  assert(waitFor(() => fs.existsSync(HOME + '/queue/sess-queue.json'), 8000), '沒排隊');
  const r = hook('session', {}, { IDLE_DISTILL_MOCK_CLAUDE: mock('m8', okJSON) });
  assert(r.stdout.includes('有 1 段對話'), '開工沒提醒：' + r.stdout);
  assert(waitFor(() => !fs.existsSync(HOME + '/queue/sess-queue.json'), 8000), '重試後沒清掉');
  assert.strictEqual(logRows().filter((x) => x.sid === 'sess-queue').pop().result, 'written');
});

// 9. 被叫出去的 AI 自己不觸發
test('IDLE_DISTILL_CHILD=1 → 什麼都不做', () => {
  const t = transcript('t9', true);
  hook('end', { session_id: 'sess-child', transcript_path: t, cwd: ROOT }, { IDLE_DISTILL_CHILD: '1', IDLE_DISTILL_MOCK_CLAUDE: mock('m9', okJSON) });
  waitFor(() => false, 1500);
  assert(!fs.existsSync(HOME + '/state/sess-child.json'));
});

// 9b. AI 標成只是查看（lookup）或沒標 → 不寫
test('kind=lookup／沒標 kind → 不寫入任何檔', () => {
  const before = fs.readFileSync(PROJ + '/STATUS.md', 'utf8');
  const t = transcript('t9b', true);
  const j = { skip: false, entries: [{ kind: 'lookup', project_dir: PROJ, status_note: '- 只是查看' }, { project_dir: PROJ, status_note: '- 沒標 kind' }] };
  const r = spawnSync(process.execPath, [SCRIPT, 'now', t], { env: { ...baseEnv, IDLE_DISTILL_MOCK_CLAUDE: mock('m9b', j) }, encoding: 'utf8' });
  assert.strictEqual(JSON.parse(r.stdout).result, 'skip');
  assert.strictEqual(fs.readFileSync(PROJ + '/STATUS.md', 'utf8'), before);
});

// 9c. 額度全用光 → 不經 AI 的機械紀錄當下就寫進專案 STATUS.md，同一段不重複抄
test('AI 全失敗 → 機械紀錄寫進 STATUS.md、不重複', () => {
  const t = transcript('t9c', true);
  const run = () => spawnSync(process.execPath, [SCRIPT, 'now', t], { env: { ...baseEnv, IDLE_DISTILL_MOCK_CLAUDE: 'fail', IDLE_DISTILL_MOCK_CODEX: 'fail' }, encoding: 'utf8' });
  const r1 = JSON.parse(run().stdout);
  assert.strictEqual(r1.result, 'failed');
  assert(r1.mechanical.some((x) => x.endsWith('測試專案/STATUS.md')), '要依改過的檔對到專案：' + JSON.stringify(r1.mechanical));
  const s = fs.readFileSync(PROJ + '/STATUS.md', 'utf8');
  const blk = s.slice(s.lastIndexOf('機械紀錄'));
  assert(blk.includes('`Form.html`') && blk.includes('幫我改報名表'));
  assert(!blk.includes('不要出現'), 'system-reminder 不能抄進去');
  const r2 = JSON.parse(run().stdout);
  assert.strictEqual(r2.mechanical.length, 0, '同一段不重複抄');
  assert.strictEqual(fs.readFileSync(PROJ + '/STATUS.md', 'utf8'), s);
  fs.unlinkSync(HOME + '/queue/t9c.json');
});

// 9d. 背景自己定時重試：額度恢復後補上正式版，不用等開工
test('背景定時重試，額度恢復後自動補正式版', () => {
  const t = transcript('t9d', true);
  const flip = mock('m9d', 'fail');
  hook('end', { session_id: 'sess-retry', transcript_path: t, cwd: ROOT }, { IDLE_DISTILL_MOCK_CLAUDE: flip, IDLE_DISTILL_MOCK_CODEX: 'fail', IDLE_DISTILL_RETRY_MS: '1500', IDLE_DISTILL_RETRY_TIMES: '5' });
  assert(waitFor(() => logRows().some((r) => r.sid === 'sess-retry' && r.result === 'failed-queued'), 8000), '第一次應該失敗');
  const mechTag = '對話 sess-ret；';
  assert(fs.readFileSync(PROJ + '/STATUS.md', 'utf8').includes(mechTag), '失敗時要先有機械紀錄');
  fs.writeFileSync(flip, JSON.stringify(okJSON)); // 額度恢復
  assert(waitFor(() => logRows().some((r) => r.sid === 'sess-retry' && r.trigger === 'retry' && r.result === 'written'), 10000), '重試沒補上');
  assert(!fs.existsSync(HOME + '/queue/sess-retry.json'), '補好要出隊');
  const s = fs.readFileSync(PROJ + '/STATUS.md', 'utf8');
  assert(!s.includes(mechTag), '正式版補上後，機械紀錄要拿掉');
  assert(s.includes('自動整理（對話 sess-ret）'), '正式版要在');
  assert(s.includes('對話 t9c；'), '別段對話的機械紀錄不能動到');
  assert(s.startsWith('# 測試專案 STATUS\n\n原本的內容\n'), '原內容被動到');
  assert.strictEqual(logRows().filter((r) => r.sid === 'sess-retry').pop().replaced, 1);
});

// 9e. 說「收工」→ 這一則回完立刻整理；一般的話照舊等 5 分鐘
test('說收工／收尾 → 回完立刻整理；一般話照舊倒數', () => {
  const env5m = { IDLE_DISTILL_DELAY_MS: '300000', IDLE_DISTILL_MOCK_CLAUDE: mock('m9e', okJSON) };
  const t = transcript('t9e', true);
  const said = hook('cancel', { session_id: 'sess-close', transcript_path: t, cwd: ROOT, prompt: '好，今天先收工' }, env5m);
  assert(said.stdout.includes('偵測到收工'), '要提示：' + said.stdout);
  hook('arm', { session_id: 'sess-close', transcript_path: t, cwd: ROOT }, env5m);
  assert(waitFor(() => logRows().some((r) => r.sid === 'sess-close' && r.trigger === 'closing' && r.result === 'written'), 8000), '收工沒立刻整理');
  const t2 = transcript('t9e2', true);
  const normal = hook('cancel', { session_id: 'sess-normal', transcript_path: t2, cwd: ROOT, prompt: '幫我改報名表的標題' }, env5m);
  assert.strictEqual(normal.stdout, '');
  hook('arm', { session_id: 'sess-normal', transcript_path: t2, cwd: ROOT }, env5m);
  waitFor(() => false, 2000);
  assert(!logRows().some((r) => r.sid === 'sess-normal'), '一般話不該立刻整理');
  assert.strictEqual(readState('sess-normal').trigger, 'idle');
  // 收工旗標只用一次：下一輪回完恢復正常倒數
  hook('arm', { session_id: 'sess-close', transcript_path: t, cwd: ROOT }, env5m);
  assert.strictEqual(readState('sess-close').trigger, 'idle');
});
function readState(sid) { return JSON.parse(fs.readFileSync(HOME + '/state/' + sid + '.json', 'utf8')); }

// 9f. Notion「現況」欄：有 STATUS 的 work 專案才寫；主對話自己改過就不蓋；only 名單外不寫；沒開就完全不叫
test('Notion 現況：寫入／主對話優先／名單外跳過／沒開不叫', () => {
  const rec = TMP + '/notion-calls.jsonl';
  const nowJSON = { skip: false, entries: [{ ...okJSON.entries[0], memory_pending: '', now_line: '報名表改好了，STATUS.md 已更新｜能用｜不用你動手' }] };
  const nenv = { IDLE_DISTILL_NOTION: 'on', IDLE_DISTILL_NOTION_DS: 'collection://test', IDLE_DISTILL_MOCK_NOTION: rec, IDLE_DISTILL_MOCK_CLAUDE: mock('m9f', nowJSON) };
  const calls = () => { try { return fs.readFileSync(rec, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse); } catch (e) { return []; } };
  const run = (name, extra) => JSON.parse(spawnSync(process.execPath, [SCRIPT, 'now', transcript(name, true)], { env: { ...baseEnv, ...nenv, ...extra }, encoding: 'utf8' }).stdout);
  // 1) 寫入：日期開頭、檔名轉白話、第二次走快取
  let out = run('t9f1', {});
  assert.strictEqual(out.notion[0].result, 'updated');
  assert.strictEqual(calls().length, 1);
  assert(/^\d\d\/\d\d 報名表改好了，STATUS 進度檔 已更新｜能用｜不用你動手$/.test(calls()[0].line), calls()[0].line);
  assert.strictEqual(calls()[0].cached, '');
  run('t9f1b', {});
  assert.strictEqual(calls()[1].cached, 'mock://測試專案', '第二次要用快取的專案列');
  // 2) 主對話這段已經改過「現況」→ 不叫
  const t = transcript('t9f2', true);
  fs.appendFileSync(t, line({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'mcp__notion2__notion-update-page', input: { command: 'update_properties', properties: { '現況': '主對話寫的' } } }] } }) + '\n');
  out = JSON.parse(spawnSync(process.execPath, [SCRIPT, 'now', t], { env: { ...baseEnv, ...nenv }, encoding: 'utf8' }).stdout);
  assert.strictEqual(out.notion[0].reason, 'main-session-updated');
  assert.strictEqual(calls().length, 2);
  // 3) only 名單外 → 跳過
  out = run('t9f3', { IDLE_DISTILL_NOTION_ONLY: ROOT + '/別的專案' });
  assert.strictEqual(out.notion[0].reason, 'not-in-only-list');
  // 4) 沒開 → 完全不叫、不出現 notion 結果
  out = run('t9f4', { IDLE_DISTILL_NOTION: 'off' });
  assert.deepStrictEqual(out.notion, []);
  assert.strictEqual(calls().length, 2);
  // 5) Notion 失敗不影響 STATUS 寫入
  out = run('t9f5', { IDLE_DISTILL_MOCK_NOTION: 'fail' });
  assert.strictEqual(out.result, 'written'); assert.strictEqual(out.notion[0].result, 'error');
});

// 9g. STATUS 太肥 → 出留／砍提案（只提案、絕不改 STATUS）
const FAT = ROOT + '/客戶A/肥專案';
function fatStatus() {
  const rows = ['# 肥專案 STATUS', '', '## 目標與範圍', '做報名表', '', '## 2026-12-09 舊流水帳'];
  for (let i = 0; i < 120; i++) rows.push('- 做好在跑的流水帳 ' + i);
  rows.push('', '## 🤖 自動整理紀錄（舊）');
  for (let i = 0; i < 100; i++) rows.push('- 舊自動紀錄 ' + i);
  rows.push('', '## 下一步', '- 還沒驗的東西（未驗證）');
  return rows.join('\n') + '\n';
}
function trimRun(name, extra) {
  const j = { skip: false, entries: [{ kind: 'work', project_dir: FAT, project_name: '肥專案', status_note: '- 又改了一點（未驗證）', memory_pending: '' }] };
  const r = spawnSync(process.execPath, [SCRIPT, 'now', transcriptAt(name, FAT + '/Form.html')], { env: { ...baseEnv, IDLE_DISTILL_MOCK_CLAUDE: mock('m-' + name, j), ...extra }, encoding: 'utf8' });
  return JSON.parse(r.stdout);
}
const trimFile = () => { try { return JSON.parse(fs.readFileSync(HOME + '/trim-proposals.json', 'utf8')); } catch (e) { return null; } };
test('isFatStatus：超過 maxLines 才算肥', () => {
  const f = TMP + '/fat-test.md';
  fs.writeFileSync(f, new Array(201).fill('x').join('\n') + '\n');
  assert.strictEqual(lib.isFatStatus(f, 200), true);
  fs.writeFileSync(f, new Array(200).fill('x').join('\n') + '\n');
  assert.strictEqual(lib.isFatStatus(f, 200), false);
  assert.strictEqual(lib.isFatStatus(TMP + '/不存在.md', 200), false);
});
test('肥 STATUS：trim 關掉／AI 失敗 → 不產提案，也不影響既有整理與內容', () => {
  fs.mkdirSync(FAT, { recursive: true });
  fs.writeFileSync(FAT + '/STATUS.md', fatStatus());
  const prop = { cut: [{ heading: '## 2026-12-09 舊流水帳', reason: '做好在跑，git 有存', lines: 1 }], keep_note: '留骨架' };
  let out = trimRun('t9g1', { IDLE_DISTILL_TRIM: 'off', IDLE_DISTILL_MOCK_TRIM: mock('mt1', prop) });
  assert.strictEqual(out.result, 'written'); assert.strictEqual(out.trim[0].reason, 'trim-off');
  assert(!trimFile() || !Object.keys(trimFile().pending).length, 'trim 關掉不該產');
  out = trimRun('t9g2', { IDLE_DISTILL_MOCK_TRIM: 'fail' });
  assert.strictEqual(out.result, 'written', 'AI 失敗不能影響既有整理');
  assert.strictEqual(out.trim[0].result, 'error');
  assert(!trimFile() || !Object.keys(trimFile().pending).length, 'AI 失敗不該產');
  const s = fs.readFileSync(FAT + '/STATUS.md', 'utf8');
  assert(s.includes('又改了一點（未驗證）') && s.includes('做好在跑的流水帳 119') && s.includes('舊自動紀錄 99'), '整理要寫進去、原內容一行不少');
  assert(logRows().some((r) => r.result === 'trim-error'), '失敗要記 log');
});
test('肥 STATUS：產出 pending 提案（擋掉編造標題與第一層標題），已有 pending 不重複產', () => {
  const prop = { cut: [
    { heading: '## 2026-12-09 舊流水帳', reason: '做好在跑，git 有存', lines: 12 },
    { heading: '## 🤖 自動整理紀錄（舊）', reason: '舊自動紀錄' },
    { heading: '## 根本不存在的標題', reason: '編的' },
    { heading: '# 肥專案 STATUS', reason: '不准砍檔名標題' },
    { heading: '## 2026-12-09 舊流水帳', reason: '重複' },
  ], keep_note: '保留了目標／下一步' };
  let out = trimRun('t9g3', { IDLE_DISTILL_MOCK_TRIM: mock('mt2', prop) });
  assert.strictEqual(out.trim[0].result, 'proposed');
  const key = Object.keys(trimFile().pending)[0];
  const p = trimFile().pending[key];
  assert.strictEqual(p.name, '肥專案'); assert(p.statusPath.endsWith('肥專案/STATUS.md'));
  assert.deepStrictEqual(p.cut.map((c) => c.heading), ['## 2026-12-09 舊流水帳', '## 🤖 自動整理紀錄（舊）']);
  assert.strictEqual(p.cut[0].lines, 122, '行數由腳本實際計算');
  assert.strictEqual(p.keep_note, '保留了目標／下一步'); assert.deepStrictEqual(p.asked, []);
  const sBefore = fs.readFileSync(FAT + '/STATUS.md', 'utf8');
  assert(sBefore.includes('做好在跑的流水帳 0') && sBefore.includes('## 下一步'), '提案階段不能刪任何內容');
  assert(!fs.readdirSync(FAT).some((n) => n.includes('.bak')), '不產 .bak');
  // 再跑一次：換成別的內容，pending 要原封不動（不重複燒 AI）
  const at = p.proposedAt;
  out = trimRun('t9g4', { IDLE_DISTILL_MOCK_TRIM: mock('mt3', { cut: [{ heading: '## 下一步', reason: '換內容' }], keep_note: 'x' }) });
  assert.strictEqual(out.trim[0].reason, 'pending-exists');
  assert.strictEqual(trimFile().pending[key].proposedAt, at);
  assert.strictEqual(trimFile().pending[key].cut.length, 2);
});
test('不肥的 STATUS 不叫 AI、不產提案', () => {
  const before = JSON.stringify(trimFile());
  const out = JSON.parse(spawnSync(process.execPath, [SCRIPT, 'now', transcript('t9g5', true)], { env: { ...baseEnv, IDLE_DISTILL_MOCK_CLAUDE: mock('m9g5', okJSON), IDLE_DISTILL_MOCK_TRIM: 'fail' }, encoding: 'utf8' }).stdout);
  assert.strictEqual(out.result, 'written'); assert.strictEqual(out.trim[0].reason, 'not-fat');
  assert.strictEqual(JSON.stringify(trimFile()), before);
});

// 9h. 第 2 包：同意入口（只問開著的專案）＋套用（先備份再砍）＋冷卻
const keyOfT = (d) => fwd(path.resolve(d)).replace(/\/+$/, '').toLowerCase();
const CUT1 = '## 2026-12-09 舊流水帳'; const CUT2 = '## 🤖 自動整理紀錄（舊）';
function mkTrimProj(name, sid) {
  const d = ROOT + '/客戶A/' + name; fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(d + '/STATUS.md', fatStatus());
  const f = trimFile() || { pending: {}, cooldown: {} };
  f.pending = f.pending || {};
  f.pending[keyOfT(d)] = { dir: d, name, statusPath: d + '/STATUS.md', sid: sid || '', proposedAt: new Date().toISOString(), totalLines: fatStatus().replace(/\n$/, '').split('\n').length,
    cut: [{ heading: CUT1, reason: '做好在跑', lines: 122 }, { heading: CUT2, reason: '舊自動紀錄', lines: 102 }], keep_note: '留骨架', asked: [] };
  fs.writeFileSync(HOME + '/trim-proposals.json', JSON.stringify(f));
  return d;
}
const apply = (d, a) => JSON.parse(spawnSync(process.execPath, [SCRIPT, 'trim-apply', d, a], { env: baseEnv, encoding: 'utf8' }).stdout);
const baks = (d) => fs.readdirSync(d).filter((n) => n.startsWith('STATUS.md.bak-'));
test('trimAskText：只問「這段對話生出來的」提案（用 sid，不看 cwd），出表格，只問一次、最多 ASK_MAX 段', () => {
  const A = mkTrimProj('同意A', 'ta-1'); const B = mkTrimProj('同意B', 'ta-other');
  const none = hook('session', { session_id: 'ta-0', cwd: A }).stdout;
  assert(!none.includes('trim-apply'), 'sid 不符就不問，就算 cwd 剛好是該專案');
  const o1 = hook('session', { session_id: 'ta-1', cwd: ROOT }).stdout;
  assert(o1.includes(CUT1) && o1.includes('| 122 |') && o1.includes(CUT2), 'cwd 在 projects 根目錄也要問到');
  assert(o1.includes('trim-apply "' + A + '" yes') && o1.includes('trim-apply "' + A + '" no'));
  assert(o1.includes('.bak-') && o1.includes('砍前') && o1.includes('砍後約剩'));
  assert(!o1.includes('同意B') && !o1.includes(B), '不可夾帶別的 sid 的提案');
  assert(!hook('session', { session_id: 'ta-1', cwd: ROOT }).stdout.includes('trim-apply'), '同一段對話只問一次');
  const f = trimFile(); f.pending[keyOfT(A)].asked = ['x1', 'x2', 'x3']; fs.writeFileSync(HOME + '/trim-proposals.json', JSON.stringify(f));
  assert(!hook('cancel', { session_id: 'ta-1', prompt: '繼續' }).stdout.includes('trim-apply'), '已達 ASK_MAX 不再問');
  const C = mkTrimProj('同意C', 'ta-2');
  assert(hook('cancel', { session_id: 'ta-2', prompt: '繼續' }).stdout.includes('trim-apply "' + C + '"'), 'cancel 模式用 sid 就問得到（不需要 cwd）');
  assert.strictEqual(fs.readFileSync(A + '/STATUS.md', 'utf8'), fatStatus(), '問不能動 STATUS');
});
test('proposeTrim 產生的提案帶 sid，之後該 sid 才被問', () => {
  const D = ROOT + '/客戶A/綁sid'; fs.mkdirSync(D, { recursive: true }); fs.writeFileSync(D + '/STATUS.md', fatStatus());
  const j = { skip: false, entries: [{ kind: 'work', project_dir: D, project_name: '綁sid', status_note: '- x（未驗證）', memory_pending: '' }] };
  hook('end', { session_id: 'sess-bind', transcript_path: transcriptAt('t9h0', D + '/Form.html'), cwd: ROOT }, { IDLE_DISTILL_MOCK_CLAUDE: mock('m-bind', j), IDLE_DISTILL_MOCK_TRIM: mock('mb', { cut: [{ heading: CUT1, reason: 'r' }], keep_note: 'k' }) });
  assert(waitFor(() => (trimFile() || { pending: {} }).pending[keyOfT(D)], 8000), '提案要產出');
  assert.strictEqual(trimFile().pending[keyOfT(D)].sid, 'sess-bind');
  assert(hook('session', { session_id: 'sess-bind', cwd: ROOT }).stdout.includes('trim-apply "' + D + '"'));
  assert(!hook('session', { session_id: 'sess-else', cwd: D }).stdout.includes('trim-apply'));
});
test('trimApply yes：先備份、STATUS 變短、指定段落消失、骨架還在、pending 清掉、設冷卻', () => {
  const D = mkTrimProj('套用Y'); const orig = fs.readFileSync(D + '/STATUS.md', 'utf8');
  const r = apply(D, 'yes');
  assert.strictEqual(r.result, 'trimmed'); assert.strictEqual(r.cutCount, 2);
  const b = baks(D); assert.strictEqual(b.length, 1);
  assert(/^STATUS\.md\.bak-\d{4}-\d{2}-\d{2}_\d{2}-\d{2}$/.test(b[0]), '備份檔名安全：' + b[0]);
  assert.strictEqual(fs.readFileSync(D + '/' + b[0], 'utf8'), orig, '備份＝砍前原樣');
  const s = fs.readFileSync(D + '/STATUS.md', 'utf8');
  assert(!s.includes(CUT1) && !s.includes('流水帳 5') && !s.includes(CUT2) && !s.includes('舊自動紀錄 5'));
  assert(s.includes('# 肥專案 STATUS') && s.includes('## 目標與範圍') && s.includes('做報名表') && s.includes('## 下一步') && s.includes('還沒驗的東西'), '骨架要留');
  assert(!/\n\n\n/.test(s) && s.endsWith('\n') && !s.endsWith('\n\n'), '不留連續空行');
  assert(r.after < r.before && r.after === s.replace(/\n$/, '').split('\n').length);
  const f = trimFile(); assert(!f.pending[keyOfT(D)], 'pending 清掉'); assert.strictEqual(f.cooldown[keyOfT(D)].lines, r.after);
  assert.strictEqual(apply(D, 'yes').result, 'error', '沒有提案不能再砍');
});
test('trimApply no：pending 清掉、設冷卻、STATUS 與備份都不動', () => {
  const D = mkTrimProj('套用N');
  const r = apply(D, 'no'); assert.strictEqual(r.result, 'declined');
  assert.strictEqual(fs.readFileSync(D + '/STATUS.md', 'utf8'), fatStatus()); assert.strictEqual(baks(D).length, 0);
  const f = trimFile(); assert(!f.pending[keyOfT(D)]); assert.strictEqual(f.cooldown[keyOfT(D)].lines, fatStatus().replace(/\n$/, '').split('\n').length);
});
test('trimApply 失效：部分標題被改掉就跳過；全部失效回 stale 且不動 STATUS、不備份', () => {
  const D = mkTrimProj('失效');
  fs.writeFileSync(D + '/STATUS.md', fatStatus().replace(CUT1, '## 已改名的分段'));
  const r = apply(D, 'yes'); assert.strictEqual(r.result, 'trimmed'); assert.strictEqual(r.cutCount, 1);
  const s = fs.readFileSync(D + '/STATUS.md', 'utf8');
  assert(s.includes('## 已改名的分段') && s.includes('流水帳 5') && !s.includes(CUT2), '只砍還在的那段');
  const E = mkTrimProj('全失效');
  const changed = fatStatus().replace(CUT1, '## 甲').replace(CUT2, '## 乙'); fs.writeFileSync(E + '/STATUS.md', changed);
  const r2 = apply(E, 'yes'); assert.strictEqual(r2.result, 'stale');
  assert.strictEqual(fs.readFileSync(E + '/STATUS.md', 'utf8'), changed); assert.strictEqual(baks(E).length, 0);
  assert(!trimFile().pending[keyOfT(E)], 'stale 要清掉 pending');
});
test('trimApply 擋掉允許範圍外的路徑', () => {
  const D = mkTrimProj('範圍外'); const out = fwd(fs.mkdtempSync(path.join(os.tmpdir(), 'idle-out-'))); fs.writeFileSync(out + '/STATUS.md', fatStatus());
  const f = trimFile(); f.pending[keyOfT(D)].statusPath = out + '/STATUS.md'; fs.writeFileSync(HOME + '/trim-proposals.json', JSON.stringify(f));
  assert.strictEqual(apply(D, 'yes').result, 'error'); assert.strictEqual(fs.readFileSync(out + '/STATUS.md', 'utf8'), fatStatus());
  fs.rmSync(out, { recursive: true, force: true });
});
test('冷卻：行數沒再變長就不叫 AI；變長才重新提案；AI 說不用砍也記冷卻', () => {
  const D = ROOT + '/客戶A/冷卻'; fs.mkdirSync(D, { recursive: true }); fs.writeFileSync(D + '/STATUS.md', fatStatus());
  const run = (name, extra) => JSON.parse(spawnSync(process.execPath, [SCRIPT, 'now', transcriptAt(name, D + '/Form.html')], { env: { ...baseEnv, IDLE_DISTILL_MOCK_CLAUDE: mock('m-' + name, { skip: false, entries: [{ kind: 'work', project_dir: D, project_name: '冷卻', status_note: '- x（未驗證）', memory_pending: '' }] }), ...extra }, encoding: 'utf8' }).stdout);
  // AI 說不用砍 → 記冷卻
  let o = run('t9h1', { IDLE_DISTILL_MOCK_TRIM: mock('mc1', { cut: [], keep_note: '都要留' }) });
  assert.strictEqual(o.trim[0].reason, 'no-valid-cut'); assert(trimFile().cooldown[keyOfT(D)], '要記冷卻');
  // 冷卻中：mock 設 fail，若有叫 AI 會變 error；沒叫就是 cooldown。（寫入整理後行數會多幾行，所以先把冷卻行數調高到涵蓋）
  const f = trimFile(); f.cooldown[keyOfT(D)].lines += 50; fs.writeFileSync(HOME + '/trim-proposals.json', JSON.stringify(f));
  o = run('t9h2', { IDLE_DISTILL_MOCK_TRIM: 'fail' });
  assert.strictEqual(o.trim[0].reason, 'cooldown'); assert.strictEqual(o.trim[0].result, 'skip');
  // 行數又長超過 → 重新提案（這次 AI 給有效砍項）
  const f2 = trimFile(); f2.cooldown[keyOfT(D)].lines = 10; fs.writeFileSync(HOME + '/trim-proposals.json', JSON.stringify(f2));
  o = run('t9h3', { IDLE_DISTILL_MOCK_TRIM: mock('mc3', { cut: [{ heading: CUT1, reason: 'r' }], keep_note: 'k' }) });
  assert.strictEqual(o.trim[0].result, 'proposed');
  // 清 pending 不清冷卻：no 之後 cooldown 仍在
  apply(D, 'no'); assert(trimFile().cooldown[keyOfT(D)]);
});

// 9i. 每天第一次開工掃一次：30 天沒動＝完成不掃；超過行數或有 14 天前的舊段落才提案；一天最多 dailyMax 次 AI
const z2 = (n) => String(n).padStart(2, '0');
const ymd = (d) => d.getFullYear() + '-' + z2(d.getMonth() + 1) + '-' + z2(d.getDate());
const daysAgo = (n) => new Date(Date.now() - n * 86400000);
const OLDH = '### ' + ymd(daysAgo(20)) + ' 10:00 自動整理（對話 abc）';
const NEWH = '### ' + ymd(daysAgo(2)) + ' 10:00 自動整理（對話 def）';
test('staleHeadings：只認 2～6 層標題上的日期、程式碼框裡不算、超過天數才算舊', () => {
  const lines = ['# ' + ymd(daysAgo(99)) + ' 檔名標題', '## 現況', OLDH, '- x', NEWH, '```', '## ' + ymd(daysAgo(50)) + ' 框裡的', '```', '## ' + ymd(daysAgo(30)).split('-').join('/') + ' 斜線日期', '- 內文 ' + ymd(daysAgo(40))];
  assert.deepStrictEqual(lib.staleHeadings(lines, 14), [OLDH, '## ' + ymd(daysAgo(30)).split('-').join('/') + ' 斜線日期']);
  assert.deepStrictEqual(lib.staleHeadings(lines, 60), []);
});
const SROOT = TMP + '/scanroot'; const SHOME = TMP + '/scanhome';
const sEnv = { ...baseEnv, IDLE_DISTILL_HOME: SHOME, IDLE_DISTILL_ROOTS: SROOT, IDLE_DISTILL_TRIM_SCAN: 'on' };
const sTrim = () => { try { return JSON.parse(fs.readFileSync(SHOME + '/trim-proposals.json', 'utf8')); } catch (e) { return null; } };
const scan = (extra, force) => JSON.parse(spawnSync(process.execPath, [SCRIPT, 'trim-scan', '--print', ...(force ? ['--force'] : [])], { env: { ...sEnv, ...extra }, encoding: 'utf8' }).stdout);
function mkScanProj(rel, body, ageDays) {
  const d = SROOT + '/' + rel; fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(d + '/STATUS.md', body);
  if (ageDays) { const t = daysAgo(ageDays); fs.utimesSync(d + '/STATUS.md', t, t); }
  return d;
}
const staleBody = (name) => ['# ' + name, '', '## 現況', '- 進行中', '', OLDH, '- 舊流水帳', '', NEWH, '- 新的', ''].join('\n');
const fatBody = (name) => ['# ' + name, '', '## 現況'].concat(new Array(230).fill('- 一行')).join('\n') + '\n';
test('每日掃描：只挑「30 天內有更新」且（太肥或有舊段落）的；隱藏與 node_modules 資料夾不掃', () => {
  const A = mkScanProj('舊段落', staleBody('舊段落'));
  const B = mkScanProj('太肥', fatBody('太肥'));
  mkScanProj('完成了', staleBody('完成了') + fatBody('x'), 40);
  mkScanProj('乾淨', ['# 乾淨', '', NEWH, '- 新的'].join('\n') + '\n');
  mkScanProj('.bat-worktrees/abc', staleBody('隱藏'));
  mkScanProj('node_modules/pkg', staleBody('套件'));
  mkScanProj('打包/desktop-dist-v1/source', staleBody('打包複本'));
  fs.mkdirSync(SHOME, { recursive: true }); fs.writeFileSync(SHOME + '/config.json', JSON.stringify({ trim: { skipDirs: ['desktop-dist-*'] } }));
  assert(lib.listStatusFiles([SROOT]).every((f) => !f.includes('/.bat-worktrees/') && !f.includes('/node_modules/')));
  const r = scan({ IDLE_DISTILL_MOCK_TRIM: mock('ms1', { cut: [{ heading: OLDH, reason: '舊流水帳' }], keep_note: '留現況' }) });
  assert.strictEqual(r.result, 'scanned'); assert.strictEqual(r.candidates, 2, JSON.stringify(r));
  assert.strictEqual(r.done[0].file, A + '/STATUS.md', '舊段落多的排前面');
  assert.strictEqual(r.calls, 2, '太肥那份 AI 找不到可砍的標題也算一次');
  const p = sTrim().pending[keyOfT(A)];
  assert(p && p.sid === '' && p.why === 'stale' && p.staleCount === 1 && p.cut[0].heading === OLDH);
  assert(!sTrim().pending[keyOfT(B)] && sTrim().cooldown[keyOfT(B)], 'B 沒可砍 → 記冷卻');
  assert.strictEqual(fs.readFileSync(A + '/STATUS.md', 'utf8'), staleBody('舊段落'), '掃描只提案，不動 STATUS');
  assert.strictEqual(sTrim().scan.date, ymd(new Date()));
  assert.strictEqual(scan({ IDLE_DISTILL_MOCK_TRIM: 'fail' }).reason, 'already-today', '同一天不掃第二次');
});
test('每日掃描：一天最多 dailyMax 次 AI；AI 失敗就停；問過的 14 天內不再問', () => {
  fs.writeFileSync(SHOME + '/trim-proposals.json', JSON.stringify({ pending: {}, cooldown: {}, scan: {} }));
  let r = scan({ IDLE_DISTILL_TRIM_DAILY_MAX: '1', IDLE_DISTILL_MOCK_TRIM: mock('ms2', { cut: [{ heading: OLDH, reason: 'r' }], keep_note: 'k' }) }, true);
  assert.strictEqual(r.calls, 1); assert.strictEqual(r.done.length, 1);
  fs.writeFileSync(SHOME + '/trim-proposals.json', JSON.stringify({ pending: {}, cooldown: {}, scan: {} }));
  r = scan({ IDLE_DISTILL_MOCK_TRIM: 'fail' }, true);
  assert.strictEqual(r.done.length, 1, 'AI 失敗（多半額度用完）今天就停'); assert.strictEqual(r.done[0].result, 'error');
  // 拒絕後檔案又長了幾行：一般整理照行數冷卻會解除，但每日掃描 14 天內不再問
  fs.writeFileSync(SHOME + '/trim-proposals.json', JSON.stringify({ pending: {}, cooldown: {}, scan: {} }));
  scan({ IDLE_DISTILL_MOCK_TRIM: mock('ms3', { cut: [{ heading: OLDH, reason: 'r' }], keep_note: 'k' }) }, true);
  const A = SROOT + '/舊段落';
  const no = JSON.parse(spawnSync(process.execPath, [SCRIPT, 'trim-apply', A, 'no'], { env: sEnv, encoding: 'utf8' }).stdout);
  assert.strictEqual(no.result, 'declined');
  fs.appendFileSync(A + '/STATUS.md', '- 又多一行\n- 再一行\n');
  r = scan({ IDLE_DISTILL_MOCK_TRIM: 'fail' }, true);
  const a = r.done.find((x) => x.file === A + '/STATUS.md');
  assert(a && a.reason === 'cooldown', '14 天內問過不再叫 AI：' + JSON.stringify(r.done));
});
test('開工 hook：今天沒掃就在背景掃；掃出的提案一天提醒一次（session 或第一句話時）', () => {
  fs.writeFileSync(SHOME + '/trim-proposals.json', JSON.stringify({ pending: {}, cooldown: {}, scan: {} }));
  fs.writeFileSync(SHOME + '/log.jsonl', '');
  const env1 = { IDLE_DISTILL_MOCK_TRIM: mock('ms4', { cut: [{ heading: OLDH, reason: 'r' }], keep_note: 'k' }) };
  spawnSync(process.execPath, [SCRIPT, 'session'], { input: JSON.stringify({ session_id: 'scan-s1', cwd: SROOT }), env: { ...sEnv, ...env1 }, encoding: 'utf8' });
  assert(waitFor(() => { const t = sTrim(); return t && t.scan.finishedAt; }, 8000), '背景掃描要跑完');
  assert(sTrim().pending[keyOfT(SROOT + '/舊段落')], '背景掃描要產提案');
  const o1 = spawnSync(process.execPath, [SCRIPT, 'cancel'], { input: JSON.stringify({ session_id: 'scan-s1', prompt: '繼續' }), env: sEnv, encoding: 'utf8' }).stdout;
  assert(o1.includes('每日掃描') && o1.includes('舊段落') && o1.includes('trim-apply'), o1);
  const o2 = spawnSync(process.execPath, [SCRIPT, 'session'], { input: JSON.stringify({ session_id: 'scan-s2', cwd: SROOT }), env: sEnv, encoding: 'utf8' }).stdout;
  assert(!o2.includes('每日掃描'), '同一天只提醒一次');
  const runs = fs.readFileSync(SHOME + '/log.jsonl', 'utf8').split('\n').filter((l) => l.includes('"trim-scan"')).length;
  assert.strictEqual(runs, 1, '今天掃過，第二次開工不再掃');
});

// 10. Codex 紀錄格式：去掉 AGENTS.md 開場、認得工具動作
test('buildDigest 認得 Codex 紀錄', () => {
  const rows = [
    { type: 'session_meta', payload: { id: 'x', cwd: 'D:/projects' } },
    { type: 'response_item', payload: { type: 'message', role: 'developer', content: [{ type: 'input_text', text: '系統說明' }] } },
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '# AGENTS.md instructions\n很長的規範' }] } },
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '幫我部署點燈' }] } },
    { type: 'response_item', payload: { type: 'custom_tool_call', name: 'exec', input: 'await tools.exec_command({cmd:"clasp push"})' } },
    { type: 'response_item', payload: { type: 'function_call', name: 'request_user_input_async', arguments: '{"questions":[]}' } },
    { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '推好了' }] } },
  ].map((o) => JSON.stringify(o));
  const { digest, stats } = lib.buildDigest(rows);
  assert.strictEqual(stats.format, 'codex');
  assert.strictEqual(stats.userMsgs, 1, '只算真正的使用者訊息');
  assert(!digest.includes('很長的規範') && !digest.includes('系統說明'));
  assert(digest.includes('clasp push') && digest.includes('【AI】推好了'));
  assert.strictEqual(stats.toolUses, 2); assert.strictEqual(stats.writes, 1);
  assert.strictEqual(stats.cwd, 'D:/projects');
});

// 11. Codex hook 沒給 transcript_path → 用 session id 找檔
test('Codex 沒給紀錄路徑 → 用 session id 找到', () => {
  const sess = TMP + '/codex-sessions/2026/12/20';
  fs.mkdirSync(sess, { recursive: true });
  const f = sess + '/rollout-2026-12-20T10-00-00-01abcdef-0000-0000-0000-000000000001.jsonl';
  fs.writeFileSync(f, '{}\n');
  const r = spawnSync(process.execPath, ['-e', 'console.log(require(process.argv[1]).resolveTranscript({session_id:"01abcdef-0000-0000-0000-000000000001"}))', SCRIPT], { env: { ...baseEnv, IDLE_DISTILL_CODEX_SESSIONS: TMP + '/codex-sessions' }, encoding: 'utf8' });
  assert.strictEqual(r.stdout.trim(), f);
});

// 12. 手動整理（now）：同步跑完並印出結果
test('now 模式立刻整理並回報', () => {
  const t = transcript('t12', true);
  const r = spawnSync(process.execPath, [SCRIPT, 'now', t], { env: { ...baseEnv, IDLE_DISTILL_MOCK_CLAUDE: mock('m12', okJSON) }, encoding: 'utf8' });
  const out = JSON.parse(r.stdout);
  assert.strictEqual(out.result, 'written'); assert(out.targets.some((x) => x.endsWith('STATUS.md')));
});

// 13. 安裝程式：重複裝不重複、換掉舊路徑、別人的 hook 不動、解除乾淨
test('install.js 可重複安裝、遷移舊路徑、解除乾淨', () => {
  const INSTALL = fwd(path.join(__dirname, 'install.js'));
  const cs = TMP + '/claude-settings.json'; const ch = TMP + '/codex/hooks.json';
  fs.mkdirSync(TMP + '/codex', { recursive: true });
  const other = { type: 'command', command: 'node "D:/.claude/hooks/other-hook.js" prompt' };
  fs.writeFileSync(cs, JSON.stringify({ permissions: { defaultMode: 'x' }, hooks: { UserPromptSubmit: [{ hooks: [other, { type: 'command', command: 'node "D:/.claude/hooks/idle-distill.js" cancel' }] }] } }));
  fs.writeFileSync(ch, JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'node other.js' }] }] } }));
  const ienv = { ...baseEnv, IDLE_DISTILL_HOME: TMP + '/inst-home', IDLE_DISTILL_CLAUDE_SETTINGS: cs, IDLE_DISTILL_CODEX_HOOKS: ch };
  const noRoots = spawnSync(process.execPath, [INSTALL, '--install'], { env: ienv, encoding: 'utf8' });
  assert.strictEqual(noRoots.status, 2, '第一次沒給 --roots 要擋');
  for (let i = 0; i < 2; i++) {
    const r = spawnSync(process.execPath, [INSTALL, '--install', '--roots', ROOT], { env: ienv, encoding: 'utf8' });
    assert.strictEqual(r.status, 0, r.stderr);
  }
  const c = JSON.parse(fs.readFileSync(cs, 'utf8'));
  const all = (cfg) => Object.values(cfg.hooks).flat().flatMap((g) => g.hooks);
  const ours = all(c).filter((h) => h.command.includes('idle-distill.js'));
  assert.strictEqual(ours.length, 4, '裝兩次還是只有 4 個');
  assert(ours.every((h) => h.command.includes('/skills/idle-distill/scripts/idle-distill.js') || h.command.includes(fwd(__dirname))), '舊路徑要換掉');
  assert(all(c).some((h) => h.command === other.command), '別人的 hook 被動到');
  assert.strictEqual(c.permissions.defaultMode, 'x');
  const x = JSON.parse(fs.readFileSync(ch, 'utf8'));
  assert.strictEqual(all(x).filter((h) => h.command.includes('idle-distill.js')).length, 4);
  assert(all(x).some((h) => h.command === 'node other.js'));
  assert(fs.readdirSync(TMP).some((n) => n.startsWith('claude-settings.json.bak-idle-distill-')), '要先備份');
  spawnSync(process.execPath, [INSTALL, '--uninstall'], { env: ienv, encoding: 'utf8' });
  assert.strictEqual(all(JSON.parse(fs.readFileSync(cs, 'utf8'))).filter((h) => h.command.includes('idle-distill.js')).length, 0);
  assert(all(JSON.parse(fs.readFileSync(ch, 'utf8'))).some((h) => h.command === 'node other.js'));
});

console.log('\n' + passed + ' 項全過。暫存：' + TMP);
fs.rmSync(TMP, { recursive: true, force: true });
