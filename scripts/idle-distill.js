#!/usr/bin/env node
// idle-distill.js — 對話閒置 5 分鐘自動整理進度，寫回專案 STATUS.md（2026-12-20）
// 🔴 正本在 skill：~/.claude/skills/idle-distill/scripts/。hook 直接指到這支，不要另外複製。
//
// 掛法（由 install.js 寫進 Claude settings.json 與 Codex hooks.json）：
//   Stop             → arm      每回完一則話，背景開始倒數
//   UserPromptSubmit → cancel   使用者又講話，取消倒數
//   SessionEnd       → end      關視窗，立刻整理
//   SessionStart     → session  有之前失敗排隊的，背景重試
// 手動：node idle-distill.js now [對話紀錄.jsonl]   不給路徑＝最近有動的那段 Claude 對話
//
// 流程：讀「上次整理之後新增的對話」（Claude 或 Codex 紀錄格式都認）→ 叫 claude -p 判斷要寫什麼 →
//   失敗改叫 codex exec → 再失敗排隊。AI 只回 JSON，寫檔由本腳本做（只追加、不覆蓋）。
//   進度 → <專案>/STATUS.md「自動整理紀錄」段；拍板 → <專案>/MEMORY.md「待確認」段；
//   沒 STATUS.md／對不到專案／不在允許範圍 → 收件匣。
// 設定：<HOME>/config.json（install.js 產生）；測試可用 IDLE_DISTILL_* 環境變數覆蓋。
// 防無限循環：叫出去的 AI 帶 IDLE_DISTILL_CHILD=1，本腳本看到就直接結束。
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

const env = process.env;
const fwd = (p) => String(p || '').split(String.fromCharCode(92)).join('/');
const exists = (p) => { try { return !!p && fs.existsSync(p); } catch (e) { return false; } };

const HOME = fwd(env.IDLE_DISTILL_HOME || path.join(os.homedir(), '.claude', 'idle-distill'));
const CFG = (() => { try { return JSON.parse(fs.readFileSync(HOME + '/config.json', 'utf8')); } catch (e) { return {}; } })();
const NPM_DIR = fwd(path.join(env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'npm'));

const DELAY_MS = Number(env.IDLE_DISTILL_DELAY_MS || (CFG.delayMinutes ? CFG.delayMinutes * 60000 : 5 * 60 * 1000));
const ALLOWED_ROOTS = (env.IDLE_DISTILL_ROOTS ? env.IDLE_DISTILL_ROOTS.split(';') : (CFG.roots || [])).map(fwd).filter(Boolean);
const INBOX = fwd(env.IDLE_DISTILL_INBOX || CFG.inbox || HOME + '/收件匣.md');
const INDEX_FILE = fwd(env.IDLE_DISTILL_INDEX || CFG.index || '');
const CLAUDE_MODEL = env.IDLE_DISTILL_MODEL || CFG.model || 'sonnet';
const CLAUDE_EXE = fwd(env.IDLE_DISTILL_CLAUDE_EXE || CFG.claudeExe || (exists(NPM_DIR + '/node_modules/@anthropic-ai/claude-code/bin/claude.exe') ? NPM_DIR + '/node_modules/@anthropic-ai/claude-code/bin/claude.exe' : 'claude'));
const CODEX_JS = fwd(env.IDLE_DISTILL_CODEX_JS || CFG.codexJs || (exists(NPM_DIR + '/node_modules/@openai/codex/bin/codex.js') ? NPM_DIR + '/node_modules/@openai/codex/bin/codex.js' : ''));
const CODEX_SESSIONS = fwd(env.IDLE_DISTILL_CODEX_SESSIONS || path.join(os.homedir(), '.codex', 'sessions'));
const CLAUDE_PROJECTS = fwd(env.IDLE_DISTILL_CLAUDE_PROJECTS || path.join(os.homedir(), '.claude', 'projects'));
const REASONER_TIMEOUT_MS = Number(env.IDLE_DISTILL_TIMEOUT_MS || 6 * 60 * 1000);
// Notion 專案列「現況」欄（2026-12-22 使用者：「我可以隨時掌握狀態，在我沒開電腦的時候」）
//   config.json：notion = { enabled, dataSource（專案 DB 的 collection://…）, only（只試這些專案資料夾，空＝全部）, mcpUrl }
const NOTION_CFG = CFG.notion || {};
const NOTION_DS = env.IDLE_DISTILL_NOTION_DS || NOTION_CFG.dataSource || '';
const NOTION_ON = (env.IDLE_DISTILL_NOTION ? env.IDLE_DISTILL_NOTION === 'on' : !!NOTION_CFG.enabled) && !!NOTION_DS;
const NOTION_ONLY = (env.IDLE_DISTILL_NOTION_ONLY !== undefined ? env.IDLE_DISTILL_NOTION_ONLY.split(';') : (NOTION_CFG.only || [])).map(fwd).filter(Boolean);
const NOTION_MCP_URL = NOTION_CFG.mcpUrl || 'https://mcp.notion.com/mcp';
const NOTION_TIMEOUT_MS = Number(env.IDLE_DISTILL_NOTION_TIMEOUT_MS || 4 * 60 * 1000);
// STATUS 太肥自動出「留／砍提案」（2026-12-25 規格：只提案、使用者同意才動，本腳本這一包絕不刪任何內容）
//   config.json：trim = { enabled, maxLines }
const TRIM_CFG = CFG.trim || {};
const TRIM_ON = env.IDLE_DISTILL_TRIM ? env.IDLE_DISTILL_TRIM === 'on' : TRIM_CFG.enabled !== false;
const TRIM_MAXLINES = Number(env.IDLE_DISTILL_TRIM_MAXLINES || TRIM_CFG.maxLines || 200);
// 每天開工掃一次（2026-12-25 使用者拍板：「專案完成了基本上就不會再更新，那麼這就不用刪減；還沒完成要繼續查內容是不是過多、是不是太久的資料」）
//   trim = { dailyScan（預設開）, doneDays：多久沒更新算完成、不掃（30）, staleDays：標題日期多舊算舊段落（14）, dailyMax：一天最多叫幾次 AI（3）, skipDirs：不掃的資料夾名 }
const TRIM_DAILY_SCAN = env.IDLE_DISTILL_TRIM_SCAN ? env.IDLE_DISTILL_TRIM_SCAN === 'on' : TRIM_CFG.dailyScan !== false;
const TRIM_DONE_DAYS = Number(env.IDLE_DISTILL_TRIM_DONE_DAYS || TRIM_CFG.doneDays || 30);
const TRIM_STALE_DAYS = Number(env.IDLE_DISTILL_TRIM_STALE_DAYS || TRIM_CFG.staleDays || 14);
const TRIM_DAILY_MAX = Number(env.IDLE_DISTILL_TRIM_DAILY_MAX || TRIM_CFG.dailyMax || 3);
const TRIM_SKIP_DIRS = new Set(['node_modules', '_backup'].concat(Array.isArray(TRIM_CFG.skipDirs) ? TRIM_CFG.skipDirs : []));
const LOCK_STALE_MS = 20 * 60 * 1000;
const MAX_QUEUE_ATTEMPTS = 20;
const RETRY_MS = Number(env.IDLE_DISTILL_RETRY_MS || 30 * 60 * 1000);
const RETRY_TIMES = Number(env.IDLE_DISTILL_RETRY_TIMES || 12);
// 收工類的話（2026-12-20 使用者：「收尾收工類似專案結束的話語都做這個規則」）；config.json 的 closeWords 可追加
const CLOSE_WORDS = ['收尾', '收工', '下班', '結案', '告一段落', '今天先這樣', '先這樣', '先到這', '今天到這', '就到這', '明天再', '改天再', '先停', '收一收', '打烊', '晚安', '專案結束', '今天結束', '先結束', '結束了', '做完了', '先收']
  .concat(Array.isArray(CFG.closeWords) ? CFG.closeWords : []);
function isClosing(prompt) {
  const p = String(prompt || '').replace(/\s+/g, '');
  return !!p && p.length <= 200 && CLOSE_WORDS.some((w) => p.includes(w));
}

const STATUS_HEADING = '## 🤖 自動整理紀錄（對話閒置 5 分鐘自動寫入，未經人工複核）';
const MEMORY_HEADING = '## ⏳ 自動整理・待確認的決定（未經使用者確認，不可當成規則）';
const HEADING_NOTE = '> 由 idle-distill skill 的 hook 自動寫入的 AI 摘要；跟上面正文或程式碼現況衝突時，以正文與現況為準。';

const DIRS = { state: HOME + '/state', progress: HOME + '/progress', locks: HOME + '/locks', queue: HOME + '/queue', work: HOME + '/work' };
const LOG = HOME + '/log.jsonl';

