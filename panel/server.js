#!/usr/bin/env node
'use strict';
// STATUS 精簡待審 — 本機網頁面板（server）
// 定位：獨立於 idle-distill。只做兩件事——(1) 讀 idle-distill 寫的 trim-proposals.json 給前端看；
//      (2) 把前端的「同意／不要」轉成呼叫 idle-distill 引擎 CLI `trim-apply`。引擎本體一行都不動。
// 只綁 127.0.0.1（本機），不對外網開。

const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

const env = process.env;
const toFwd = (s) => String(s || '').split(path.sep).join('/');
const HOME = toFwd(env.IDLE_DISTILL_HOME || path.join(os.homedir(), '.claude', 'idle-distill'));
const TRIM_FILE = HOME + '/trim-proposals.json';
// 引擎就在隔壁 scripts/（面板放在 idle-distill/panel/），整個資料夾搬家也不會斷
const ENGINE = toFwd(env.IDLE_DISTILL_ENGINE || path.join(__dirname, '..', 'scripts', 'idle-distill.js'));
const HOST = '127.0.0.1';
const PORTS = [7391, 7392, 7393, 7394, 7395];

let PAGE = '';
try {
  PAGE = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
} catch (e) {
  console.error('讀不到 index.html（要跟 server.js 放同一個資料夾）：' + String(e.message || e));
  process.exit(1);
}

// ---- 讀提案檔，整理成前端要畫的清單。檔案不存在＝目前沒有提案，不算錯 ----
function readProposals() {
  let data;
  try {
    data = JSON.parse(fs.readFileSync(TRIM_FILE, 'utf8'));
  } catch (e) {
    if (e && e.code === 'ENOENT') return { items: [], trimFile: TRIM_FILE };
    return { items: [], trimFile: TRIM_FILE, error: '讀提案檔失敗：' + String(e.message || e) };
  }
  const pending = (data && data.pending) || {};
  const items = Object.keys(pending).map((key) => {
    const p = pending[key] || {};
    const cut = Array.isArray(p.cut) ? p.cut : [];
    const cutLines = cut.reduce((s, c) => s + (Number(c && c.lines) || 0), 0);
    const total = Number(p.totalLines) || 0;
    return {
      key: key,
      dir: String(p.dir || ''),
      name: String(p.name || p.dir || key),
      statusPath: String(p.statusPath || ''),
      totalLines: total,
      afterLines: Math.max(0, total - cutLines),
      cut: cut.map((c) => ({
        heading: String((c && c.heading) || ''),
        reason: String((c && c.reason) || ''),
        lines: Number(c && c.lines) || 0,
      })),
      keepNote: String(p.keep_note || ''),
    };
  });
  return { items: items, trimFile: TRIM_FILE };
}

// ---- 按鈕 → 呼叫引擎 trim-apply。只允許清單裡真的有的專案（擋 CSRF 亂砍）----
function apply(dir, answer, cb) {
  dir = String(dir || '');
  const cur = readProposals();
  if (!cur.items.some((it) => it.dir === dir)) {
    cb({ result: 'error', error: '待審清單裡沒有這個專案（可能已被處理或清單已更新，按「重新整理」看看）：' + dir });
    return;
  }
  if (answer !== 'yes' && answer !== 'no') {
    cb({ result: 'error', error: 'answer 只能是 yes 或 no' });
    return;
  }
  // 用陣列參數呼叫，不走 shell，沒有指令注入風險
  execFile('node', [ENGINE, 'trim-apply', dir, answer], { timeout: 60000 }, (err, stdout, stderr) => {
    if (err && !stdout) {
      cb({ result: 'error', error: '引擎執行失敗：' + String(err.message || err) + (stderr ? ' / ' + String(stderr).slice(0, 200) : '') });
      return;
    }
    let j = null;
    try { j = JSON.parse(stdout); } catch (e) { j = null; }
    if (!j) {
      cb({ result: 'error', error: '引擎回傳看不懂：' + String(stdout || stderr || '').slice(0, 300) });
      return;
    }
    cb(j);
  });
}

function send(res, code, type, body) {
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(body);
}

function start(portIdx) {
  const port = PORTS[portIdx];
  if (port === undefined) {
    console.error('找不到可用的埠（' + PORTS[0] + '-' + PORTS[PORTS.length - 1] + ' 都被占用）。把占用的程式關掉再試。');
    process.exit(1);
    return;
  }
  const origin = 'http://' + HOST + ':' + port;

  const server = http.createServer((req, res) => {
    const u = String(req.url || '').split('?')[0];
    if (req.method === 'GET' && (u === '/' || u === '/index.html')) {
      send(res, 200, 'text/html; charset=utf-8', PAGE);
      return;
    }
    if (req.method === 'GET' && u === '/api/proposals') {
      send(res, 200, 'application/json; charset=utf-8', JSON.stringify(readProposals()));
      return;
    }
    if (req.method === 'POST' && u === '/api/apply') {
      // 同源防護：瀏覽器跨來源的寫入請求會帶不同的 Origin，擋掉
      const o = req.headers.origin;
      if (o && o !== origin) {
        send(res, 403, 'application/json; charset=utf-8', JSON.stringify({ result: 'error', error: '跨來源請求被擋' }));
        return;
      }
      let raw = '';
      req.on('data', (d) => { raw += d; if (raw.length > 10000) req.destroy(); });
      req.on('end', () => {
        let b = {};
        try { b = JSON.parse(raw || '{}'); } catch (e) { b = {}; }
        apply(b.dir, b.answer, (result) => send(res, 200, 'application/json; charset=utf-8', JSON.stringify(result)));
      });
      return;
    }
    send(res, 404, 'text/plain; charset=utf-8', 'not found');
  });

  server.on('error', (e) => {
    if (e && e.code === 'EADDRINUSE') { start(portIdx + 1); }
    else { console.error(String(e)); process.exit(1); }
  });

  server.listen(port, HOST, () => {
    console.log('==================================================');
    console.log(' STATUS 精簡待審面板已啟動');
    console.log(' 網址： ' + origin);
    console.log(' 提案檔：' + TRIM_FILE);
    console.log(' 引擎： ' + ENGINE);
    console.log(' 關閉： 在這個黑視窗按 Ctrl+C，或直接關掉視窗');
    console.log('==================================================');
    if (!env.STATUS_PANEL_NO_OPEN) openBrowser(origin);
  });
}

function openBrowser(url) {
  try {
    if (process.platform === 'win32') execFile('cmd', ['/c', 'start', '', url]);
    else if (process.platform === 'darwin') execFile('open', [url]);
    else execFile('xdg-open', [url]);
  } catch (e) { /* 開不起來就算了，使用者自己複製網址貼到瀏覽器 */ }
}

start(0);
