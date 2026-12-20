#!/usr/bin/env node
// install.js — 把 idle-distill 掛進 Claude Code（~/.claude/settings.json）與 Codex（~/.codex/hooks.json）
//
//   node install.js                 檢查現況（預設，只讀不改）
//   node install.js --install       安裝／修復（可重複跑，不會重複掛；舊路徑的 idle-distill 會被換掉）
//       [--roots "D:/projects;E:/work"] [--inbox <檔>] [--index <檔>]   第一次裝要給 --roots
//       [--claude-only | --codex-only]
//   node install.js --uninstall     拿掉兩邊的 hook（設定檔、紀錄保留）
//   node install.js --test          跑測試
// 改設定檔前一律先備份成 <檔>.bak-idle-distill-<時間>。
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const fwd = (p) => String(p || '').split(String.fromCharCode(92)).join('/');
const SCRIPT = fwd(path.join(__dirname, 'idle-distill.js'));
const TEST = fwd(path.join(__dirname, 'idle-distill.test.js'));
const HOME = fwd(process.env.IDLE_DISTILL_HOME || path.join(os.homedir(), '.claude', 'idle-distill'));
const CLAUDE_SETTINGS = fwd(process.env.IDLE_DISTILL_CLAUDE_SETTINGS || path.join(os.homedir(), '.claude', 'settings.json'));
const CODEX_HOOKS = fwd(process.env.IDLE_DISTILL_CODEX_HOOKS || path.join(os.homedir(), '.codex', 'hooks.json'));
const EVENTS = { SessionStart: 'session', UserPromptSubmit: 'cancel', Stop: 'arm', SessionEnd: 'end' };

const argv = process.argv.slice(2);
const flag = (n) => argv.includes(n);
const opt = (n) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : undefined; };

function stamp() { const d = new Date(); const z = (n) => String(n).padStart(2, '0'); return `${d.getFullYear()}${z(d.getMonth() + 1)}${z(d.getDate())}-${z(d.getHours())}${z(d.getMinutes())}${z(d.getSeconds())}`; }
function readJSON(p) { return JSON.parse(fs.readFileSync(p, 'utf8')); }
function isOurs(h) { return h && typeof h.command === 'string' && /idle-distill\.js/.test(h.command); }

function stripOurs(cfg) {
  if (!cfg.hooks) return 0;
  let removed = 0;
  for (const ev of Object.keys(cfg.hooks)) {
    const groups = cfg.hooks[ev];
    if (!Array.isArray(groups)) continue;
    for (const g of groups) {
      if (!Array.isArray(g.hooks)) continue;
      const before = g.hooks.length;
      g.hooks = g.hooks.filter((h) => !isOurs(h));
      removed += before - g.hooks.length;
    }
    cfg.hooks[ev] = groups.filter((g) => !Array.isArray(g.hooks) || g.hooks.length > 0);
    if (!cfg.hooks[ev].length) delete cfg.hooks[ev];
  }
  return removed;
}
function addOurs(cfg) {
  cfg.hooks = cfg.hooks || {};
  for (const [ev, mode] of Object.entries(EVENTS)) {
    cfg.hooks[ev] = cfg.hooks[ev] || [];
    cfg.hooks[ev].push({ hooks: [{ type: 'command', command: 'node "' + SCRIPT + '" ' + mode, timeout: 10 }] });
  }
}
function registered(cfg) {
  const found = {};
  for (const ev of Object.keys(EVENTS)) {
    const groups = (cfg.hooks && cfg.hooks[ev]) || [];
    found[ev] = groups.flatMap((g) => g.hooks || []).filter(isOurs).map((h) => h.command);
  }
  return found;
}

function patchFile(file, label, mutate) {
  let cfg = {};
  if (fs.existsSync(file)) {
    cfg = readJSON(file); // 讀不了就丟錯，不要覆蓋壞掉的設定
    fs.copyFileSync(file, file + '.bak-idle-distill-' + stamp());
  } else fs.mkdirSync(path.dirname(file), { recursive: true });
  const info = mutate(cfg);
  fs.writeFileSync(file, JSON.stringify(cfg, null, 2) + '\n', 'utf8');
  readJSON(file); // 寫完回讀，確定還是合法 JSON
  console.log('✔ ' + label + '：' + info + '（' + file + '）');
}

