# 公共媒體世界報｜Global Public Daily

每天早上自動抓取全球公共媒體 RSS，由 Gemini 篩選每國 1 則最重要且跨國不重複的新聞，改寫為版權安全的繁體中文深度導讀，並透過 GitHub Pages 免費靜態託管（零資料庫、零月費）。

## 專案結構

- `index.html`：出版級極簡日報前端（自動讀取 `today.json`，支援長輩大字模式、三款字體、五段字級、日夜模式與免費瀏覽器語音朗讀）
- `sources.json`：20 國公共媒體 RSS 名冊（之後想增減國家只要編輯這份檔案）
- `today.json`：每日自動覆寫的唯一資料檔
- `scripts/update-news.mjs`：兩階段 RSS 抓取與 Gemini 深度導讀生成腳本
- `scripts/check-rss.mjs`：一鍵檢查所有 RSS 網址是否正常的健檢工具
- `.github/workflows/daily.yml`：每天早上 06:00 (JST) 自動執行並推回 `today.json` 的排程

## 快速上線步驟（GitHub Pages + Actions）

1. 在 GitHub 建立一個新 Repository（例如 `global-public-daily`），將本資料夾內所有檔案上傳（注意要包含隱藏資料夾 `.github/workflows/daily.yml`）。
2. 進入專案的 **Settings → Secrets and variables → Actions → Secrets**：
   - 新增 Repository secret：名稱填 `GEMINI_API_KEY`，值貼上你在 [Google AI Studio](https://aistudio.google.com/apikey) 申請的免費 API 金鑰。
   - （選填）切換到 **Variables** 分頁可新增 `GEMINI_MODEL`，日後若想換模型只要改這裡，不必動程式碼。
3. 進入 **Settings → Pages**：
   - Source 選擇 **Deploy from a branch** → Branch 選 `main`、資料夾選 `/ (root)` → 按 **Save**。
4. 進入 **Actions** 分頁 → 點左側 **Daily Public Media Briefing** → 按右上角 **Run workflow** 立即跑第一次更新！

## 本機測試指令

```bash
npm install
npm run check-rss    # 測試 20 個 RSS 來源是否正常

# Windows PowerShell 測試更新 today.json：
$env:GEMINI_API_KEY="你的API金鑰"
npm run update
```

> 提醒：瀏覽器安全限制會阻擋直接雙擊 `index.html`（`file://`）讀取本地 `today.json`。本機預覽請在資料夾執行 `npx serve .` 並打開顯示的網址，或直接部署至 GitHub Pages 瀏覽。
