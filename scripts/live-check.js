// 真 AI 實測（寫到暫存資料夾，不碰真專案）。跑法：node live-check.js claude|codex <transcript>
'use strict';
const fs = require('fs'); const os = require('os'); const path = require('path');
const { spawnSync } = require('child_process');
const fwd = (p) => String(p).split(String.fromCharCode(92)).join('/');
const which = process.argv[2]; const src = process.argv[3];
const TMP = fwd(fs.mkdtempSync(path.join(os.tmpdir(), 'idle-live-')));
fs.copyFileSync(src, TMP + '/t.jsonl');
const env = { ...process.env, IDLE_DISTILL_CHILD: '', IDLE_DISTILL_HOME: TMP + '/home', IDLE_DISTILL_ROOTS: TMP + '/root', IDLE_DISTILL_INBOX: TMP + '/inbox.md', IDLE_DISTILL_DELAY_MS: '0' };
fs.mkdirSync(TMP + '/root', { recursive: true });
if (which === 'codex') env.IDLE_DISTILL_CLAUDE_EXE = TMP + '/no-such-claude.exe';
const t0 = Date.now();
spawnSync(process.execPath, [path.join(__dirname, 'idle-distill.js'), 'end'], { input: JSON.stringify({ session_id: 'live-' + which, transcript_path: TMP + '/t.jsonl', cwd: process.cwd() }), env });
const logf = TMP + '/home/log.jsonl';
while (!fs.existsSync(logf) && Date.now() - t0 < 600000) spawnSync(process.execPath, ['-e', 'setTimeout(()=>{},2000)']);
console.log('秒數', Math.round((Date.now() - t0) / 1000));
console.log(fs.existsSync(logf) ? fs.readFileSync(logf, 'utf8') : '逾時沒有紀錄');
console.log('--- inbox ---'); console.log(fs.existsSync(TMP + '/inbox.md') ? fs.readFileSync(TMP + '/inbox.md', 'utf8') : '(無)');
fs.rmSync(TMP, { recursive: true, force: true });
