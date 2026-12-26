---
name: idle-distill
description: 對話閒置自動整理進度（Claude Code＋Codex 共用）。用這個 skill 會自動安裝／檢查 hook：回完話閒置 5 分鐘或關視窗時，背景 AI 讀新增對話，把進度追加到專案 STATUS.md、拍板寫成 MEMORY.md「待確認」，額度用完改叫 Codex、再失敗排隊到下次開工補。使用時機：使用者說「裝自動整理」「自動整理有沒有在跑」「整理一下／現在就整理寫回 STATUS」「自動整理寫了什麼」「拿掉自動整理」「換電腦要裝自動整理」「idle-distill」時觸發。
---

# idle-distill：對話閒置自動整理進度

> 版本：2026-12-25（v1.6：每天第一次開工掃一次所有 STATUS，30 天沒動跳過、14 天前舊段落也提案、一天最多 3 次 AI；v1.5：STATUS 太肥自動出「留／砍」提案，同意後先備份再砍；附可選的網頁面板 `panel/`；v1.4：整理完順便覆蓋 Notion 專案列「現況」欄；v1.3：沒有 STATUS.md 的專案改成問使用者要不要建；v1.2：加機械紀錄、背景定時重試、說收工立刻整理）。起因：使用者 2026-12-20「做一個 hook，只要對話閒置五分鐘就自動整理對話寫回 memory 或 status，這樣可以避免回話或額度用光沒有紀錄」，並要求「用這個 skill 也會自己生成 hook」。
> 🔴 正本就是本資料夾 `scripts/`；hook 直接指到 `scripts/idle-distill.js`，**不要複製到別處**（複製就會有兩份不同步）。

## 它會做什麼（給使用者的白話）

- 每次 AI 回完話開始倒數 5 分鐘，你一講話就重算；滿 5 分鐘或關視窗 → 背景整理「上次整理之後新增的對話」。
- 進度 → 該專案 `STATUS.md` 最後的「🤖 自動整理紀錄」段（只追加，原內容不動）。
- 你拍板的事 → `MEMORY.md` 的「⏳ 待確認」段（未經你確認，下一個 AI 不可當規則）。
- 對不到專案／該專案沒有 STATUS.md／路徑不在允許範圍 → 收件匣檔（`config.json` 的 `inbox`）。**不會自己建 STATUS.md。**
- **沒有交接卡就問**（2026-12-20 使用者：「那要多加一個詢問」）：專案資料夾存在、但沒有 STATUS.md 時，記在 `~/.claude/idle-distill/ask-status.json`；下次使用者開工（SessionStart）或講話（UserPromptSubmit），hook 會塞一段 `[自動整理] 這些專案還沒有交接卡…` 給 AI。**AI 看到就在那次回覆最後用一句話問使用者**，不要打斷正在做的事：
  - 說要 → `node <本skill>/scripts/idle-distill.js status-card "<路徑>" yes`：建 STATUS.md，並把收件匣裡標著「此專案沒有 STATUS.md：<路徑>」的段落搬進去。
  - 說不要 → `... status-card "<路徑>" no`：之後不再問，內容照樣進收件匣。
  - 沒回答 → 不做；同一段對話只問一次，最多問 3 段對話。
- **順便更新 Notion「現況」欄**（v1.4，2026-12-22 使用者：「我可以隨時掌握狀態，在我沒開電腦的時候」）：寫進某專案 STATUS.md 之後，再叫一個只開 notion2 的 `claude -p`，把 Notion 專案列的「現況」覆蓋成 `MM/DD 做到哪｜能不能用｜等不等你`，**只動這一欄**。
  - 開關在 `config.json` 的 `notion`：`enabled`、`dataSource`（專案 DB 的 collection 網址）、`only`（只試這些專案資料夾；空陣列＝全部有 STATUS.md 的專案）。
  - 專案資料夾 → 專案列：第一次由 AI 用 Notion「資料夾」欄比對（對到 0 筆或多筆就不寫），成功後存在 `~/.claude/idle-distill/notion-rows.json`。對錯專案就刪那一行讓它重找，或直接把正確網址填進去。
  - 主對話這段已經自己改過「現況」→ 背景不蓋（主對話寫的優先）。Codex 備援、機械紀錄都不寫 Notion。Notion 寫失敗只記在 log 的 `notion` 欄，不重試、不影響 STATUS。
