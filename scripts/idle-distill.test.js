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
