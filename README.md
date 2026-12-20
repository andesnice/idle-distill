# idle-distill：對話閒置自動整理進度

> 給人看的說明。給 AI 看的觸發條件與踩坑在 `SKILL.md`。
> 版本：2026-12-20（v1.3）

## 解決什麼問題

跟 AI（Claude Code、Codex）做專案，每輪做完要把進度寫回專案的 `STATUS.md`，下一個 AI 接手才知道做到哪。
但這件事靠 AI「記得收尾」，常常會漏：

- AI 忘了寫、或寫一半就結束
- 回話中斷、視窗直接關掉
- **額度用光**，連收尾都做不了

idle-distill 把「寫回進度」從 AI 的自律，改成**時間到就自動做**。

## 它怎麼運作

| 什麼時候 | 會做什麼 |
|---|---|
| AI 回完話，**閒置 5 分鐘** | 背景整理「上次整理之後新增的對話」，寫回專案 `STATUS.md` |
| 你又講話了 | 取消倒數，回完再重新算 5 分鐘 |
| 你說「**收工、收尾、先這樣、下班、晚安**…」 | 那一則回完**立刻**整理，不用等 5 分鐘 |
| 你直接**關掉視窗** | 立刻整理 |
| 開新對話 | 之前沒整理成功的，在背景補 |

寫到哪裡：

- **進度** → 該專案 `STATUS.md` 最後的「🤖 自動整理紀錄」段（只往後加，原本的內容不動）
- **你拍板的決定** → `MEMORY.md` 的「⏳ 待確認」段（標明「未經使用者確認」，下一個 AI 不會當成規則）
- **對不到專案**的 → 收件匣檔，你有空再搬
- **專案還沒有交接卡（STATUS.md）** → 先放收件匣，**不會自己建**。下次你開工或講話時，AI 會順口問一句「要不要幫 X 建交接卡？」：
  - 說要 → 建好 STATUS.md，收件匣裡那個專案的段落自動搬進去
  - 說不要 → 之後不再問，內容照樣放收件匣
  - 沒回答 → 下次開新對話再問，最多問 3 次
- **純聊天、只是查看、沒做任何事**的 → 不寫

Claude Code 和 Codex 兩邊都會掛，兩邊的對話都會整理。

## 額度用光怎麼辦

```
Claude 整理 ──失敗──→ 改叫 Codex ──也失敗──→ ① 當下寫「機械紀錄」（不花額度）
                                              ② 背景每 30 分鐘重試，最多 6 小時
                                              ③ 補到正式版 → 自動拿掉機械紀錄
```

- **機械紀錄**：不叫 AI，程式直接從對話紀錄抄「你交代的話、動到的檔、跑過的指令」，依改過的檔找到專案寫進 STATUS.md。
- 額度恢復後（背景重試、下次開工、或你說「整理一下」，哪個先到都行），AI 會補上正式版，機械紀錄自動刪掉，STATUS 只留一份。
- 對話原文本來就存在 Claude／Codex 自己的紀錄檔裡，不會真的不見。

## 哪些會燒額度

| 不燒額度（純程式） | 會燒額度 |
|---|---|
| 倒數、判斷「收工」、判斷要不要整理 | 「整理成摘要」那一步：每段有做事的對話叫一次 Claude（預設 sonnet 模型），叫不動才改用 Codex |
| 沒做事的對話直接跳過 | |
| 機械紀錄、寫檔、排隊、重試排程 | |

想省額度：`config.json` 的 `model` 改成 `haiku`。

## 寫出來長什麼樣子

```markdown
## 🤖 自動整理紀錄（對話閒置 5 分鐘自動寫入，未經人工複核）

> 由 idle-distill skill 的 hook 自動寫入的 AI 摘要；跟上面正文或程式碼現況衝突時，以正文與現況為準。

### 2026-12-20 14:56 自動整理（對話 115eaaf1）
- v8 驗收通過，沒有必修項。`report.html` 加了註解，說明金額欄的鎖定規則。
- 線上目前仍是 v7，v8 等使用者說「可以上線」。
- 上線後才能驗的項目（未驗證）：手機畫面。
```

額度用光時的機械紀錄：

```markdown
### 2026-12-20 16:20 機械紀錄（對話 3c39e0e6；AI 額度用完沒整理，之後會自動補正式版）
- 使用者交代（原話節錄）：
  - 幫我把報名表的地址改成選填
- 動到的檔：
  - `Form.html`
- 跑過的指令：
  - Push to GAS dev area
```

## 安裝（新電腦也照這樣）

### 需要先有

- **Node.js**（`node -v` 有版本號就好）
- **Claude Code** 已登入（終端機打 `claude -p "hi"` 會回話）
- （可選）**Codex CLI** 已登入，當 Claude 額度用完時的備援

### 步驟