- **STATUS 太肥就提案精簡**（v1.5，2026-12-25 使用者拍板「活檔只留現況，不堆流水帳」）：整理寫進某份 STATUS.md 後，若超過 200 行（`config.json` 的 `trim.maxLines`），叫唯讀 AI 出「留／砍」提案寫進 `~/.claude/idle-distill/trim-proposals.json`。**永遠不直接改 STATUS。**
  - 同意入口①對話內：下次這段對話（同一個 sid）開工或講話時，hook 塞 `[自動整理] 這個專案的 STATUS.md 太肥了…` 表格給 AI，**AI 在回覆最後秀表格問使用者**。說砍 → `node <本skill>/scripts/idle-distill.js trim-apply "<專案路徑>" yes`（先存 `STATUS.md.bak-日期_時間` 再砍）；說不要 → `... no`（行數沒長回去就不再提案）。
  - 同意入口②網頁面板：`panel/開面板.bat`（Mac／Linux 在 `panel/` 打 `node server.js`），讀同一份待審清單，按鈕呼叫同一個 `trim-apply`。面板是可選配件，單向依賴引擎，細節見 `panel/說明.md`。
  - 關掉：`config.json` 的 `trim.enabled: false` 或環境變數 `IDLE_DISTILL_TRIM=off`。
- **每天第一次開工掃一次所有 STATUS**（v1.6，2026-12-25 使用者：「專案完成了，基本上就不會再更新了，那麼這就不用刪減；如果還沒完成，當然要繼續更新也要繼續查看是不是內容過多，以及內容是太久的資料」）：SessionStart 時今天還沒掃過，就背景跑 `trim-scan`，掃 `roots` 底下所有 `STATUS.md`。
  - **跳過**：30 天沒更新（`trim.doneDays`）＝完成或暫停；`.` 開頭的資料夾、`node_modules`、`_backup`、`trim.skipDirs`（結尾 `*` 當前綴，例 `desktop-dist-*`）。
  - **要提案**：超過 `trim.maxLines` 行，或有標題日期超過 14 天（`trim.staleDays`）的舊段落；舊段落多的排前面。AI 收到的提示會列出那些舊標題，做完的可砍、沒做完的照留。
  - **省額度**：掃描本身只數行數、看日期，不花 AI；一天最多叫 3 次 AI（`trim.dailyMax`），AI 失敗（多半額度用完）當天就停。每日掃描問過的檔案 14 天內不再問。
  - 提案不綁對話（`sid` 空白），一天提醒一次：開工或第一句話時 hook 塞 `[自動整理] 每日掃描：有 N 份 STATUS 備好「留／砍」提案…`，**AI 在回覆最後用一句話提醒使用者**；使用者可開面板按，或在對話裡說砍／不要，AI 執行同一個 `trim-apply`。
  - 手動跑：`node <本skill>/scripts/idle-distill.js trim-scan --print`（今天掃過要再掃加 `--force`）。只關每日掃描：`trim.dailyScan: false` 或 `IDLE_DISTILL_TRIM_SCAN=off`。
- 純問答、只是查看、沒有任何工具動作 → 不寫、也不叫 AI（不花額度）。
- **說收工就立刻整理**（2026-12-20 使用者：「收尾收工類似專案結束的話語都做這個規則」）：訊息裡有「收尾、收工、下班、結案、告一段落、先這樣、先到這、明天再、晚安、做完了…」這類話（200 字以內的訊息才算），那一則回完**不等 5 分鐘、立刻整理**；只生效一次，下一輪恢復正常倒數。要加詞就在 `config.json` 加 `closeWords`。
- **平常完全不用下指令**，四個時間點的 hook 全自動；下面的指令只給安裝、檢查、想立刻整理時用。
- Claude 叫不動（額度用完）→ 改叫 Codex（唯讀沙箱）→ 都失敗時：
  1. **當下不經 AI 寫「機械紀錄」**：從對話紀錄直接抄「使用者交代（原話節錄）、動到的檔、跑過的指令」，依改過的檔往上找最近有 STATUS.md 的專案寫進去（找不到進收件匣）。同一段不重複抄。不花任何額度。
  2. **背景每 30 分鐘自己重試，最多 12 次（6 小時，涵蓋 Claude 約 5 小時的額度恢復）**，補上 AI 整理的正式版；沒補到的，下次開工再重試，或使用者說「整理一下」手動補。**正式版寫好後，同一段對話的機械紀錄會自動拿掉**（只認標題含「機械紀錄」＋「對話 <sid前8碼>；」的段落），STATUS 只留一份正常交接內容。
  對話原文本來就存在 Claude／Codex 自己的紀錄檔，不會真的不見。

## 依使用者的話選動作

