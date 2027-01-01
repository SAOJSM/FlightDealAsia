# ✈️ FlightDealAsia — 便宜機票 Deals

蒐集亞洲地區的便宜機票優惠資訊，僅顯示**最近 3 天**的 Deal，過期自動移除。

🌐 **線上預覽**：[https://saojsm.github.io/FlightDealAsia](https://saojsm.github.io/FlightDealAsia)

---

## 📋 欄位說明

| 欄位 | 說明 | 範例 |
|------|------|------|
| 更新日期 | Deal 最新手動更新/發布日期（僅顯示最近 3 天） | `2026-09-04` |
| 日期 (出發) | 航班預計出發日期 | `2026-11-18` |
| 天數 | 旅遊天數 | `10` |
| 出發地 | 機場代碼 + 城市 | `TPE 台北` |
| 目的地 (到達地) | 機場代碼 + 城市 | `NRT 東京` |
| 價格 | 票價（新台幣） | `4,500` |
| 航空公司 | 執飛航空公司 | `台灣虎航` |
| 購買平台 | 預訂平台或 OTA | `易遊網` |
| DEAL 截圖 | 懸停可預覽截圖，支援多張與點選開新分頁；若無截圖可填 `無`（亦支援 `none`、`n/a`、`-`、`—`） | 🖼️ 預覽 (3) |

---

## 🔍 如何篩選與排序

頁面頂部提供即時篩選與多維度排序功能，可自由組合：

- **出發地** — 下拉選單篩選特定出發城市
- **目的地** — 下拉選單篩選特定目的地城市
- **旅遊天數** — 下拉選單篩選特定行程天數
- **航空公司** — 下拉選單篩選特定航空公司
- **購買平台** — 下拉選單篩選特定預訂平台
- **更新日期排序** — 新到舊（降冪）或 舊到新（升冪），亦可直接點選表格「更新日期」標題切換
- **出發日期排序** — 新到舊（降冪）或 舊到新（升冪），亦可直接點選表格「出發日期」標題切換
- **價格排序** — 由低到高 或 由高到低排序，亦可直接點選表格「價格」標題切換
- **清除篩選** — 一鍵重置所有篩選與排序條件（預設按更新日期降冪）

> 💡 **截圖預覽**：滑鼠移到「🖼️ 預覽」上可查看大圖預覽（支援多張橫向捲動）；**直接點選按鈕或圖片即可在新分頁開啟高畫質原圖**，手機用戶亦可輕鬆點選看大圖！

---

## ⚙️ 建置與自動化部署

本專案為零外部 npm 依賴的靜態網站，透過 `build.js` 讀取 `data/deals.csv` 與 `screenshot/` 生成 `index.html`，並由 GitHub Actions 每天自動建置、清理過期資料並部署至 GitHub Pages。

```bash
# 僅重建頁面（記憶體內過濾最近 3 天，不刪除本地資料）
node build.js

# 重建頁面並實體清理超過 3 天的過期 Deal 與截圖（GitHub Actions 預設使用）
node build.js --prune
```

> 📝 **無截圖 Deal 與本地 Bot 說明**：
> - `data/deals.csv` 的「截圖連結」欄位填入 `無`（或 `none`、`n/a`、`-`、`—`）時，建置流程會視為無截圖，不會產生或讀取 `screenshot/` 對應資料夾。
> - 本儲存庫包含靜態網頁專案與 Telegram Bot 程式（`bot.js`）；憑證設定檔（`config.json`）仍列於 `.gitignore`，不會隨 Git 同步。更新伺服器端後執行 `git pull` 並重啟 Bot 服務即可。

---

## 🤖 Telegram Bot 設定（選用）

若要啟用 `bot.js` 自動接收與發布 Deal，請先將範例檔複製為 `config.json`：

```bash
cp config.example.json config.json
```

並依需求填寫以下欄位：

| 欄位 | 說明 | 範例 / 預設值 |
|------|------|---------------|
| `bot_token` | 向 Telegram `@BotFather` 申請的 Bot Token | `"YOUR_TELEGRAM_BOT_TOKEN_HERE"` |
| `allowed_chat_ids` | 允許操作機器人的 Telegram Chat ID 陣列（留空 `[]` 表示不限制） | `[123456789]` 或 `[]` |
| `auto_push` | 完成 Deal 或上傳截圖後是否自動 `git commit` 與 `git push` | `true` |
| `github_push_url` | 用於推送的 GitHub Repo URL（含 Personal Access Token；私有庫或免互動推送必填） | `"https://YOUR_GITHUB_TOKEN@github.com/YOUR_USERNAME/FlightDealAsia.git"` |

> ⚠️ **安全提醒**：`config.json` 含有 Token 等機敏資訊，**切勿從 `.gitignore` 移除或推送至 GitHub**。填寫完成後執行 `node bot.js` 即可啟動機器人。