1. 把整個 `idle-distill` 資料夾放到 `~/.claude/skills/`（用 AI 大腦備份還原的話，已經在了）。
2. 跟 Claude 說「**裝自動整理**」，它會照 `SKILL.md` 幫你裝；或自己跑：

   ```
   node ~/.claude/skills/idle-distill/scripts/install.js --install --roots "D:/你的專案資料夾"
   ```

   - `--roots`：**只有這些資料夾底下**的 STATUS.md 會被寫，多個用 `;` 分隔。必填（第一次）。
   - `--index`：專案索引檔（有的話 AI 比較會對專案），可省。
   - `--inbox`：收件匣檔，可省，預設放在第一個 roots 底下的 `_自動整理收件匣.md`。
   - 只裝一邊：加 `--claude-only` 或 `--codex-only`。

   完整範例（專案都放在 `D:/projects`，有一份專案索引）：

   ```
   node ~/.claude/skills/idle-distill/scripts/install.js --install --roots "D:/projects" --index "D:/projects/_專案索引.md" --inbox "D:/projects/_自動整理收件匣.md"
   ```

3. 跑測試確認：`node ~/.claude/skills/idle-distill/scripts/install.js --test`（全過才算裝好；用假 AI 跑，不花額度、不碰真專案）。
4. **開 Codex 時如果跳出要你信任新 hook 的提示，按同意**（Codex 的安全機制，只有第一次）。

安裝程式會先備份設定檔（`*.bak-idle-distill-<時間>`），重複跑不會重複掛，你原本的其他 hook 不會動到。

## 平常怎麼用

**平常什麼都不用做**，它全自動。只有這些時候需要開口：

| 你說 | 會怎樣 |
|---|---|
| 「自動整理有沒有在跑」 | 檢查兩邊有沒有掛好、最近幾次寫了什麼、有沒有排隊中的 |
| 「整理一下」 | 馬上整理這段對話，不用等 |
| 「拿掉自動整理」 | 解除 hook（設定和紀錄保留，要再裝跑一次安裝） |

自己用指令也可以：

```
node ~/.claude/skills/idle-distill/scripts/install.js            # 檢查
node ~/.claude/skills/idle-distill/scripts/idle-distill.js now    # 馬上整理最近的對話
node ~/.claude/skills/idle-distill/scripts/install.js --uninstall # 解除
```

## 設定（`~/.claude/idle-distill/config.json`）

| 欄位 | 意思 | 預設 |
|---|---|---|
| `roots` | 允許寫入的專案根目錄 | 安裝時給 |
| `inbox` | 收件匣檔 | 第一個 roots 底下 `_自動整理收件匣.md` |
| `index` | 專案索引檔（可省） | 無 |
| `delayMinutes` | 閒置幾分鐘後整理 | 5 |
| `model` | 整理用的 Claude 模型 | sonnet |
| `closeWords` | 額外的「收工」詞（陣列） | 無 |
| `claudeExe`／`codexJs` | 找不到 claude／codex 時手動指定路徑 | 自動找 |

## 出問題時看哪裡

- **紀錄**：`~/.claude/idle-distill/log.jsonl`，每次一行：
  - `written` 寫了（`targets` 是寫到哪些檔，`via` 是 claude 或 codex）
  - `skip` 跳過（`reason`：`no-tool-use` 沒做事、`ai:…` AI 判斷不用寫、`no-new-lines` 沒新對話）
  - `failed-queued` AI 都叫不動，已寫機械紀錄、排隊重試
- **排隊中的**：`~/.claude/idle-distill/queue/`
- **等你決定要不要建交接卡的**：`~/.claude/idle-distill/ask-status.json`
- 跟 Claude 說「自動整理有沒有在跑」，它會用白話整理給你。

## 安全設計

- AI 只負責回傳「要寫什麼」，**寫檔由程式做**：只往後加、不覆蓋，路徑不在 `roots` 底下就寫不進去。
- 整理用的 AI 只給「讀檔」權限，不能改檔、不能跑指令、不能上網。
- 叫出去整理的 AI 不會再觸發自己（不會無限循環）。
- 不寫個資（姓名、電話、地址）和密碼、token。

## 檔案

| 檔案 | 用途 |
|---|---|
| `SKILL.md` | 給 AI 看的說明（觸發條件、踩坑） |
| `README.md` | 本檔 |
| `scripts/idle-distill.js` | hook 本體（設定檔直接指到這支，**不要複製到別處**） |
| `scripts/install.js` | 安裝、檢查、解除、跑測試 |
| `scripts/idle-distill.test.js` | 20 項測試 |
| `scripts/live-check.js` | 用真的 AI 實測一次（寫暫存資料夾）：`node live-check.js claude <對話紀錄.jsonl>` |

## 授權

MIT 授權（見 `LICENSE`）：可自由使用、修改、再散布，保留原本的版權聲明即可；不提供任何保證。
公開版：https://github.com/andesnice/idle-distill