| 使用者說 | 做什麼 |
|---|---|
| 「裝自動整理」「換電腦要裝」、或第一次用這個 skill | **安裝**（下方 A） |
| 「自動整理有沒有在跑」「寫了什麼」 | **檢查**：`node <本skill>/scripts/install.js`，白話回報四個時間點有沒有掛好、最近幾筆結果、排隊數 |
| 「整理一下」「現在就寫回 STATUS」 | **手動整理**：`node <本skill>/scripts/idle-distill.js now`（不給路徑＝最近有動的 Claude 對話；要整理 Codex 對話就給它在 `~/.codex/sessions/` 的 rollout 檔路徑）。印出的 `targets` 就是寫到哪些檔，讀那幾個檔最後一段回報給使用者 |
| 「拿掉自動整理」 | `node <本skill>/scripts/install.js --uninstall`（設定與紀錄保留，要再裝跑 --install） |

`<本skill>`＝`~/.claude/skills/idle-distill`。

### A. 安裝（第一次或修復，可重複跑）

1. 先跑檢查 `node <本skill>/scripts/install.js`。四個時間點都 ✔ 就不用裝，直接回報。
2. 沒裝好就裝。第一次要指定**允許寫入的專案根目錄**（只有這底下的 STATUS.md 會被寫）：
   - 範例：
     ```
     node ~/.claude/skills/idle-distill/scripts/install.js --install --roots "D:/projects" --index "D:/projects/_專案索引.md"
     ```
   - 先問使用者專案放哪個資料夾、有沒有專案索引檔，再帶 `--roots`（多個用 `;`）、`--index`（可省）、`--inbox`（可省，預設放第一個根目錄）。
   - 只要裝其中一邊：加 `--claude-only` 或 `--codex-only`。
3. 安裝會：寫 `~/.claude/idle-distill/config.json`；把 Stop／UserPromptSubmit／SessionStart／SessionEnd 四個 hook 掛進 `~/.claude/settings.json` 與 `~/.codex/hooks.json`；改之前先備份成 `*.bak-idle-distill-<時間>`；舊路徑的 idle-distill hook 會被換掉，別的 hook 不動。
4. 跑 `node <本skill>/scripts/install.js --test`（20 項，假 AI，不花額度、不碰真專案），全過才算裝好。
5. 回報使用者時，第 4 段「要你親自做」要寫：**Codex 第一次開會跳出要你信任新 hook 的提示，按同意**（Codex 的安全機制，AI 代按不了）。

## 檔案與紀錄

| 位置 | 用途 |
|---|---|
| `scripts/idle-distill.js` | hook 本體（正本） |
| `scripts/install.js` | 安裝／檢查／解除／跑測試 |
| `scripts/idle-distill.test.js` | 21 項測試（含 Notion 現況，用假 Notion） |
| `~/.claude/idle-distill/notion-rows.json` | 專案資料夾 → Notion 專案列的對應快取 |
| `~/.claude/idle-distill/config.json` | 這台的設定：`roots`、`inbox`、`index`、`delayMinutes`（預設 5）、`model`（預設 sonnet） |
| `~/.claude/idle-distill/log.jsonl` | 每次結果：`written`／`skip`（原因）／`failed-queued`，`via` 是 claude 或 codex |
| `~/.claude/idle-distill/queue/` | 整理失敗排隊中的對話 |

## 踩坑與設計理由（改程式前先看）

- **不能用 `claude --bare`**：它只吃 API key，訂閱登入（OAuth）會失敗。改用 `--strict-mcp-config`＋空 MCP 設定加速，工具只給 Read／Glob／Grep，`--permission-mode default` 擋掉繼承來的 bypass。
- **AI 只回 JSON、寫檔由腳本做**：只追加、路徑必須在 `roots` 底下，AI 給錯路徑也寫不到外面。
- **防無限循環**：叫出去的 claude／codex 帶 `IDLE_DISTILL_CHILD=1`，它們自己的 hook 看到就結束。
- **背景倒數**：用 detached 子程序，Claude 關掉後照樣跑（2026-12-20 實測）。
- **Codex hook 不一定給 `transcript_path`**：用 session id 到 `~/.codex/sessions/` 找 rollout 檔；Codex 第一則 user 訊息是 AGENTS.md 開場，要濾掉。
- **Codex 備援要 `-s read-only` 與 stdin 給指令（`-`）**：它只需要回 JSON；`$null |` 卡死的問題在這裡不會發生，因為腳本自己把 stdin 寫完關掉。
- 每次背景執行任何 `claude -p`（別的自動化）結束時也會被整理一次；沒工具動作的會自動跳過。