function writeConfig() {
  const cfgPath = HOME + '/config.json';
  let cfg = {};
  try { cfg = readJSON(cfgPath); } catch (e) { cfg = {}; }
  if (opt('--roots')) cfg.roots = opt('--roots').split(';').map(fwd).filter(Boolean);
  if (opt('--inbox')) cfg.inbox = fwd(opt('--inbox'));
  if (opt('--index')) cfg.index = fwd(opt('--index'));
  if (!cfg.roots || !cfg.roots.length) {
    console.error('✘ 第一次安裝要指定專案根目錄：--roots "D:/你的專案資料夾"（多個用 ; 分隔）。只有這些資料夾底下的 STATUS.md 會被寫入。');
    process.exit(2);
  }
  for (const r of cfg.roots) if (!fs.existsSync(r)) { console.error('✘ 找不到資料夾：' + r); process.exit(2); }
  cfg.inbox = cfg.inbox || cfg.roots[0] + '/_自動整理收件匣.md';
  cfg.delayMinutes = cfg.delayMinutes || 5;
  cfg.model = cfg.model || 'sonnet';
  fs.mkdirSync(HOME, { recursive: true });
  fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2) + '\n', 'utf8');
  console.log('✔ 設定：' + cfgPath + '\n  ' + JSON.stringify(cfg));
}

function check() {
  console.log('hook 腳本：' + SCRIPT + (fs.existsSync(SCRIPT) ? '' : '（✘ 不存在）'));
  try { console.log('設定：' + JSON.stringify(readJSON(HOME + '/config.json'))); } catch (e) { console.log('設定：✘ 沒有 ' + HOME + '/config.json（還沒安裝）'); }
  for (const [label, file] of [['Claude', CLAUDE_SETTINGS], ['Codex', CODEX_HOOKS]]) {
    if (!fs.existsSync(file)) { console.log(label + '：沒有 ' + file); continue; }
    let reg; try { reg = registered(readJSON(file)); } catch (e) { console.log(label + '：✘ 設定檔不是合法 JSON'); continue; }
    const bad = Object.entries(reg).filter(([, cmds]) => cmds.length !== 1 || !cmds[0].includes(SCRIPT));
    console.log(label + '：' + (bad.length ? '✘ 沒裝好 → ' + bad.map(([ev, c]) => ev + '×' + c.length).join('、') : '✔ 四個時間點都掛好'));
  }
  let q = 0; try { q = fs.readdirSync(HOME + '/queue').filter((x) => x.endsWith('.json')).length; } catch (e) { q = 0; }
  console.log('排隊中（之前整理失敗）：' + q + ' 段');
  try {
    const rows = fs.readFileSync(HOME + '/log.jsonl', 'utf8').trim().split('\n').slice(-8).map((l) => JSON.parse(l));
    console.log('最近紀錄：');
    for (const r of rows) console.log('  ' + r.t + ' ' + (r.sid || '').slice(0, 8) + ' ' + r.trigger + ' → ' + r.result + (r.reason ? '（' + r.reason + '）' : '') + (r.via ? ' via ' + r.via : '') + (r.targets ? ' ' + r.targets.join(', ') : ''));
  } catch (e) { console.log('最近紀錄：（還沒有）'); }
}

if (flag('--test')) {
  const r = spawnSync(process.execPath, [TEST], { stdio: 'inherit' });
  process.exit(r.status);
} else if (flag('--install')) {
  writeConfig();
  if (!flag('--codex-only')) patchFile(CLAUDE_SETTINGS, 'Claude', (cfg) => { const n = stripOurs(cfg); addOurs(cfg); return '掛上 4 個時間點' + (n ? '（先拿掉舊的 ' + n + ' 個）' : ''); });
  if (!flag('--claude-only')) {
    if (fs.existsSync(path.dirname(CODEX_HOOKS))) patchFile(CODEX_HOOKS, 'Codex', (cfg) => { const n = stripOurs(cfg); addOurs(cfg); return '掛上 4 個時間點' + (n ? '（先拿掉舊的 ' + n + ' 個）' : '') + '；Codex 第一次會要你信任新的 hook'; });
    else console.log('－ 沒裝 Codex（找不到 ' + path.dirname(CODEX_HOOKS) + '），略過');
  }
  console.log('\n安裝後檢查：'); check();
} else if (flag('--uninstall')) {
  for (const [label, file] of [['Claude', CLAUDE_SETTINGS], ['Codex', CODEX_HOOKS]]) {
    if (fs.existsSync(file)) patchFile(file, label, (cfg) => '拿掉 ' + stripOurs(cfg) + ' 個');
  }
} else check();