// ---------- 小工具 ----------
function ensureDirs() { for (const d of Object.values(DIRS)) fs.mkdirSync(d, { recursive: true }); }
function readJSON(p) { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { return null; } }
function writeJSON(p, obj) { fs.writeFileSync(p, JSON.stringify(obj, null, 2), 'utf8'); }
function safeId(s) { return String(s || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 80); }
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
function clip(s, n) { s = String(s || ''); return s.length > n ? s.slice(0, n) + '…（略）' : s; }
function log(obj) {
  try { fs.mkdirSync(HOME, { recursive: true }); fs.appendFileSync(LOG, JSON.stringify({ t: new Date().toISOString(), ...obj }) + '\n', 'utf8'); } catch (e) { /* 記錄失敗不影響主流程 */ }
}
function stamp(d = new Date()) {
  const z = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())} ${z(d.getHours())}:${z(d.getMinutes())}`;
}
function readStdinJSON() {
  try { const raw = fs.readFileSync(0, 'utf8'); return raw.trim() ? JSON.parse(raw) : {}; } catch (e) { return {}; }
}
function spawnWorker(args) {
  const child = spawn(process.execPath, [__filename, ...args], { detached: true, stdio: 'ignore', windowsHide: true, env: { ...env } });
  child.unref();
}
function walkFiles(dir, test, out = [], depth = 0) {
  if (depth > 5) return out;
  let items = []; try { items = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return out; }
  for (const it of items) {
    const p = dir + '/' + it.name;
    if (it.isDirectory()) walkFiles(p, test, out, depth + 1); else if (test(it.name)) out.push(p);
  }
  return out;
}

// Codex 的 hook 不一定給 transcript_path，用 session id 去 ~/.codex/sessions 找
function resolveTranscript(input) {
  if (input.transcript_path && exists(input.transcript_path)) return fwd(input.transcript_path);
  const sid = safeId(input.session_id);
  if (!sid) return '';
  const hits = walkFiles(CODEX_SESSIONS, (n) => n.endsWith('.jsonl') && n.includes(sid));
  return hits.length ? hits.sort().pop() : '';
}

// ---------- 鎖 ----------
function acquireLock(sid) {
  const p = DIRS.locks + '/' + sid + '.lock';
  for (let i = 0; i < 2; i++) {
    try { fs.writeFileSync(p, String(process.pid), { flag: 'wx' }); return p; } catch (e) {
      try { if (Date.now() - fs.statSync(p).mtimeMs > LOCK_STALE_MS) { fs.unlinkSync(p); continue; } } catch (e2) { continue; }
      return null;
    }
  }
  return null;
}
function releaseLock(p) { try { if (p) fs.unlinkSync(p); } catch (e) { /* ignore */ } }

// ---------- 對話紀錄 → 摘要文字（Claude 與 Codex 兩種格式）----------
const WRITE_TOOLS = /^(Edit|Write|MultiEdit|NotebookEdit|Bash|PowerShell|exec|shell|apply_patch|exec_command)$|^mcp__.*(create|update|delete|move|upload|set|resolve)/i;
const CODEX_NOISE = /^(# AGENTS\.md instructions|<environment_context>|<user_instructions>|<INSTRUCTIONS>|<permissions)/;

function stripNoise(text) {
  return String(text || '')
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '')
    .replace(/<local-command-stdout>[\s\S]*?<\/local-command-stdout>/g, '')
    .trim();
}
function summarizeToolInput(name, input) {
  if (typeof input === 'string') return clip(input.replace(/\s+/g, ' '), 200);
  input = input || {};
  const bits = [];
  for (const k of ['file_path', 'path', 'notebook_path', 'pattern', 'description']) if (input[k]) bits.push(clip(fwd(input[k]), 160));
  if (input.command) bits.push(clip(String(input.command).replace(/\s+/g, ' '), 200));
  if (input.cmd) bits.push(clip(String(input.cmd).replace(/\s+/g, ' '), 200));
  if (!bits.length) bits.push(clip(JSON.stringify(input), 160));
  return bits.join(' ｜ ');
}

function buildDigest(lines) {
  const out = [];
  const stats = { userMsgs: 0, aiMsgs: 0, toolUses: 0, writes: 0, cwd: '', format: 'claude', nowUpdated: false };
  // facts：AI 叫不動時「機械紀錄」用的原料（不經 AI）
  const facts = { asks: [], files: [], cmds: [] };
  const user = (t) => { t = stripNoise(t); if (t && !CODEX_NOISE.test(t)) { out.push('【使用者】' + clip(t, 2000)); stats.userMsgs++; facts.asks.push(t.replace(/\s+/g, ' ')); } };
  const ai = (t) => { t = stripNoise(t); if (t) { out.push('【AI】' + clip(t, 1500)); stats.aiMsgs++; } };
  const tool = (name, input) => {
    stats.toolUses++;
    // 主對話這段已經自己改過 Notion「現況」→ 背景不再覆蓋（主對話寫的優先）
    if (/notion-update-page$/.test(name || '') && JSON.stringify(input || '').includes('現況')) stats.nowUpdated = true;
    if (WRITE_TOOLS.test(name || '')) {
      stats.writes++;
      const f = input && typeof input === 'object' && (input.file_path || input.notebook_path);
      if (f && /^(Edit|Write|MultiEdit|NotebookEdit)$/.test(name)) facts.files.push(fwd(f));
      else if (input && typeof input === 'object' && (input.description || input.command || input.cmd)) facts.cmds.push(String(input.description || input.command || input.cmd).replace(/\s+/g, ' '));
      else if (typeof input === 'string') facts.cmds.push(input.replace(/\s+/g, ' '));
    }
    out.push('【動作】' + name + ' ' + summarizeToolInput(name, input));
  };
  for (const line of lines) {
    let o; try { o = JSON.parse(line); } catch (e) { continue; }
    if (!o) continue;
    // Codex：{type:'session_meta'|'turn_context'|'response_item', payload:{...}}
    if (o.payload && (o.type === 'response_item' || o.type === 'session_meta' || o.type === 'turn_context')) {
      stats.format = 'codex';
      const p = o.payload;
      if (p.cwd) stats.cwd = fwd(p.cwd);
      if (o.type !== 'response_item') continue;
      if (p.type === 'message' && Array.isArray(p.content)) {
        const text = p.content.filter((x) => x && (x.type === 'input_text' || x.type === 'output_text')).map((x) => x.text).join('\n');
        if (p.role === 'user') user(text); else if (p.role === 'assistant') ai(text);
      } else if (p.type === 'custom_tool_call') tool(p.name, p.input);
      else if (p.type === 'function_call') { let a = p.arguments; try { a = JSON.parse(a); } catch (e) { /* 保留字串 */ } tool(p.name, a); }
      continue;
    }
    // Claude：{type:'user'|'assistant', message:{content}}
    if (o.isSidechain) continue;
    if (o.cwd) stats.cwd = fwd(o.cwd);
    const c = o.message && o.message.content;
    if (o.type === 'user') {
      if (o.isMeta) continue;
      if (typeof c === 'string') user(c);
      else if (Array.isArray(c)) {
        for (const part of c) {
          if (part.type === 'text') user(part.text);
          else if (part.type === 'tool_result' && part.is_error) out.push('【工具錯誤】' + clip(typeof part.content === 'string' ? part.content : JSON.stringify(part.content), 300));
        }
      }
    } else if (o.type === 'assistant' && Array.isArray(c)) {
      for (const part of c) {
        if (part.type === 'text') ai(part.text);
        else if (part.type === 'tool_use') tool(part.name, part.input);
      }
    }
  }
  let digest = out.join('\n');
  if (digest.length > 80000) digest = digest.slice(0, 10000) + '\n…（中間太長，略）…\n' + digest.slice(-70000);
  return { digest, stats, facts };
}

// ---------- 機械紀錄：AI 全叫不動時，不經 AI 直接抄重點寫進去 ----------
// 依改過的檔往上找最近一個有 STATUS.md 的資料夾（限 roots 底下）；找不到的歸到收件匣。
function projectOf(file) {
  if (!isUnderAllowed(file)) return '';
  let d = fwd(path.dirname(file));
  for (let i = 0; i < 8; i++) {
    if (exists(d + '/STATUS.md')) return isUnderAllowed(d + '/x') ? d : '';
    const up = fwd(path.dirname(d));
    if (up === d || !isUnderAllowed(up + '/x')) break;
    d = up;
  }
  return '';
}
function writeMechanical(facts, sid, source) {
  const uniq = (a) => [...new Set(a)];
  const groups = {}; // 專案資料夾 → 改過的檔
  for (const f of uniq(facts.files)) { const p = projectOf(f); (groups[p] = groups[p] || []).push(f); }
  if (!Object.keys(groups).length) groups[''] = [];
  const header = '### ' + stamp() + ' 機械紀錄（' + (source === 'codex' ? 'Codex ' : '') + '對話 ' + sid.slice(0, 8) + '；AI 額度用完沒整理，之後會自動補正式版）';
  const asks = uniq(facts.asks).slice(-6).map((t) => '  - ' + clip(t, 120));
  const cmds = uniq(facts.cmds).slice(-8).map((t) => '  - ' + clip(t, 120));
  const targets = [];
  for (const [proj, files] of Object.entries(groups)) {
    const lines = [];
    if (asks.length) lines.push('- 使用者交代（原話節錄）：', ...asks);
    if (files.length) lines.push('- 動到的檔：', ...files.map((f) => '  - `' + (proj ? f.slice(proj.length + 1) : f) + '`'));
    if (cmds.length) lines.push('- 跑過的指令：', ...cmds);
    if (!lines.length) continue;
    if (proj) { appendSection(proj + '/STATUS.md', STATUS_HEADING, header + '\n' + lines.join('\n')); targets.push(proj + '/STATUS.md'); }
    else { appendInbox(header + '｜沒對到專案', lines.join('\n')); targets.push(INBOX); }
  }
  return targets;
}
// 拿掉某段對話的機械紀錄（只認本腳本寫的標題：「### … 機械紀錄（…對話 <sid前8碼>；」），到下一個 ### 或 ## 為止
function removeMechanical(files, sid) {
  let removed = 0;
  const tag = '對話 ' + sid.slice(0, 8) + '；';
  for (const f of [...new Set(files || [])]) {
    let c; try { c = fs.readFileSync(f, 'utf8'); } catch (e) { continue; }
    const lines = c.split('\n'); const out = []; let skipping = false;
    for (const ln of lines) {
      if (ln.startsWith('### ') && ln.includes('機械紀錄') && ln.includes(tag)) { skipping = true; removed++; while (out.length && out[out.length - 1].trim() === '') out.pop(); continue; }
      if (skipping && (ln.startsWith('### ') || ln.startsWith('## '))) { skipping = false; out.push(''); }
      if (!skipping) out.push(ln);
    }
    const n = out.join('\n').replace(/\n*$/, '\n');
    if (n !== c) fs.writeFileSync(f, n, 'utf8');
  }
  return removed;
}

// ---------- 給 AI 的指令 ----------
function buildPrompt(digest, cwd) {
  let index = '（沒有設定專案索引；請從對話裡出現的檔案路徑判斷專案資料夾）';
  if (INDEX_FILE) { try { index = clip(fs.readFileSync(INDEX_FILE, 'utf8'), 30000); } catch (e) { index = '（讀不到專案索引 ' + INDEX_FILE + '）'; } }
  return [
    '你是「對話進度整理員」。下面是使用者跟 AI 的一段對話紀錄（只有上次整理之後新增的部分），對話開在 ' + (cwd || '（不明）') + '。',
    '請判斷有沒有值得留給「下一個接手的 AI」的進度，只輸出一個 JSON 物件。',
    '',
    '規則：',
    '1. 只記真的發生的事：做了什麼、改了哪些檔、卡在哪、下一步、使用者拍板了什麼。單純閒聊、問答、「只是查看」（沒改任何檔、沒有新決定、沒有待辦）→ 那個專案就不要寫；整段都是這樣 → skip。',
    '2. 若該專案 STATUS.md 已經寫過同樣內容（可以用 Read 工具讀它最後 80 行確認），不要重複；全部都寫過 → skip。標題有「機械紀錄」的段落是額度用完時程式抄的草稿，會被你這次的整理取代，不算「已經寫過」。',
    '3. 用下面的專案索引把對話對到專案資料夾，project_dir 給絕對路徑、用 / 分隔。一段對話可以對到多個專案；對不到就 project_dir 填 ""。',
    '4. status_note：2～6 行 Markdown 條列，白話、具體（檔名、版本號、指令結果）。改了但沒實際跑過驗證的，要標「（未驗證）」。不准編造或推測。',
    '5. memory_pending：只有使用者「明確拍板」的決定才寫，附使用者原話；沒有就填 ""。',
    '6. 不准寫個資（客戶的姓名、電話、地址、生日，用「某客戶」帶過），不准寫密碼、token、API key。',
    '7. 每筆 entry 都要填 kind：這個專案在這段對話裡有改檔、部署、建資料、或使用者拍板／交代下一步 → "work"；只有查詢、盤點、比較、回答問題 → "lookup"（lookup 不會被寫入，照實標就好，不要為了寫進去而標 work）。',
    '8. now_line：給使用者用手機看的「專案現況」一行，格式固定「做到哪｜能不能用｜等不等你」，例「報名表已上線、報表還在做｜部分能用｜等你確認價格」「補稿通知已改好｜能用｜不用你動手」。寫這個專案「現在整體」的狀態，不是只寫這段對話做了什麼；白話、80 字內，不寫檔名、路徑、版本號、指令。kind 是 work 才填，看不出來就填 ""。',
    '9. 只輸出 JSON，不要任何其他文字或程式碼框。格式：',
    '{"skip":false,"skip_reason":"","entries":[{"kind":"work","project_dir":"D:/路徑/專案","project_name":"專案名","status_note":"- ...","memory_pending":"","now_line":"做到哪｜能不能用｜等不等你"}]}',
    '',
    '【專案索引】',
    index,
    '',
    '【對話紀錄】',
    digest,
  ].join('\n');
}

function extractJSON(text) {
  text = String(text || '');
  const a = text.indexOf('{'); const b = text.lastIndexOf('}');
  if (a < 0 || b <= a) return null;
  try {
    const j = JSON.parse(text.slice(a, b + 1));
    if (typeof j !== 'object' || j === null) return null;
    if (!j.skip && !Array.isArray(j.entries)) return null;
    return j;
  } catch (e) { return null; }
}

// ---------- 叫 AI ----------
function runProcess(cmd, args, input, opts) {
  return new Promise((resolve) => {
    let stdout = ''; let stderr = ''; let done = false; let child;
    try {
      child = spawn(cmd, args, { cwd: opts.cwd, env: { ...env, IDLE_DISTILL_CHILD: '1' }, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (e) { resolve({ code: -1, stdout, stderr: String(e) }); return; }
    const timer = setTimeout(() => { if (!done) { stderr += '\n[timeout]'; try { child.kill(); } catch (e) { /* ignore */ } } }, opts.timeout);
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', (e) => { stderr += String(e); });
    child.on('close', (code) => { done = true; clearTimeout(timer); resolve({ code, stdout, stderr }); });
    child.stdin.on('error', () => { /* ignore */ });
    child.stdin.end(input);
  });
}

async function viaClaude(prompt) {
  if (env.IDLE_DISTILL_MOCK_CLAUDE) return mockReasoner(env.IDLE_DISTILL_MOCK_CLAUDE);
  const mcpFile = DIRS.work + '/empty-mcp.json';
  writeJSON(mcpFile, { mcpServers: {} });
  const args = [
    '-p', '--model', CLAUDE_MODEL, '--output-format', 'json',
    '--permission-mode', 'default',
    '--allowedTools', 'Read,Glob,Grep',
    '--disallowedTools', 'Edit,Write,MultiEdit,NotebookEdit,Bash,PowerShell,WebFetch,WebSearch,Agent',
    '--strict-mcp-config', '--mcp-config', mcpFile,
  ];
  if (ALLOWED_ROOTS.length) args.push('--add-dir', ...ALLOWED_ROOTS);
  const r = await runProcess(CLAUDE_EXE, args, prompt, { cwd: DIRS.work, timeout: REASONER_TIMEOUT_MS });
  let outer = null; try { outer = JSON.parse(r.stdout); } catch (e) { /* ignore */ }
  if (r.code !== 0 || !outer || outer.is_error) return { ok: false, error: clip((outer && outer.result) || r.stderr || r.stdout || ('exit ' + r.code), 300) };
  const j = extractJSON(outer.result);
  return j ? { ok: true, json: j } : { ok: false, error: '回傳不是合格 JSON：' + clip(outer.result, 200) };
}

async function viaCodex(prompt) {
  if (env.IDLE_DISTILL_MOCK_CODEX) return mockReasoner(env.IDLE_DISTILL_MOCK_CODEX);
  const outFile = DIRS.work + '/codex-last-' + process.pid + '.txt';
  const execArgs = ['exec', '--ignore-user-config', '--skip-git-repo-check', '-s', 'read-only', '-C', ALLOWED_ROOTS[0] || DIRS.work, '-o', outFile, '-'];
  const r = CODEX_JS
    ? await runProcess(process.execPath, [CODEX_JS, ...execArgs], prompt, { cwd: DIRS.work, timeout: REASONER_TIMEOUT_MS })
    : await runProcess('codex', execArgs, prompt, { cwd: DIRS.work, timeout: REASONER_TIMEOUT_MS });
  let text = ''; try { text = fs.readFileSync(outFile, 'utf8'); fs.unlinkSync(outFile); } catch (e) { /* ignore */ }
  if (!text) return { ok: false, error: clip(r.stderr || ('exit ' + r.code), 300) };
  const j = extractJSON(text);
  return j ? { ok: true, json: j } : { ok: false, error: '回傳不是合格 JSON：' + clip(text, 200) };
}

function mockReasoner(spec) {
  if (spec === 'fail') return { ok: false, error: 'mock fail' };
  const raw = fs.readFileSync(spec, 'utf8');
  if (raw.trim() === 'fail') return { ok: false, error: 'mock fail (file)' };
  const j = extractJSON(raw);
  return j ? { ok: true, json: j } : { ok: false, error: 'mock bad json' };
}

async function runReasoner(prompt) {
  const a = await viaClaude(prompt);
  if (a.ok) return { ...a, via: 'claude' };
  const b = await viaCodex(prompt);
  if (b.ok) return { ...b, via: 'codex', claudeError: a.error };
  return { ok: false, error: 'claude: ' + a.error + ' ／ codex: ' + b.error };
}

// ---------- 寫檔（只追加）----------
function isUnderAllowed(dir) {
  const d = fwd(path.resolve(dir)).toLowerCase() + '/';
  return ALLOWED_ROOTS.some((r) => d.startsWith(fwd(path.resolve(r)).toLowerCase() + '/'));
}
function appendSection(file, heading, block, note = HEADING_NOTE) {
  let content = '';
  try { content = fs.readFileSync(file, 'utf8'); } catch (e) { content = ''; }
  let add = '';
  if (content && !content.endsWith('\n')) add += '\n';
  if (!content.includes(heading)) add += '\n' + heading + '\n' + (note ? '\n' + note + '\n' : '');
  add += '\n' + block.trim() + '\n';
  fs.appendFileSync(file, add, 'utf8');
}
function appendInbox(title, body) {
  if (!exists(INBOX)) {
    fs.mkdirSync(path.dirname(INBOX), { recursive: true });
    fs.writeFileSync(INBOX, '# 自動整理收件匣\n\n> 對話閒置自動整理時，對不到專案、或該專案沒有 STATUS.md／MEMORY.md 的內容先放這裡（idle-distill skill 寫入）。搬到正確位置後可刪掉。\n', 'utf8');
  }
  appendSection(INBOX, '## 收件', title + '\n' + body, '');
}

// dir 底下、這輪動到的檔所屬、比 dir 更深的那張 STATUS.md 資料夾（剛好一張才算，避免寫錯）。
// 讓「卡在子資料夾」的專案（如元件包 _模板庫/元件/xxx/STATUS.md）也對得到。
function deeperStatusDir(dir, files) {
  let base; try { base = fwd(path.resolve(dir)).toLowerCase(); } catch (e) { return ''; }
  const hits = new Set();
  for (const f of files || []) {
    let fl; try { fl = fwd(path.resolve(f)).toLowerCase(); } catch (e) { continue; }
    if (!fl.startsWith(base + '/')) continue;           // 只看這個專案資料夾底下動到的檔
    const p = projectOf(f);                              // 往上找最近一張 STATUS.md
    if (!p) continue;
    const pr = fwd(path.resolve(p));
    if (pr.toLowerCase() !== base && pr.toLowerCase().startsWith(base + '/')) hits.add(pr);
  }
  return hits.size === 1 ? [...hits][0] : '';
}
// 進度要寫去哪：深層卡 → 本層 STATUS.md → 本層 CLAUDE.md（未遷移專案的「目前進度」就在這）；都沒有回 ''（進收件匣）。
function progressTarget(dir, files) {
  if (!dir) return '';
  const deep = deeperStatusDir(dir, files);
  if (deep && exists(deep + '/STATUS.md')) return deep + '/STATUS.md';
  if (exists(dir + '/STATUS.md')) return dir + '/STATUS.md';
  if (exists(dir + '/CLAUDE.md')) return dir + '/CLAUDE.md';
  return '';
}

function applyEntries(entries, sid, source, files) {
  const targets = [];
  const header = '### ' + stamp() + ' 自動整理（' + (source === 'codex' ? 'Codex ' : '') + '對話 ' + sid.slice(0, 8) + '）';
  for (const e of entries || []) {
    if (!e || e.kind !== 'work') continue; // 只是查看（或沒標）一律不寫
    const note = String((e && e.status_note) || '').trim();
    const mem = String((e && e.memory_pending) || '').trim();
    if (!note && !mem) continue;
    const dir = e.project_dir ? fwd(e.project_dir).replace(/\/+$/, '') : '';
    let okDir = false;
    try { okDir = !!dir && isUnderAllowed(dir) && fs.statSync(dir).isDirectory(); } catch (err) { okDir = false; }
    const label = e.project_name || dir || '未對應專案';
    if (note) {
      const sp = okDir ? progressTarget(dir, files) : '';
      if (sp) { appendSection(sp, STATUS_HEADING, header + '\n' + note); targets.push(sp); }
      else {
        appendInbox(header + '｜' + label + '｜進度' + (dir && !okDir ? '（路徑不在允許範圍或不存在：' + dir + '）' : okDir ? NO_STATUS_MARK(dir) : ''), note); targets.push(INBOX);
        if (okDir) addAskCard(dir, label);
      }
    }
    if (mem) {
      const mp = okDir ? dir + '/MEMORY.md' : '';
      if (mp && exists(mp)) { appendSection(mp, MEMORY_HEADING, header + '\n' + mem); targets.push(mp); }
      else { appendInbox(header + '｜' + label + '｜待確認的決定', mem); targets.push(INBOX); }
    }
  }
  return [...new Set(targets)];
}

// ---------- 沒有交接卡（STATUS.md）的專案：問使用者要不要建 ----------
// 背景整理問不了人，所以先記在 ask-status.json；下次使用者開工或講話時，hook 把「請問使用者」塞給 AI，由 AI 在對話裡問。
const ASK_FILE = HOME + '/ask-status.json';
const ASK_MAX = Number(env.IDLE_DISTILL_ASK_MAX || 3); // 同一個專案最多在幾段對話裡問，避免一直煩
const NO_STATUS_MARK = (dir) => '（此專案沒有 STATUS.md：' + dir + '）';
const keyOf = (dir) => fwd(path.resolve(dir)).replace(/\/+$/, '').toLowerCase();
function readAsk() { const a = readJSON(ASK_FILE) || {}; return { pending: a.pending || {}, declined: a.declined || [] }; }
function addAskCard(dir, name) {
  const a = readAsk(); const k = keyOf(dir);
  if (a.declined.includes(k)) return;
  const p = a.pending[k] || { dir, name, count: 0, asked: [], firstAt: new Date().toISOString() };
  p.count++; p.name = name || p.name;
  a.pending[k] = p;
  fs.mkdirSync(HOME, { recursive: true }); writeJSON(ASK_FILE, a);
}
// 回傳要塞給 AI 的提醒；同一段對話同一個專案只問一次，最多問 ASK_MAX 段對話
function askText(sid) {
  const a = readAsk(); const items = [];
  for (const p of Object.values(a.pending)) {
    if (p.asked.includes(sid) || p.asked.length >= ASK_MAX) continue;
    p.asked.push(sid); items.push(p);
  }
  if (!items.length) return '';
  writeJSON(ASK_FILE, a);
  return ['[自動整理] 這些專案還沒有交接卡（STATUS.md），自動整理的進度先放在收件匣 ' + INBOX + '：',
    ...items.map((p) => '- ' + p.name + '（' + p.dir + '）：' + p.count + ' 筆'),
    '請在這次回覆最後用一句話問使用者要不要幫它建交接卡（不要打斷正在做的事）。',
    '使用者說要 → 執行 node "' + fwd(__filename) + '" status-card "<路徑>" yes（建 STATUS.md，並把收件匣裡這個專案的段落搬進去）；',
    '說不要 → 執行 node "' + fwd(__filename) + '" status-card "<路徑>" no（之後不再問，內容照樣進收件匣）。沒回答就先不做，下次開新對話會再問（最多 ' + ASK_MAX + ' 次）。'].join('\n') + '\n';
}
// 使用者回覆：yes＝建 STATUS.md＋從收件匣搬段落；no＝記住不再問
function statusCard(dir, answer) {
  dir = fwd(dir || '').replace(/\/+$/, '');
  const a = readAsk(); const k = keyOf(dir); const p = a.pending[k];
  if (answer === 'no') {
    delete a.pending[k]; if (!a.declined.includes(k)) a.declined.push(k);
    writeJSON(ASK_FILE, a); return { result: 'declined', dir };
  }
  let ok = false; try { ok = !!dir && isUnderAllowed(dir) && fs.statSync(dir).isDirectory(); } catch (e) { ok = false; }
  if (!ok) return { result: 'error', error: '路徑不在允許範圍或不存在：' + dir };
  const sp = dir + '/STATUS.md';
  const created = !exists(sp);
  if (created) {
    const name = (p && p.name) || path.basename(dir);
    fs.writeFileSync(sp, '# ' + name + ' STATUS\n\n> 交接卡：給下一個 AI 看的進度（線上版本、卡點、下一步）。' + stamp().slice(0, 10) + ' 經使用者同意由 idle-distill 建立。\n', 'utf8');
  }
  // 從收件匣搬出標記為這個專案的段落（只認本腳本寫的「此專案沒有 STATUS.md：<路徑>」）
  let moved = 0;
  let c = ''; try { c = fs.readFileSync(INBOX, 'utf8'); } catch (e) { c = ''; }
  if (c) {
    const mark = NO_STATUS_MARK(dir).toLowerCase();
    const keep = []; let cur = null; const blocks = [];
    for (const ln of c.split('\n')) {
      if (ln.startsWith('### ') || ln.startsWith('## ')) { if (cur) blocks.push(cur); cur = null; }
      if (ln.startsWith('### ') && ln.toLowerCase().includes(mark)) { cur = [ln.split('｜')[0]]; continue; }
      if (cur) cur.push(ln); else keep.push(ln);
    }
    if (cur) blocks.push(cur);
    for (const b of blocks) { appendSection(sp, STATUS_HEADING, b.join('\n')); moved++; }
    if (moved) fs.writeFileSync(INBOX, keep.join('\n').replace(/\n{3,}/g, '\n\n').replace(/\n*$/, '\n'), 'utf8');
  }
  delete a.pending[k]; writeJSON(ASK_FILE, a);
  log({ result: 'status-card', dir, created, moved });
  return { result: 'created', dir, created, moved, file: sp };
}

// ---------- STATUS.md 太肥 → 產「留／砍提案」寫進待審清單（只提案，不刪任何東西）----------
const TRIM_FILE = HOME + '/trim-proposals.json';
function readTrim() { const a = readJSON(TRIM_FILE) || {}; return { pending: a.pending || {}, cooldown: a.cooldown || {}, scan: a.scan || {} }; }
const DAY_MS = 86400000;
function today(d = new Date()) { return stamp(d).slice(0, 10); }
// 舊段落：第 2～6 層標題上寫的日期（2026-12-09／2026/12/09／2026.12.09）超過 staleDays 天
function staleHeadings(allLines, days = TRIM_STALE_DAYS, now = Date.now()) {
  const out = []; let fence = false;
  for (const ln of allLines) {
    if (/^\s*```/.test(ln)) { fence = !fence; continue; }
    if (fence || !/^#{2,6}\s/.test(ln)) continue;
    const m = ln.match(/(20\d\d)[-/.](\d{1,2})[-/.](\d{1,2})/);
    if (!m) continue;
    const t = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).getTime();
    if (!isNaN(t) && now - t > days * DAY_MS) out.push(ln.trim());
  }
  return out;
}
function writeTrim(t) { fs.mkdirSync(HOME, { recursive: true }); writeJSON(TRIM_FILE, t); }
function countLines(text) { return String(text || '').replace(/\n$/, '').split('\n').length; }
function isFatStatus(statusPath, maxLines = TRIM_MAXLINES) {
  let c; try { c = fs.readFileSync(statusPath, 'utf8'); } catch (e) { return false; }
  return countLines(c) > maxLines;
}
// 該標題那一段的行數：到下一個同級或更高級標題之前（不在程式碼框內算）
function sectionLines(allLines, idx) {
  const lv = (allLines[idx].match(/^(#+)\s/) || ['', ''])[1].length;
  let fence = false; let n = 1;
  for (let i = idx + 1; i < allLines.length; i++) {
    const ln = allLines[i];
    if (/^\s*```/.test(ln)) fence = !fence;
    const m = !fence && ln.match(/^(#+)\s/);
    if (m && m[1].length <= lv) break;
    n++;
  }
  return n;
}
function buildTrimPrompt(statusPath, total, stale) {
  stale = stale || [];
  const why = total > TRIM_MAXLINES ? '太肥了' : '有超過 ' + TRIM_STALE_DAYS + ' 天的舊段落';
  return [
    '你是「STATUS 精簡提案員」。用 Read 工具讀完這份專案進度檔全文：' + statusPath + '（共 ' + total + ' 行，' + why + '）。',
    '請提案「哪些分段可以砍」，只輸出一個 JSON 物件。你只是提案，不要改任何檔。',
    ...(stale.length ? ['', '下面這些分段標題上的日期已超過 ' + TRIM_STALE_DAYS + ' 天，請逐一判斷：已做完、已寫進正文、或只是舊流水帳 → 可砍；還沒做完、還沒驗、還在等人決定 → 照留。', ...stale.slice(0, 40).map((h) => '- ' + h)] : []),
    '',
    '規則：',
    '1. 砍＝「做好又在跑的流水帳」、舊的「🤖 自動整理紀錄」分段（歷史交給 git／Notion，不需要留在活檔）。',
    '2. 留＝目標與範圍、已確認的事、未完成／尚未驗證、下一步、接手注意這類骨架；以及任何「還沒做完、還沒驗、還在討論未拍板」的內容。',
    '3. 拿不準就留，不要砍。寧可少砍。',
    '4. heading 必須是檔案裡「逐字存在」的標題行（含 # 與表情符號，不准改字、不准自己編）。一個分段只列一次。',
    '5. reason 一句白話說為什麼可以砍；lines 填那一段大約幾行。',
    '6. keep_note 一句話說明保留了哪些骨架。',
    '7. 只輸出 JSON，不要其他文字或程式碼框。格式：',
    '{"cut":[{"heading":"## 2026-12-09 ...","reason":"做好在跑，git 有存","lines":12}],"keep_note":"保留了現況／下一步／未完成等骨架"}',
  ].join('\n');
}
function extractTrimJSON(text) {
  text = String(text || '');
  const a = text.indexOf('{'); const b = text.lastIndexOf('}');
  if (a < 0 || b <= a) return null;
  try { const j = JSON.parse(text.slice(a, b + 1)); return j && Array.isArray(j.cut) ? j : null; } catch (e) { return null; }
}
async function viaClaudeTrim(prompt) {
  if (env.IDLE_DISTILL_MOCK_TRIM) {
    if (env.IDLE_DISTILL_MOCK_TRIM === 'fail') return { ok: false, error: 'mock fail' };
    const raw = fs.readFileSync(env.IDLE_DISTILL_MOCK_TRIM, 'utf8');
    if (raw.trim() === 'fail') return { ok: false, error: 'mock fail (file)' };
    const j = extractTrimJSON(raw);
    return j ? { ok: true, json: j } : { ok: false, error: 'mock bad json' };
  }
  const mcpFile = DIRS.work + '/empty-mcp.json';
  writeJSON(mcpFile, { mcpServers: {} });
  const args = [
    '-p', '--model', CLAUDE_MODEL, '--output-format', 'json',
    '--permission-mode', 'default',
    '--allowedTools', 'Read,Glob,Grep',
    '--disallowedTools', 'Edit,Write,MultiEdit,NotebookEdit,Bash,PowerShell,WebFetch,WebSearch,Agent',
    '--strict-mcp-config', '--mcp-config', mcpFile,
  ];
  if (ALLOWED_ROOTS.length) args.push('--add-dir', ...ALLOWED_ROOTS);
  const r = await runProcess(CLAUDE_EXE, args, prompt, { cwd: DIRS.work, timeout: REASONER_TIMEOUT_MS });
  let outer = null; try { outer = JSON.parse(r.stdout); } catch (e) { /* ignore */ }
  if (r.code !== 0 || !outer || outer.is_error) return { ok: false, error: clip((outer && outer.result) || r.stderr || r.stdout || ('exit ' + r.code), 300) };
  const j = extractTrimJSON(outer.result);
  return j ? { ok: true, json: j } : { ok: false, error: '回傳不是合格 JSON：' + clip(outer.result, 200) };
}
// 檢查一份 STATUS：肥（或每日掃描時有舊段落）、沒有待審提案、功能開著 → 叫 AI 出提案寫進 trim-proposals.json。永遠不改 STATUS。
//   opts.scan＝每日掃描：舊段落也算；冷卻另加「staleDays 天內問過就不再問」，避免天天長幾行就天天問
async function proposeTrim(statusPath, sid, opts = {}) {
  if (!TRIM_ON) return { result: 'skip', reason: 'trim-off' };
  statusPath = fwd(statusPath);
  const dir = fwd(path.dirname(statusPath)); const k = keyOf(dir);
  const t0 = readTrim();
  let content; try { content = fs.readFileSync(statusPath, 'utf8'); } catch (e) { return { result: 'skip', reason: 'unreadable' }; }
  const allLines = content.replace(/\n$/, '').split('\n');
  const fat = allLines.length > TRIM_MAXLINES;
  const stale = opts.scan ? staleHeadings(allLines) : [];
  if (!fat && !stale.length) return { result: 'skip', reason: opts.scan ? 'clean' : 'not-fat' };
  if (t0.pending[k]) return { result: 'skip', reason: 'pending-exists' };
  // 冷卻：上次砍完／被拒絕／AI 說不用砍時記了行數；沒再長過它就不叫 AI
  const c0 = t0.cooldown[k];
  if (c0 && allLines.length <= c0.lines) return { result: 'skip', reason: 'cooldown' };
  if (opts.scan && c0 && Date.now() - new Date(c0.at).getTime() < TRIM_STALE_DAYS * DAY_MS) return { result: 'skip', reason: 'cooldown' };
  const setCooldown = () => { const t = readTrim(); t.cooldown[k] = { lines: allLines.length, at: new Date().toISOString() }; writeTrim(t); };
  const r = await viaClaudeTrim(buildTrimPrompt(statusPath, allLines.length, stale));
  if (!r.ok) return { result: 'error', error: r.error, ai: true };
  // 腳本不猜，但要擋 AI 瞎編：標題必須逐字存在；第一層標題（檔名標題）不准砍；行數用實際算的
  const seen = new Set(); const cut = [];
  for (const c of r.json.cut) {
    const heading = String((c && c.heading) || '').trim();
    if (!/^#{2,6}\s/.test(heading) || seen.has(heading)) continue;
    const idx = allLines.findIndex((ln) => ln.trim() === heading);
    if (idx < 0) continue;
    seen.add(heading);
    cut.push({ heading, reason: clip(c.reason, 200), lines: sectionLines(allLines, idx) });
  }
  if (!cut.length) { setCooldown(); return { result: 'skip', reason: 'no-valid-cut', ai: true }; }
  const t = readTrim();
  t.pending[k] = { dir, name: path.basename(dir), statusPath, sid: sid || '', proposedAt: new Date().toISOString(), totalLines: allLines.length, cut, keep_note: clip(r.json.keep_note, 300), asked: [], why: fat ? 'fat' : 'stale', staleCount: stale.length };
  writeTrim(t);
  return { result: 'proposed', dir, cuts: cut.length, ai: true };
}

// ---------- 每天第一次開工：掃允許範圍內所有 STATUS.md ----------
// 掃描本身只數行數、看修改日、讀標題日期，不花 AI；只有要出提案的才叫 AI，一天最多 dailyMax 次
// skipDirs：資料夾名完全相同就跳過；結尾是 * 的當前綴（例："desktop-dist-*" 擋掉打包版裡的複本）
const skipDir = (name) => [...TRIM_SKIP_DIRS].some((s) => (s.endsWith('*') ? name.startsWith(s.slice(0, -1)) : name === s));
function listStatusFiles(roots = ALLOWED_ROOTS) {
  const out = [];
  const walk = (d, depth) => {
    if (depth > 8) return;
    let items = []; try { items = fs.readdirSync(d, { withFileTypes: true }); } catch (e) { return; }
    for (const it of items) {
      if (it.isDirectory()) { if (!it.name.startsWith('.') && !skipDir(it.name)) walk(d + '/' + it.name, depth + 1); }
      else if (it.isFile() && it.name === 'STATUS.md') out.push(d + '/' + it.name);
    }
  };
  for (const r of roots) walk(fwd(r).replace(/\/+$/, ''), 0);
  return out;
}
// 候選＝doneDays 天內有更新（沒更新＝完成或暫停，不掃）且（超過行數上限，或有舊段落）；舊段落多的排前面
function scanCandidates(now = Date.now()) {
  const out = [];
  for (const f of listStatusFiles()) {
    let st, text; try { st = fs.statSync(f); text = fs.readFileSync(f, 'utf8'); } catch (e) { continue; }
    if (now - st.mtimeMs > TRIM_DONE_DAYS * DAY_MS) continue;
    const allLines = text.replace(/\n$/, '').split('\n');
    const stale = staleHeadings(allLines, TRIM_STALE_DAYS, now).length;
    if (allLines.length > TRIM_MAXLINES || stale) out.push({ file: f, lines: allLines.length, stale });
  }
  return out.sort((a, b) => b.stale - a.stale || b.lines - a.lines);
}
async function dailyScan(opts = {}) {
  if (!TRIM_ON || !TRIM_DAILY_SCAN) return { result: 'skip', reason: 'scan-off' };
  ensureDirs();
  const lock = acquireLock('trim-scan');
  if (!lock) return { result: 'skip', reason: 'locked' };
  try {
    const d = today(); const t0 = readTrim();
    if (!opts.force && t0.scan.date === d) return { result: 'skip', reason: 'already-today' };
    t0.scan = { ...t0.scan, date: d, startedAt: new Date().toISOString() }; writeTrim(t0); // 先佔今天，同時開好幾個對話也只掃一次
    const cands = scanCandidates(); const done = []; let calls = 0;
    for (const c of cands) {
      if (calls >= TRIM_DAILY_MAX) break;
      let x; try { x = await proposeTrim(c.file, '', { scan: true }); } catch (e) { x = { result: 'error', error: clip(String(e), 200), ai: true }; }
      if (x.ai) calls++;
      done.push({ file: c.file, ...x });
      if (x.result === 'error') break; // 多半是額度用完，今天就停，明天再掃
    }
    const t = readTrim(); t.scan = { ...t.scan, date: d, calls, candidates: cands.length, finishedAt: new Date().toISOString() }; writeTrim(t);
    const res = { result: 'scanned', candidates: cands.length, calls, proposed: done.filter((x) => x.result === 'proposed').length, done };
    log({ trigger: 'trim-scan', ...res });
    return res;
  } finally { releaseLock(lock); }
}
// 每日掃描出的提案（不綁對話）：一天提醒一次，請 AI 在回覆最後一句帶過
const PANEL_BAT = fwd(path.join(__dirname, '..', 'panel', '開面板.bat'));
function scanNoticeText() {
  const t = readTrim(); const d = today();
  const list = Object.values(t.pending).filter((p) => !p.sid);
  if (!list.length || t.scan.notified === d) return '';
  t.scan = { ...t.scan, notified: d }; writeTrim(t);
  const how = exists(PANEL_BAT) ? '點兩下 ' + PANEL_BAT + ' 開網頁面板逐份按「同意砍」或「不要」，或直接在對話裡說' : '直接在對話裡說要砍哪份';
  return '[自動整理] 每日掃描：有 ' + list.length + ' 份 STATUS 備好「留／砍」提案（' + list.map((p) => p.name).join('、') + '）。看法：' + how + '。砍之前都會先備份。'
    + '請在這次回覆最後用一句話提醒使用者，不要打斷正在做的事。使用者在對話裡說砍 → 執行 node "' + fwd(__filename) + '" trim-apply "<專案路徑>" yes；說不要 → 同指令改 no。'
    + '專案路徑：' + list.map((p) => p.dir).join('；') + '\n';
}

// ---------- 使用者同意入口：只問「這段對話動到的那個專案」（提案帶 sid）----------
function trimAskText(sid) {
  if (!sid) return '';
  const t = readTrim(); const p = Object.values(t.pending).find((x) => x.sid === sid); // 只問「這段對話整理時生出來的」提案
  if (!p || p.asked.includes(sid) || p.asked.length >= ASK_MAX) return '';
  p.asked.push(sid); writeTrim(t);
  const total = p.totalLines; const cutLines = p.cut.reduce((s, c) => s + (c.lines || 0), 0);
  return ['[自動整理] 這個專案的 STATUS.md 太肥了（' + total + ' 行），我備好了一份「留／砍」提案：',
    '| 要砍的分段 | 為什麼可以砍 | 行數 |', '|---|---|---|',
    ...p.cut.map((c) => '| ' + c.heading.replace(/\|/g, '/') + ' | ' + String(c.reason || '').replace(/\|/g, '/').replace(/\n/g, ' ') + ' | ' + c.lines + ' |'),
    '砍前 ' + total + ' 行 → 砍後約剩 ' + Math.max(0, total - cutLines) + ' 行。要留的骨架：' + (p.keep_note || '（未說明）'),
    '砍之前一定先整份備份到 ' + p.statusPath + '.bak-<時間>（想還原把它改名回來就好）。不碰 git。',
    '請在這次回覆最後把上面表格秀給使用者，問要不要砍（不要打斷正在做的事）。',
    '使用者說砍 → 執行 node "' + fwd(__filename) + '" trim-apply "' + p.dir + '" yes；',
    '說不要 → 執行 node "' + fwd(__filename) + '" trim-apply "' + p.dir + '" no（短期內不再提案）。沒回答就先不做，下次開這個專案會再問（最多 ' + ASK_MAX + ' 次）。'].join('\n') + '\n';
}
// 使用者回覆：yes＝先備份再砍；no＝清掉提案並冷卻
function trimApply(dir, answer) {
  dir = fwd(dir || '').replace(/\/+$/, '');
  const t = readTrim(); const k = keyOf(dir); const p = t.pending[k];
  const curLines = (f) => { try { return countLines(fs.readFileSync(f, 'utf8')); } catch (e) { return 0; } };
  if (!p) return { result: 'error', error: '沒有這個專案的待審提案：' + dir };
  const cool = (n) => { t.cooldown[k] = { lines: n, at: new Date().toISOString() }; };
  if (answer === 'no') {
    cool(curLines(p.statusPath)); delete t.pending[k]; writeTrim(t);
    log({ result: 'trim-declined', dir }); return { result: 'declined', dir };
  }
  let ok = false; try { ok = !!p.statusPath && isUnderAllowed(p.statusPath) && fs.statSync(p.statusPath).isFile(); } catch (e) { ok = false; }
  if (!ok) return { result: 'error', error: 'STATUS 路徑不在允許範圍或不存在：' + p.statusPath };
  const content = fs.readFileSync(p.statusPath, 'utf8');
  const allLines = content.replace(/\n$/, '').split('\n');
  // 提案後 STATUS 可能又被改過：每個標題重新確認逐字還在，不在就跳過
  const drop = new Set(); let cutCount = 0;
  for (const c of p.cut) {
    const idx = allLines.findIndex((ln) => ln.trim() === c.heading);
    if (idx < 0) continue;
    const n = sectionLines(allLines, idx);
    for (let i = idx; i < idx + n; i++) drop.add(i); // 全部先算成「要移除的行號集合」，一次寫回，不會位移
    cutCount++;
  }
  if (!cutCount) { delete t.pending[k]; writeTrim(t); log({ result: 'trim-stale', dir }); return { result: 'stale', dir }; }
  let backup = p.statusPath + '.bak-' + stamp().replace(/[ :]/g, (m) => (m === ' ' ? '_' : '-'));
  for (let i = 2; exists(backup); i++) backup = p.statusPath + '.bak-' + stamp().replace(/[ :]/g, (m) => (m === ' ' ? '_' : '-')) + '-' + i; // 同一分鐘不蓋掉舊備份
  fs.copyFileSync(p.statusPath, backup); // 先備份，備份失敗就丟例外、不砍
  const out = []; let justRemoved = false;
  for (let i = 0; i < allLines.length; i++) {
    if (drop.has(i)) { justRemoved = true; continue; }
    if (justRemoved && allLines[i].trim() === '' && out.length && out[out.length - 1].trim() === '') continue; // 砍口不留連續空行
    if (allLines[i].trim() !== '') justRemoved = false;
    out.push(allLines[i]);
  }
  const text = out.join('\n').replace(/\n*$/, '\n');
  fs.writeFileSync(p.statusPath, text, 'utf8');
  const after = countLines(text);
  cool(after); delete t.pending[k]; writeTrim(t);
  log({ result: 'trim-applied', dir, backup, before: allLines.length, after, cutCount });
  return { result: 'trimmed', dir, backup, before: allLines.length, after, cutCount };
}

// ---------- Notion 專案列「現況」欄：只覆蓋這一欄，其他欄位與內文不動 ----------
// 腳本拿不到 Notion token，所以另叫一個只開 notion2 MCP、只准查／讀／改頁的 claude -p 去寫。
// 專案資料夾 → 專案列的對應第一次由 AI 用「資料夾」欄找，成功後存在 notion-rows.json，之後直接用。
const NOTION_ROWS = HOME + '/notion-rows.json';
function cleanNowLine(s) {
  const d = new Date(); const z = (n) => String(n).padStart(2, '0');
  s = String(s || '').replace(/\s+/g, ' ').trim()
    .replace(/STATUS\.md/gi, 'STATUS 進度檔').replace(/MEMORY\.md/gi, 'MEMORY 記憶檔').replace(/CLAUDE\.md/gi, 'CLAUDE 規則檔'); // Notion 會把檔名轉成壞連結
  return s ? clip(z(d.getMonth() + 1) + '/' + z(d.getDate()) + ' ' + s, 150) : '';
}
function notionPrompt(dir, name, line, cachedUrl) {
  return [
    '你是 Notion 更新員，只做一件事：把一個專案列的「現況」欄改成指定文字。不要做任何別的事。',
    '專案資料庫：' + NOTION_DS,
    cachedUrl
      ? '專案列已知：' + cachedUrl + '，直接更新它。'
      : ['要找的專案：資料夾 ' + dir + '，名稱「' + name + '」。',
        '找法：用 mcp__notion2__notion-query-data-sources（sql 模式）查 SELECT url, "個人目標", "資料夾" FROM "' + NOTION_DS + '"。',
        '「資料夾」欄的反斜線常被吃掉（例 D:projects客戶AX＝D:/projects/客戶A/X），比對時忽略 \\ / : 和空白；一格可能用「；」或括號寫多個路徑，以第一個為主。',
        '必須剛好指到這個資料夾本身，不是它的上層或下層。資料夾欄是空的列，才可用「個人目標」跟專案名稱完全相同來對。',
        '對到 0 筆或超過 1 筆 → 不要更新任何東西，回 nomatch。'].join('\n'),
    '更新：mcp__notion2__notion-update-page，command 用 update_properties，properties 只放 {"現況": ' + JSON.stringify(line) + '}。不准改其他欄位、標題或內文。',
    '只輸出一個 JSON，不要其他文字：{"result":"updated","page_url":"<專案列網址>"} 或 {"result":"nomatch","reason":"..."} 或 {"result":"error","reason":"..."}',
  ].join('\n');
}
async function updateNotionNow(dir, name, line) {
  const rows = readJSON(NOTION_ROWS) || {};
  const k = keyOf(dir);
  const cached = rows[k] || '';
  let res;
  if (env.IDLE_DISTILL_MOCK_NOTION) {
    if (env.IDLE_DISTILL_MOCK_NOTION === 'fail') res = { result: 'error', reason: 'mock fail' };
    else { fs.appendFileSync(env.IDLE_DISTILL_MOCK_NOTION, JSON.stringify({ dir, line, cached }) + '\n', 'utf8'); res = { result: 'updated', page_url: 'mock://' + path.basename(dir) }; }
  } else {
    const mcpFile = DIRS.work + '/notion-mcp.json';
    writeJSON(mcpFile, { mcpServers: { notion2: { type: 'http', url: NOTION_MCP_URL } } });
    const args = ['-p', '--model', CLAUDE_MODEL, '--output-format', 'json', '--permission-mode', 'default',
      '--allowedTools', 'mcp__notion2__notion-query-data-sources,mcp__notion2__notion-fetch,mcp__notion2__notion-update-page',
      '--disallowedTools', 'Edit,Write,MultiEdit,NotebookEdit,Bash,PowerShell,WebFetch,WebSearch,Agent',
      '--strict-mcp-config', '--mcp-config', mcpFile];
    const r = await runProcess(CLAUDE_EXE, args, notionPrompt(dir, name, line, cached), { cwd: DIRS.work, timeout: NOTION_TIMEOUT_MS });
    let outer = null; try { outer = JSON.parse(r.stdout); } catch (e) { /* ignore */ }
    if (r.code !== 0 || !outer || outer.is_error) res = { result: 'error', reason: clip((outer && outer.result) || r.stderr || r.stdout || ('exit ' + r.code), 200) };
    else {
      const t = String(outer.result || ''); const a = t.indexOf('{'); const b = t.lastIndexOf('}');
      try { res = JSON.parse(t.slice(a, b + 1)); } catch (e) { res = { result: 'error', reason: '回傳不是 JSON：' + clip(t, 150) }; }
    }
  }
  if (res.result === 'updated' && res.page_url && !cached) { rows[k] = res.page_url; writeJSON(NOTION_ROWS, rows); }
  if (res.result === 'nomatch' && cached) { delete rows[k]; writeJSON(NOTION_ROWS, rows); } // 快取的列可能被刪了，下次重找
  return { dir, line, ...res };
}
async function syncNotion(entries, stats) {
  if (!NOTION_ON) return [];
  if (stats.nowUpdated) return [{ result: 'skip', reason: 'main-session-updated' }];
  const out = []; const seen = new Set();
  const only = NOTION_ONLY.map(keyOf);
  for (const e of entries || []) {
    if (!e || e.kind !== 'work') continue;
    const line = cleanNowLine(e.now_line);
    const dir = e.project_dir ? fwd(e.project_dir).replace(/\/+$/, '') : '';
    if (!line || !dir || seen.has(keyOf(dir))) continue;
    seen.add(keyOf(dir));
    let ok = false; try { ok = isUnderAllowed(dir) && (exists(dir + '/STATUS.md') || exists(dir + '/CLAUDE.md')); } catch (err) { ok = false; }
    if (!ok) { out.push({ dir, result: 'skip', reason: 'no-card-or-outside-roots' }); continue; }
    if (only.length && !only.includes(keyOf(dir))) { out.push({ dir, result: 'skip', reason: 'not-in-only-list' }); continue; }
    out.push(await updateNotionNow(dir, e.project_name || path.basename(dir), line));
  }
  return out;
}

// ---------- 主流程 ----------
function enqueue(sid, transcript, cwd, error) {
  const p = DIRS.queue + '/' + sid + '.json';
  const old = readJSON(p) || { attempts: 0 };
  writeJSON(p, { sid, transcript, cwd, error, failedAt: new Date().toISOString(), attempts: (old.attempts || 0) + 1 });
}
function dequeue(sid) { try { fs.unlinkSync(DIRS.queue + '/' + sid + '.json'); } catch (e) { /* ignore */ } }

async function distillSession(sid, transcript, cwd, trigger) {
  ensureDirs();
  const lock = acquireLock(sid);
  if (!lock) { log({ sid, trigger, result: 'locked' }); return { result: 'locked' }; }
  try {
    let lines;
    try { lines = fs.readFileSync(transcript, 'utf8').split('\n').filter((l) => l.trim()); } catch (e) { log({ sid, trigger, result: 'no-transcript' }); dequeue(sid); return { result: 'no-transcript' }; }
    const progPath = DIRS.progress + '/' + sid + '.json';
    const prog = readJSON(progPath) || { lines: 0 };
    if (lines.length < prog.lines) prog.lines = 0; // 紀錄檔被重寫過，從頭來
    if (lines.length === prog.lines) { dequeue(sid); log({ sid, trigger, result: 'skip', reason: 'no-new-lines' }); return { result: 'skip', reason: 'no-new-lines' }; }
    const { digest, stats, facts } = buildDigest(lines.slice(prog.lines));
    const saveProgress = () => writeJSON(progPath, { lines: lines.length, at: new Date().toISOString() });
    if (stats.userMsgs === 0 || stats.toolUses === 0) {
      const reason = stats.userMsgs === 0 ? 'no-user-message' : 'no-tool-use';
      saveProgress(); dequeue(sid); log({ sid, trigger, result: 'skip', reason, stats });
      return { result: 'skip', reason };
    }
    const r = await runReasoner(buildPrompt(digest, cwd || stats.cwd));
    if (!r.ok) {
      enqueue(sid, transcript, cwd, r.error);
      // 不經 AI 先抄重點寫進去；只抄還沒機械紀錄過的那段，避免重複
      let mechanical = [];
      const from = Math.max(prog.lines, prog.mechLines || 0);
      if (from < lines.length) {
        const m = buildDigest(lines.slice(from));
        if (m.stats.userMsgs > 0 && m.stats.toolUses > 0) mechanical = writeMechanical(m.facts, sid, m.stats.format);
        const mechTargets = [...new Set([...(prog.mechTargets || []), ...mechanical])];
        writeJSON(progPath, { lines: prog.lines, mechLines: lines.length, mechTargets, at: new Date().toISOString() });
      }
      log({ sid, trigger, result: 'failed-queued', error: r.error, mechanical, stats });
      return { result: 'failed', error: r.error, mechanical };
    }
    // AI 整理成功（不管有沒有要寫）→ 這段對話先前的機械紀錄由正式版取代，拿掉
    const replaced = removeMechanical(prog.mechTargets, sid);
    if (r.json.skip) {
      const reason = 'ai:' + clip(r.json.skip_reason, 120);
      saveProgress(); dequeue(sid); log({ sid, trigger, result: 'skip', reason, via: r.via, replaced, stats });
      return { result: 'skip', reason, via: r.via, replaced };
    }
    const targets = applyEntries(r.json.entries, sid, stats.format, facts.files);
    saveProgress(); dequeue(sid);
    let notion = [];
    try { notion = await syncNotion(r.json.entries, stats); } catch (e) { notion = [{ result: 'error', reason: clip(String(e), 200) }]; }
    // STATUS 太肥 → 出留／砍提案（只寫待審清單；整段包起來，失敗不影響上面已寫好的整理結果）
    const trim = [];
    for (const t of targets) {
      if (!/\/STATUS\.md$/.test(t) || !exists(t)) continue;
      try { const x = await proposeTrim(t, sid); trim.push({ file: t, ...x }); if (x.result === 'error') log({ sid, trigger, result: 'trim-error', file: t, error: x.error }); } catch (e) { trim.push({ file: t, result: 'error', error: clip(String(e), 200) }); log({ sid, trigger, result: 'trim-error', file: t, error: clip(String(e), 200) }); }
    }
    const result = targets.length ? 'written' : 'skip';
    log({ sid, trigger, result, reason: targets.length ? undefined : 'ai-empty-entries', via: r.via, claudeError: r.claudeError, targets, replaced, notion: notion.length ? notion : undefined, trim: trim.length ? trim : undefined, stats });
    return { result, via: r.via, targets, replaced, notion, trim };
  } finally { releaseLock(lock); }
}

async function runQueue() {
  ensureDirs();
  for (const f of fs.readdirSync(DIRS.queue).filter((x) => x.endsWith('.json'))) {
    const q = readJSON(DIRS.queue + '/' + f);
    if (!q || !q.sid || (q.attempts || 0) > MAX_QUEUE_ATTEMPTS) continue;
    await distillSession(q.sid, q.transcript, q.cwd, 'queue');
  }
}

function newestClaudeTranscript() {
  const files = walkFiles(CLAUDE_PROJECTS, (n) => n.endsWith('.jsonl'))
    .filter((p) => !p.includes('/subagents/'))
    .map((p) => ({ p, m: fs.statSync(p).mtimeMs }))
    .sort((a, b) => b.m - a.m);
  return files.length ? files[0].p : '';
}

async function main() {
  const mode = process.argv[2];
  if (env.IDLE_DISTILL_CHILD === '1') return; // 叫出去整理的 AI 自己不觸發

  if (mode === 'worker') {
    const sid = safeId(process.argv[3]); const token = process.argv[4]; const delay = Number(process.argv[5] || DELAY_MS);
    await sleep(delay);
    const st = readJSON(DIRS.state + '/' + sid + '.json');
    if (!st || st.token !== token) return; // 中間有人講話或重新倒數
    let r = await distillSession(sid, st.transcript, st.cwd, st.trigger || 'idle');
    // AI 都叫不動：背景每 RETRY_MS 再試，最多 RETRY_TIMES 次（Claude 額度約 5 小時恢復），不用等下次開工
    for (let i = 0; i < RETRY_TIMES && r && r.result === 'failed'; i++) {
      await sleep(RETRY_MS);
      if (!exists(DIRS.queue + '/' + sid + '.json')) return; // 已被別的流程（開工重試、新的倒數）補好
      r = await distillSession(sid, st.transcript, st.cwd, 'retry');
    }
    return;
  }
  if (mode === 'run-queue') { await runQueue(); return; }
  if (mode === 'trim-scan') {
    const r = await dailyScan({ force: process.argv.includes('--force') });
    if (process.argv.includes('--print')) console.log(JSON.stringify(r, null, 2));
    return;
  }
  if (mode === 'now') {
    const t = fwd(process.argv[3] || newestClaudeTranscript());
    if (!t || !exists(t)) { console.log('找不到對話紀錄檔'); return; }
    const sid = safeId(path.basename(t, '.jsonl').split('rollout-').pop().slice(-36)) || 'manual';
    const r = await distillSession(sid, t, '', 'manual');
    console.log(JSON.stringify({ transcript: t, ...r }, null, 2));
    return;
  }
  if (mode === 'status-card') {
    const ans = String(process.argv[4] || '').toLowerCase();
    if (!process.argv[3] || !['yes', 'no'].includes(ans)) { console.log('用法：node idle-distill.js status-card "<專案路徑>" yes|no'); return; }
    console.log(JSON.stringify(statusCard(process.argv[3], ans), null, 2));
    return;
  }

  if (mode === 'trim-apply') {
    const ans = String(process.argv[4] || '').toLowerCase();
    if (!process.argv[3] || !['yes', 'no'].includes(ans)) { console.log('用法：node idle-distill.js trim-apply "<專案路徑>" yes|no'); return; }
    ensureDirs();
    console.log(JSON.stringify(trimApply(process.argv[3], ans), null, 2));
    return;
  }

  const input = readStdinJSON();
  ensureDirs();
  if (mode === 'session') {
    let n = 0; try { n = fs.readdirSync(DIRS.queue).filter((x) => x.endsWith('.json')).length; } catch (e) { n = 0; }
    if (n > 0) { spawnWorker(['run-queue']); process.stdout.write('[自動整理] 有 ' + n + ' 段對話之前整理失敗（多半是額度用完），已在背景重試；紀錄在 ' + LOG + '。\n'); }
    const sid0 = safeId(input.session_id);
    if (sid0) { process.stdout.write(askText(sid0)); process.stdout.write(trimAskText(sid0)); }
    // 每天第一次開工：背景掃一次所有 STATUS（今天掃過就不開）
    if (TRIM_ON && TRIM_DAILY_SCAN && readTrim().scan.date !== today()) spawnWorker(['trim-scan']);
    process.stdout.write(scanNoticeText());
    return;
  }
  const sid = safeId(input.session_id);
  if (!sid) return;
  const statePath = DIRS.state + '/' + sid + '.json';
  if (mode === 'cancel') {
    const st = readJSON(statePath) || {};
    st.token = 'cancelled';
    // 使用者說「收工／收尾」這類話 → 標記：這一則回完不等 5 分鐘，立刻整理
    const closing = isClosing(input.prompt);
    if (closing) st.closeNext = true;
    writeJSON(statePath, st);
    if (closing) process.stdout.write('[自動整理] 偵測到收工／收尾，這一則回完會立刻把進度整理寫回 STATUS.md（不用等 5 分鐘）。\n');
    process.stdout.write(askText(sid));
    process.stdout.write(trimAskText(sid));
    process.stdout.write(scanNoticeText()); // 背景掃描在開工後才跑完，第一句話時補提醒（一天一次）
    return;
  }
  if (mode === 'arm' || mode === 'end') {
    const transcript = resolveTranscript(input);
    if (!transcript) { log({ sid, trigger: mode, result: 'no-transcript-path' }); return; }
    const prev = readJSON(statePath) || {};
    const now = mode === 'end' || !!prev.closeNext;
    const token = crypto.randomBytes(8).toString('hex');
    writeJSON(statePath, { token, trigger: mode === 'end' ? 'end' : prev.closeNext ? 'closing' : 'idle', armedAt: new Date().toISOString(), transcript, cwd: fwd(input.cwd) });
    spawnWorker(['worker', sid, token, String(now ? 0 : DELAY_MS)]);
  }
}

if (require.main === module) {
  main().catch((e) => { log({ result: 'crash', error: clip(e && e.stack, 500) }); }).finally(() => { process.exitCode = 0; });
}

module.exports = { buildDigest, extractJSON, applyEntries, isUnderAllowed, distillSession, resolveTranscript, askText, statusCard, updateNotionNow, cleanNowLine, isFatStatus, proposeTrim, readTrim, writeTrim, extractTrimJSON, buildTrimPrompt, trimAskText, trimApply, staleHeadings, listStatusFiles, scanCandidates, dailyScan, scanNoticeText };
