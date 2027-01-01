/**
 * FlightDealAsia — Telegram Bot 自動同步機器人
 * 零第三方套件依賴 (Zero Dependency)，使用 Node.js 18+ 原生 fetch
 * 
 * 核心功能：
 * 1. 雙向交談流程：
 *    - 流程 A：發送 Deal 文字 ➔ 寫入 deals.csv ➔ 提示發送截圖 ➔ 存入對應目錄 ➔ 推送雲端
 *    - 流程 B：發送截圖照片 ➔ 暫存圖片 ➔ 提示發送 Deal 文字 ➔ 寫入 deals.csv 並建立目錄儲存圖片 ➔ 推送雲端
 * 2. 雲端同步防護：
 *    - 上傳 GitHub 前先主動拉取遠端最新變更 (git pull --rebase)
 *    - 純 Git Diff 比對：直接比對 Git HEAD 與當前 CSV 差異，自動重新命名 screenshot/ 資料夾（無多餘快照）
 *    - 遠端拉取與更名後立即重新編譯 index.html，保證網頁資料 100% 同步
 *    - /cancel 取消操作時自動從 deals.csv 刪除該筆 Deal 並清理空資料夾
 * 3. 快捷鍵盤工具箱 (ReplyKeyboardMarkup) 與官方指令選單
 */

const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

// ========== 設定檔載入 ==========

const configPath = path.join(__dirname, 'config.json');
if (!fs.existsSync(configPath)) {
  console.error('❌ 找不到 config.json，請先複製並設定 config.json！');
  process.exit(1);
}

const config = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
const BOT_TOKEN = config.bot_token;
const ALLOWED_CHATS = config.allowed_chat_ids || [];
const AUTO_PUSH = config.auto_push !== false;
const GITHUB_PUSH_URL = config.github_push_url;

if (!BOT_TOKEN || BOT_TOKEN === 'YOUR_TELEGRAM_BOT_TOKEN_HERE') {
  if (require.main === module) {
    console.error('❌ 請先在 config.json 填入有效的 Telegram bot_token！');
    console.log('👉 可向 Telegram 上的 @BotFather 申請免費 Bot Token。');
    process.exit(1);
  } else {
    console.log('ℹ️ [Test/Module Mode] BOT_TOKEN 尚未設定真實憑證');
  }
}

const API_BASE = 'https://api.telegram.org/bot' + BOT_TOKEN;
const FILE_BASE = 'https://api.telegram.org/file/bot' + BOT_TOKEN;

// ========== 使用者會話狀態 (User Session States) ==========

const userSessions = {};

// 暫存資料夾
const TEMP_BASE_DIR = path.join(__dirname, 'temp_pending_photos');
if (!fs.existsSync(TEMP_BASE_DIR)) {
  fs.mkdirSync(TEMP_BASE_DIR, { recursive: true });
}

// 判斷截圖連結是否代表「無截圖」
function isNoScreenshot(value) {
  const v = String(value || '').trim().toLowerCase();
  return !v || v === '無' || v === 'none' || v === 'n/a' || v === '-' || v === '—';
}

// 取得台灣時間當前日期 (YYYY-MM-DD)
function getTaipeiToday() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Taipei' }).format(new Date());
}

// 清理特定 chat 的暫存照片
function clearTempPhotos(chatId) {
  const userTempDir = path.join(TEMP_BASE_DIR, String(chatId));
  if (fs.existsSync(userTempDir)) {
    try {
      fs.rmSync(userTempDir, { recursive: true, force: true });
    } catch (err) {
      console.warn('⚠️ 清理暫存照片失敗 (' + chatId + '):', err.message);
    }
  }
}

// ========== 快捷按鈕工具箱鍵盤 (ReplyKeyboardMarkup) ==========

const TOOLBOX_KEYBOARD = {
  keyboard: [
    [{ text: '➕ 新增 Deal 格式' }, { text: '✅ 完成 Deal (/done)' }],
    [{ text: '🚀 同步發布網頁 (/push)' }, { text: '⚙️ 重新編譯 (/build)' }],
    [{ text: '🔄 比對修復資料夾 (/sync)' }, { text: '📋 最近清單 (/list)' }],
    [{ text: '📊 系統狀態 (/status)' }, { text: '⏭️ 略過截圖 (/skip)' }],
    [{ text: '❌ 取消操作 (/cancel)' }, { text: '❓ 使用說明 (/help)' }]
  ],
  resize_keyboard: true,
  is_persistent: true
};

// ========== Telegram API 輔助函式 ==========

async function tgApi(method, body = {}) {
  const res = await fetch(API_BASE + '/' + method, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  const data = await res.json();
  if (!data.ok) {
    throw new Error('Telegram API Error: ' + data.description);
  }
  return data.result;
}

async function sendMessage(chatId, text, extra = {}) {
  const finalExtra = {
    parse_mode: 'Markdown',
    reply_markup: TOOLBOX_KEYBOARD,
    ...extra
  };
  try {
    return await tgApi('sendMessage', {
      chat_id: chatId,
      text: text,
      ...finalExtra
    });
  } catch (err) {
    // 若 Markdown 解析失敗，自動降級為純文字發送，確保訊息 100% 能送達
    if (err.message && (err.message.includes("can't parse entities") || err.message.includes('entity'))) {
      console.warn('⚠️ Telegram Markdown 解析失敗，自動降級為純文字發送:', err.message);
      const fallbackExtra = { ...finalExtra };
      delete fallbackExtra.parse_mode;
      return await tgApi('sendMessage', {
        chat_id: chatId,
        text: text,
        ...fallbackExtra
      });
    }
    throw err;
  }
}

// 註冊 Telegram 官方指令選單 (輸入框左側 / 選單)
async function registerBotCommands() {
  try {
    await tgApi('setMyCommands', {
      commands: [
        { command: 'push', description: '🚀 同步遠端、比對資料夾、編譯並發布至 GitHub' },
        { command: 'sync', description: '🔄 比對 CSV 截圖連結並重新命名資料夾' },
        { command: 'done', description: '✅ 完成當前 Deal 並關閉照片追加通道' },
        { command: 'build', description: '⚙️ 重新編譯本地網頁' },
        { command: 'list', description: '📋 查看最近的 Deals 清單' },
        { command: 'status', description: '📊 查看機器人與會話狀態' },
        { command: 'skip', description: '⏭️ 略過截圖上傳直接推送' },
        { command: 'cancel', description: '❌ 取消當前操作並清理未完成記錄' },
        { command: 'help', description: '❓ 顯示使用說明與快捷按鈕' }
      ]
    });
    console.log('🤖 Telegram 官方指令選單 (setMyCommands) 已成功註冊');
  } catch (err) {
    console.warn('⚠️ 註冊 Telegram 指令選單失敗 (非致命):', err.message);
  }
}

// 下載 Telegram 照片到本地檔案
async function downloadTelegramPhoto(fileId, targetFilePath) {
  const fileInfo = await tgApi('getFile', { file_id: fileId });
  const fileUrl = FILE_BASE + '/' + fileInfo.file_path;

  const res = await fetch(fileUrl);
  if (!res.ok) {
    throw new Error('下載失敗 HTTP ' + res.status + ': ' + res.statusText);
  }
  const arrayBuffer = await res.arrayBuffer();
  fs.writeFileSync(targetFilePath, Buffer.from(arrayBuffer));
  return targetFilePath;
}

// 計算目標資料夾中下一張截圖的標準名稱
function getNextScreenshotName(targetDir) {
  const existing = fs.readdirSync(targetDir).filter(f => {
    const ext = path.extname(f).toLowerCase();
    return ['.png', '.jpg', '.jpeg', '.webp'].includes(ext);
  });
  if (existing.length === 0) {
    return 'deal_screenshot.png';
  }
  return 'deal_screenshot_' + (existing.length + 1) + '.png';
}

// ========== 本地編譯與 Git 同步 ==========

function runBuild(options = {}) {
  const prune = options.prune !== false;
  const cmd = prune ? 'node build.js --prune' : 'node build.js --no-prune';
  try {
    const output = execSync(cmd, { cwd: __dirname, encoding: 'utf-8' });
    console.log('✅ 本地編譯成功' + (prune ? ' (含清理 3 天過期截圖資料夾與 deals.csv)' : ''));
    return { ok: true, output };
  } catch (err) {
    console.error('❌ 編譯失敗:', err.message);
    return { ok: false, error: err.message };
  }
}

function ensureGitIdentity() {
  try {
    const email = execSync('git config user.email', { cwd: __dirname, encoding: 'utf-8' }).trim();
    if (!email) {
      execSync('git config user.email "bot@flightdealasia.local"', { cwd: __dirname });
      execSync('git config user.name "FlightDeal Bot"', { cwd: __dirname });
      console.log('🔧 已自動設定本地 Git 使用者身分 (FlightDeal Bot)');
    }
  } catch (_) {
    try {
      execSync('git config user.email "bot@flightdealasia.local"', { cwd: __dirname });
      execSync('git config user.name "FlightDeal Bot"', { cwd: __dirname });
      console.log('🔧 已自動設定本地 Git 使用者身分 (FlightDeal Bot)');
    } catch (e) {}
  }
}

function formatGitError(err) {
  if (!err) return '未知錯誤';
  const firstLine = String(err).split('\n')[0].replace(/[`*_\\]/g, '').trim();
  return firstLine.length > 100 ? firstLine.substring(0, 100) + '...' : firstLine;
}

function syncRemote() {
  if (!GITHUB_PUSH_URL) return { ok: true, message: '未設定遠端 URL，跳過拉取' };
  try {
    execSync('git pull --autostash --rebase ' + GITHUB_PUSH_URL + ' main', {
      cwd: __dirname,
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe']
    });
    console.log('🔄 遠端最新資料同步成功');
    return { ok: true };
  } catch (err) {
    console.warn('⚠️ git pull 失敗或衝突:', err.message);
    try { execSync('git rebase --abort', { cwd: __dirname }); } catch (_) {}
    return { ok: false, error: err.message };
  }
}

// ========== 純 Git Diff 比對：截圖連結變更 ➔ 自動更名 screenshot 資料夾 ==========

function syncFoldersFromCsv() {
  const csvPath = path.join(__dirname, 'data', 'deals.csv');
  if (!fs.existsSync(csvPath)) return [];

  let headContent = '';
  try {
    headContent = execSync('git show HEAD:data/deals.csv', { cwd: __dirname, encoding: 'utf-8' });
  } catch (err) {
    return [];
  }

  const currentContent = fs.readFileSync(csvPath, 'utf-8');
  if (headContent.trim() === currentContent.trim()) {
    return [];
  }

  // 1. 解析 Git HEAD (前次版本)，透過 parseCsvInput 支援價格逗號與完整欄位
  const headLines = headContent.trim().split('\n').filter(l => l.trim());
  const headMap = new Map();
  for (let i = 1; i < headLines.length; i++) {
    const parsed = parseCsvInput(headLines[i]);
    if (parsed.ok && parsed.deal && parsed.deal.folder) {
      const d = parsed.deal;
      const key = d.date + '|' + d.days + '|' + d.departure + '|' + d.destination + '|' + d.airline;
      headMap.set(key, d.folder.trim());
    }
  }

  // 2. 比對當前 deals.csv 變更
  const currentLines = currentContent.trim().split('\n').filter(l => l.trim());
  const renamedList = [];

  for (let i = 1; i < currentLines.length; i++) {
    const parsed = parseCsvInput(currentLines[i]);
    if (!parsed.ok || !parsed.deal || !parsed.deal.folder) continue;

    const d = parsed.deal;
    if (isNoScreenshot(d.folder)) continue;
    const key = d.date + '|' + d.days + '|' + d.departure + '|' + d.destination + '|' + d.airline;
    const newFolder = d.folder.trim();
    const oldFolder = headMap.get(key);

    if (oldFolder && !isNoScreenshot(oldFolder) && newFolder && oldFolder !== newFolder) {
      const oldPath = path.join(__dirname, 'screenshot', oldFolder);
      const newPath = path.join(__dirname, 'screenshot', newFolder);

      if (fs.existsSync(oldPath) && !fs.existsSync(newPath)) {
        try {
          fs.renameSync(oldPath, newPath);
          console.log('🔄 [Git Diff 比對自動更名] screenshot 資料夾: "' + oldFolder + '" ➔ "' + newFolder + '"');
          renamedList.push({ oldFolder, newFolder });
        } catch (err) {
          console.error('❌ 資料夾更名失敗 (' + oldFolder + ' -> ' + newFolder + '):', err.message);
        }
      }
    }
  }

  return renamedList;
}

function runPush(specificFolder = null) {
  if (!GITHUB_PUSH_URL) return { ok: false, error: '未設定 github_push_url' };
  try {
    ensureGitIdentity();

    // 1. 推送前先拉取遠端最新變更 (git pull --rebase)
    syncRemote();

    // 2. 基於 Git Diff 比對 CSV 截圖連結變更，並自動更名 screenshot 資料夾
    const renamed = syncFoldersFromCsv();
    if (renamed.length > 0) {
      console.log('📁 已自動完成 ' + renamed.length + ' 個截圖資料夾更名');
    }

    // 3. 在拉取遠端變更與資料夾更名後，執行本地編譯並同步清理超過 3 天的過期 Deal 與截圖資料夾！
    const buildRes = runBuild({ prune: true });

    let prunedCount = 0;
    if (buildRes && buildRes.output) {
      const match = buildRes.output.match(/發現 (\d+) 筆超出/);
      if (match) {
        prunedCount = parseInt(match[1], 10);
      }
    }

    // 4. 加入 TG 機器人相關的資料檔案（使用 -A 追蹤更名與刪除）
    execSync('git add "data/deals.csv" "index.html"', { cwd: __dirname });

    if (specificFolder && !isNoScreenshot(specificFolder)) {
      const folderRel = path.join('screenshot', specificFolder);
      if (fs.existsSync(path.join(__dirname, folderRel))) {
        execSync('git add "' + folderRel + '"', { cwd: __dirname });
      }
    }
    // 追蹤 screenshot 下的所有變更（包含資料夾更名與刪除）
    execSync('git add -A "screenshot/"', { cwd: __dirname });

    const staged = execSync('git diff --cached --name-only', { cwd: __dirname, encoding: 'utf-8' });
    if (!staged.trim()) {
      return { ok: true, message: '沒有資料變更，無需推送', renamedCount: renamed.length, prunedCount };
    }

    const timestamp = new Date().toISOString().replace('T', ' ').substring(0, 19);
    execSync('git commit -m "chore: update deals from Telegram Bot (' + timestamp + ')"', { cwd: __dirname });
    execSync('git push ' + GITHUB_PUSH_URL + ' main', { cwd: __dirname });
    console.log('🚀 已成功推送到 GitHub');
    return { ok: true, renamedCount: renamed.length, prunedCount };
  } catch (err) {
    console.error('❌ 推送失敗:', err.message);
    return { ok: false, error: err.message };
  }
}

// ========== CSV 解析與寫入邏輯 ==========

const FIELD_NAMES = ['日期', '天數', '出發地', '到達地', '價格', '航空公司', '購買平台', '截圖連結'];

function parseCsvLine(line) {
  const fields = [];
  let cur = '', inQ = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQ && line[i + 1] === '"') { cur += '"'; i++; }
      else inQ = !inQ;
    } else if (ch === ',' && !inQ) {
      fields.push(cur.trim());
      cur = '';
    } else if (ch !== '\r') {
      cur += ch;
    }
  }
  fields.push(cur.trim());
  return fields;
}

function parseCsvInput(text) {
  const rawFields = parseCsvLine(text.trim());

  if (rawFields.length === 9 || rawFields.length === 10) {
    if (/^\d{1,3}$/.test(rawFields[4]) && /^\d{3}$/.test(rawFields[5])) {
      rawFields[4] = '"' + rawFields[4] + ',' + rawFields[5] + '"';
      rawFields.splice(5, 1);
    }
  }

  if (rawFields.length < 8) {
    return {
      ok: false,
      error: '❌ *格式錯誤：輸入欄位不足*\n您輸入了 ' + rawFields.length + ' 個欄位，標準格式需要 8 個欄位。\n\n📋 *標準格式：*\n`日期,天數,出發地,到達地,價格,航空公司,購買平台,截圖連結`\n\n📌 *範例：*\n`2026-11-10,14,TPE 台北,MXP 米蘭,22,729,阿提哈德航空,Trip.com,2026-11-10阿提哈德航空`'
    };
  }

  if (rawFields.length > 9) {
    return {
      ok: false,
      error: '❌ *格式錯誤：欄位過多*\n您輸入了 ' + rawFields.length + ' 個欄位。請檢查是否在非價格項目中誤加了半形逗號 `,`。'
    };
  }

  for (let i = 0; i < 8; i++) {
    if (!rawFields[i] || rawFields[i].trim() === '') {
      return {
        ok: false,
        error: '❌ *格式錯誤：缺少「' + FIELD_NAMES[i] + '」*\n第 ' + (i + 1) + ' 個欄位（' + FIELD_NAMES[i] + '）不能為空，請檢查後重新傳送！'
      };
    }
  }

  const datePattern = /^\d{4}-\d{2}-\d{2}$/;
  if (!datePattern.test(rawFields[0])) {
    return {
      ok: false,
      error: '❌ *日期格式錯誤*\n第 1 欄「日期」必須為 `YYYY-MM-DD` 格式（例如 `2026-11-10`），您輸入的是：`' + rawFields[0] + '`'
    };
  }

  let updatedDate = rawFields[8];
  if (!updatedDate || !datePattern.test(updatedDate.trim())) {
    updatedDate = getTaipeiToday();
  } else {
    updatedDate = updatedDate.trim();
  }

  const finalFields = [
    rawFields[0].trim(),
    rawFields[1].trim(),
    rawFields[2].trim(),
    rawFields[3].trim(),
    rawFields[4].trim(),
    rawFields[5].trim(),
    rawFields[6].trim(),
    rawFields[7].trim(),
    updatedDate
  ];

  return {
    ok: true,
    deal: {
      date: finalFields[0],
      days: finalFields[1],
      departure: finalFields[2],
      destination: finalFields[3],
      price: finalFields[4],
      airline: finalFields[5],
      platform: finalFields[6],
      folder: finalFields[7],
      screenshot: finalFields[7],
      updatedDate: finalFields[8],
      rawLine: finalFields.join(',')
    }
  };
}

function appendDealToCsv(deal) {
  const csvPath = path.join(__dirname, 'data', 'deals.csv');
  let content = '';
  if (fs.existsSync(csvPath)) {
    content = fs.readFileSync(csvPath, 'utf-8');
  }

  const lines = content.trim().split('\n').filter(l => l.trim());
  if (lines.length === 0) {
    content = '日期,天數,出發地,到達地,價格,航空公司,購買平台,截圖連結,更新日期\r\n';
  } else if (!content.endsWith('\n') && !content.endsWith('\r\n')) {
    content += '\r\n';
  }

  content += deal.rawLine + '\r\n';
  fs.writeFileSync(csvPath, content, 'utf-8');
  console.log('📝 已成功寫入 deals.csv: ' + deal.rawLine);
}

function removeDealFromCsv(deal) {
  const csvPath = path.join(__dirname, 'data', 'deals.csv');
  if (!fs.existsSync(csvPath)) return false;
  const content = fs.readFileSync(csvPath, 'utf-8');
  const lines = content.split('\n');
  if (lines.length <= 1) return false;

  const header = lines[0];
  const dataLines = lines.slice(1).filter(l => l.trim());

  let removeIndex = -1;
  for (let i = dataLines.length - 1; i >= 0; i--) {
    const fields = parseCsvLine(dataLines[i]);
    const matchDate = !deal.date || fields[0] === deal.date;
    const matchDep = !deal.departure || fields[2] === deal.departure;
    const matchDest = !deal.destination || fields[3] === deal.destination;
    const matchFolder = !deal.folder || fields[7] === deal.folder || fields[7] === deal.screenshot;
    if (matchDate && matchDep && matchDest && matchFolder) {
      removeIndex = i;
      break;
    }
  }

  if (removeIndex !== -1) {
    const removedLine = dataLines.splice(removeIndex, 1)[0];
    const newContent = [header, ...dataLines].join('\n') + (dataLines.length > 0 ? '\n' : '');
    fs.writeFileSync(csvPath, newContent, 'utf-8');
    console.log('🗑️ 已自 deals.csv 移除取消的 Deal: ' + removedLine);
    return true;
  }
  return false;
}

// ========== 訊息分發 (Dispatcher) ==========

function isCommand(text, aliases) {
  const clean = text.trim();
  return aliases.some(alias => clean === alias || clean.startsWith(alias + ' '));
}

async function handleMessage(msg) {
  const chatId = msg.chat.id;

  if (ALLOWED_CHATS.length > 0 && !ALLOWED_CHATS.includes(chatId)) {
    console.warn('⛔ 未授權的使用者嘗試訪問: ' + chatId);
    await sendMessage(chatId, '⛔ 您好，此機器人為私人專用。您的 Chat ID 是 `' + chatId + '`，尚未加入授權白名單。');
    return;
  }

  if (msg.photo && msg.photo.length > 0) {
    await handlePhotoMessage(msg);
    return;
  }

  const text = (msg.text || '').trim();
  if (!text) return;

  if (isCommand(text, ['/start', '/help', '❓ 使用說明 (/help)', '❓ 使用說明'])) {
    await sendHelpMessage(chatId);
    return;
  }

  if (isCommand(text, ['➕ 新增 Deal 格式', '➕ 新增 Deal'])) {
    await sendMessage(chatId, '📝 *【新增 Deal 格式範例】*\n\n請直接複製以下格式修改後傳送給機器人：\n`日期,天數,出發地,到達地,價格,航空公司,購買平台,截圖連結`\n\n📌 *填寫範例（可直接長按複製修改）：*\n`2026-11-10,14,TPE 台北,MXP 米蘭,22,729,阿提哈德航空,Trip.com,2026-11-10阿提哈德航空`\n\n💡 *說明：*\n• 第 9 欄「更新日期」未填寫時，系統將自動填入今日日期。\n• 或您也可以直接在此【傳送一張機票截圖照片】，機器人會引導您填寫文字！');
    return;
  }

  if (isCommand(text, ['/cancel', '❌ 取消操作 (/cancel)', '❌ 取消操作'])) {
    const session = userSessions[chatId];
    if (session && session.timer) {
      clearTimeout(session.timer);
    }

    let removedFromCsv = false;
    if (session && session.deal) {
      removedFromCsv = removeDealFromCsv(session.deal);

      if (session.folder && !isNoScreenshot(session.folder)) {
        const folderDir = path.join(__dirname, 'screenshot', session.folder);
        if (fs.existsSync(folderDir)) {
          try {
            const files = fs.readdirSync(folderDir);
            if (files.length === 0) {
              fs.rmdirSync(folderDir);
              console.log('🗑️ 已清理未存照片的空資料夾: screenshot/' + session.folder);
            }
          } catch (e) {
            console.warn('清理空資料夾失敗:', e.message);
          }
        }
      }

      runBuild();
    }

    delete userSessions[chatId];
    clearTempPhotos(chatId);

    const replyMsg = removedFromCsv
      ? '❌ *已取消當前操作！*\n已將該筆未完成的 Deal 自 `deals.csv` 刪除，並同步重新編譯網頁。'
      : '❌ 已取消當前操作，狀態已重置為閒置。';

    await sendMessage(chatId, replyMsg);
    return;
  }

  if (isCommand(text, ['/done', '✅ 完成 Deal (/done)', '✅ 完成 Deal'])) {
    const session = userSessions[chatId];
    if (session) {
      if (session.timer) clearTimeout(session.timer);
      const f = session.folder || '當前 Deal';
      const noShot = isNoScreenshot(session.folder);
      const needsPublish = session.state === 'WAITING_PHOTO' && ((session.photoCount || 0) === 0 || noShot);
      delete userSessions[chatId];
      clearTempPhotos(chatId);

      let pushMsg = '';
      if (needsPublish) {
        await sendMessage(chatId, '⚙️ 正在編譯網頁' + (AUTO_PUSH ? '並推送 Deal 至 GitHub' : '') + '...');
        if (AUTO_PUSH) {
          const pushRes = runPush(noShot ? null : session.folder);
          if (pushRes.ok) {
            const pruneInfo = pushRes.prunedCount > 0 ? '（已同步清理 ' + pushRes.prunedCount + ' 筆逾期截圖與 Deal）' : '';
            pushMsg = '\n🚀 *已自動編譯並推送到 GitHub！*' + (pruneInfo ? '\n' + pruneInfo : '') + '\n🌐 線上預覽: https://saojsm.github.io/FlightDealAsia/';
          } else {
            pushMsg = '\n⚠️ 推送失敗: `' + formatGitError(pushRes.error) + '`';
          }
        } else {
          const buildRes = runBuild({ prune: true });
          if (buildRes.ok) {
            pushMsg = '\n✅ 已重新編譯本地網頁（auto_push 已關閉，請手動執行 /push）。';
          } else {
            pushMsg = '\n❌ 編譯失敗: `' + formatGitError(buildRes.error) + '`';
          }
        }
      }

      const channelNote = noShot ? '此筆為無截圖 Deal。' : '照片追加通道已關閉。';
      await sendMessage(chatId, '✅ *已完成 Deal「`' + f + '`」的建立！*\n' + channelNote + pushMsg + '\n\n若要新增下一筆 Deal，可直接點擊快捷鍵盤或發送文字/照片！');
    } else {
      await sendMessage(chatId, 'ℹ️ 目前沒有進行中的會話。若要新增 Deal，可隨時發送文字或照片！');
    }
    return;
  }

  if (isCommand(text, ['/skip', '⏭️ 略過截圖 (/skip)', '⏭️ 略過截圖'])) {
    await handleSkipPhoto(chatId);
    return;
  }

  if (isCommand(text, ['/status', '📊 系統狀態 (/status)', '📊 系統狀態'])) {
    await sendStatusMessage(chatId);
    return;
  }

  if (isCommand(text, ['/list', '📋 最近清單 (/list)', '📋 最近清單'])) {
    await sendListMessage(chatId);
    return;
  }

  if (isCommand(text, ['/build', '⚙️ 重新編譯 (/build)', '⚙️ 重新編譯'])) {
    await sendMessage(chatId, '⚙️ 正在重新編譯網頁並清理逾期資料...');
    const res = runBuild({ prune: true });
    if (res.ok) {
      let pruneInfo = '';
      if (res.output) {
        const m = res.output.match(/發現 (\d+) 筆超出/);
        if (m) pruneInfo = '\n🧹 已同步清理 ' + m[1] + ' 筆超過 3 天的過期 Deal 與截圖資料夾。';
      }
      await sendMessage(chatId, '✅ *網頁編譯與清理成功！*' + pruneInfo + '\n若要發布至線上請發送 /push');
    } else {
      await sendMessage(chatId, '❌ 編譯失敗: ' + res.error);
    }
    return;
  }

  if (isCommand(text, ['/sync', '🔄 比對修復資料夾 (/sync)', '🔄 比對修復資料夾'])) {
    await sendMessage(chatId, '🔄 正在比對 deals.csv 截圖連結與磁碟資料夾...');
    syncRemote();
    const renamed = syncFoldersFromCsv();
    runBuild({ prune: true });
    if (renamed.length > 0) {
      const details = renamed.map(r => '• `' + r.oldFolder + '` ➔ `' + r.newFolder + '`').join('\n');
      const pushRes = runPush();
      let pushText = pushRes.ok ? '\n🚀 已自動推送更名至 GitHub！' : '\n⚠️ 推送失敗: ' + formatGitError(pushRes.error);
      await sendMessage(chatId, '✅ *已成功更名並重新連結 ' + renamed.length + ' 個截圖資料夾：*\n' + details + pushText);
    } else {
      await sendMessage(chatId, '✅ 比對完成，所有截圖資料夾皆與 CSV 截圖連結一致，無需更名。');
    }
    return;
  }

  if (isCommand(text, ['/push', '🚀 同步發布網頁 (/push)', '🚀 同步發布網頁'])) {
    await sendMessage(chatId, '🚀 正在拉取遠端最新資料、清理過期資料、比對資料夾、編譯並發布到 GitHub...');
    const res = runPush();
    if (res.ok) {
      let extraNote = '';
      if (res.prunedCount > 0) {
        extraNote += '\n🧹 已同步清理 ' + res.prunedCount + ' 筆超過 3 天的過期 Deal 與截圖資料夾！';
      }
      if (res.renamedCount > 0) {
        extraNote += '\n🔄 已自動同步更名 ' + res.renamedCount + ' 個截圖資料夾！';
      }
      await sendMessage(chatId, '🎉 *已成功同步並推送到 GitHub！*' + extraNote + '\n\n⚡ GitHub Actions 正在發布更新（約需 30~60 秒生效）。\n🌐 網址: https://saojsm.github.io/FlightDealAsia/\n_💡 若網頁未即時更新出發地/到達地，請重新整理網頁清除快取。_');
    } else {
      await sendMessage(chatId, '❌ 推送失敗: `' + formatGitError(res.error) + '`');
    }
    return;
  }

  await handleTextMessage(chatId, text);
}

// ========== 雙向對話：文字輸入邏輯 ==========

async function handleTextMessage(chatId, text) {
  const session = userSessions[chatId];
  const parseRes = parseCsvInput(text);

  if (!parseRes.ok) {
    if (session && session.state === 'WAITING_TEXT') {
      await sendMessage(chatId, parseRes.error);
    } else {
      if (!text.includes(',')) {
        await sendMessage(chatId, '❓ 未知訊息。若要新增 Deal，請點擊下方【➕ 新增 Deal 格式】按鈕，或傳送標準格式文字：\n`日期,天數,出發地,到達地,價格,航空公司,購買平台,截圖連結`\n\n📌 範例：\n`2026-11-10,14,TPE 台北,MXP 米蘭,22,729,阿提哈德航空,Trip.com,2026-11-10阿提哈德航空`\n\n或直接傳送一張【機票截圖照片】，機器人會引導您填寫文字！');
      } else {
        await sendMessage(chatId, parseRes.error);
      }
    }
    return;
  }

  const deal = parseRes.deal;

  if (session && session.state === 'WAITING_TEXT' && session.pendingPhotos && session.pendingPhotos.length > 0) {
    await completeDealWithPendingPhotos(chatId, deal, session.pendingPhotos);
    return;
  }

  await startDealWaitingPhoto(chatId, deal);
}

async function startDealWaitingPhoto(chatId, deal) {
  syncRemote();

  const noShot = isNoScreenshot(deal.folder);
  if (!noShot) {
    const targetDir = path.join(__dirname, 'screenshot', deal.folder);
    if (!fs.existsSync(targetDir)) {
      fs.mkdirSync(targetDir, { recursive: true });
    }
  }

  appendDealToCsv(deal);
  runBuild();

  userSessions[chatId] = {
    state: 'WAITING_PHOTO',
    folder: deal.folder,
    deal: deal,
    photoCount: 0,
    noScreenshot: noShot,
    timestamp: Date.now()
  };

  if (noShot) {
    await sendMessage(chatId, '📝 *已成功記錄 Deal 資料（無截圖）！*\n\n✈️ *' + deal.departure + '* ➔ *' + deal.destination + '*\n📅 日期: ' + deal.date + ' [' + deal.days + ' 天]\n💰 價格: *NT$ ' + deal.price + '*\n🏢 航空公司: ' + deal.airline + '\n🛒 購買平台: ' + deal.platform + '\n📁 截圖連結: `' + deal.folder + '`\n\n✅ *【下一步：點擊完成即可上傳】*\n此筆為無截圖 Deal，不會建立截圖資料夾。\n請確認資料無誤後點擊【✅ 完成 Deal (/done)】或【⏭️ 略過截圖 (/skip)】立即編譯並推送到 GitHub！\n_（若想取消可點擊【❌ 取消操作】刪除此記錄）_');
  } else {
    await sendMessage(chatId, '📝 *已成功記錄 Deal 資料！*\n\n✈️ *' + deal.departure + '* ➔ *' + deal.destination + '*\n📅 日期: ' + deal.date + ' [' + deal.days + ' 天]\n💰 價格: *NT$ ' + deal.price + '*\n🏢 航空公司: ' + deal.airline + '\n🛒 購買平台: ' + deal.platform + '\n📁 截圖連結: `' + deal.folder + '`\n\n📸 *【下一步：請傳送截圖】*\n請直接在此*傳送照片*（支援傳送一張或多張）。\n照片將自動存入 `screenshot/' + deal.folder + '/` 並同步至雲端！\n_（若暫無截圖可點擊【⏭️ 略過截圖】；若想取消可點擊【❌ 取消操作】刪除此記錄）_');
  }
}

async function completeDealWithPendingPhotos(chatId, deal, pendingPhotos) {
  await sendMessage(chatId, '⚙️ 正在建立 Deal 資料夾並將暫存截圖存入...');

  syncRemote();

  const targetDir = path.join(__dirname, 'screenshot', deal.folder);
  if (!fs.existsSync(targetDir)) {
    fs.mkdirSync(targetDir, { recursive: true });
  }

  let savedCount = 0;
  for (const tempPath of pendingPhotos) {
    if (fs.existsSync(tempPath)) {
      const nextName = getNextScreenshotName(targetDir);
      const destPath = path.join(targetDir, nextName);
      fs.copyFileSync(tempPath, destPath);
      savedCount++;
    }
  }

  clearTempPhotos(chatId);
  delete userSessions[chatId];

  appendDealToCsv(deal);
  runBuild();

  let pushMsg = '';
  if (AUTO_PUSH) {
    const pushRes = runPush(deal.folder);
    if (pushRes.ok) {
      const pruneInfo = pushRes.prunedCount > 0 ? '（已同步清理 ' + pushRes.prunedCount + ' 筆逾期截圖與 Deal）' : '';
      pushMsg = '\n🚀 *已自動推送到 GitHub，網頁正在部署更新！*' + (pruneInfo ? '\n' + pruneInfo : '');
    } else {
      pushMsg = '\n⚠️ 推送 GitHub 失敗: `' + formatGitError(pushRes.error) + '`';
    }
  }

  await sendMessage(chatId, '🎉 *Deal 與截圖已成功建立並完成！*\n\n✈️ *' + deal.departure + '* ➔ *' + deal.destination + '*\n📅 日期: ' + deal.date + ' [' + deal.days + ' 天]\n💰 價格: *NT$ ' + deal.price + '*\n🏢 航空公司: ' + deal.airline + '\n🛒 購買平台: ' + deal.platform + '\n📁 截圖連結: `' + deal.folder + '`（共存入 ' + savedCount + ' 張截圖）' + pushMsg + '\n\n🌐 線上預覽: https://saojsm.github.io/FlightDealAsia/');
}

// ========== 雙向對話：照片輸入邏輯 ==========

async function handlePhotoMessage(msg) {
  const chatId = msg.chat.id;
  const caption = (msg.caption || '').trim();
  const session = userSessions[chatId];

  const photo = msg.photo[msg.photo.length - 1];
  const fileId = photo.file_id;

  if (caption) {
    const directRes = parseCsvInput(caption);
    if (directRes.ok) {
      const userTempDir = path.join(TEMP_BASE_DIR, String(chatId));
      if (!fs.existsSync(userTempDir)) fs.mkdirSync(userTempDir, { recursive: true });
      const tempPath = path.join(userTempDir, 'temp_' + Date.now() + '.png');
      await downloadTelegramPhoto(fileId, tempPath);
      await completeDealWithPendingPhotos(chatId, directRes.deal, [tempPath]);
      return;
    }
  }

  if (session && session.state === 'WAITING_PHOTO' && session.folder) {
    if (isNoScreenshot(session.folder)) {
      await sendMessage(chatId, 'ℹ️ 當前 Deal 的截圖連結已設定為 `' + session.folder + '`（無截圖）。\n請點擊【✅ 完成 Deal (/done)】直接編譯並推送，或點擊【❌ 取消操作】重新輸入截圖資料夾名稱。');
      return;
    }
    await savePhotoToExistingFolder(chatId, session.folder, fileId, session);
    return;
  }

  if (caption) {
    const targetPath = path.join(__dirname, 'screenshot', caption);
    if (fs.existsSync(targetPath)) {
      await savePhotoToExistingFolder(chatId, caption, fileId);
      return;
    }
  }

  const userTempDir = path.join(TEMP_BASE_DIR, String(chatId));
  if (!fs.existsSync(userTempDir)) {
    fs.mkdirSync(userTempDir, { recursive: true });
  }

  const tempFilePath = path.join(userTempDir, 'photo_' + Date.now() + '_' + Math.random().toString(36).substring(2, 7) + '.png');
  try {
    await downloadTelegramPhoto(fileId, tempFilePath);

    if (session && session.state === 'WAITING_TEXT') {
      session.pendingPhotos.push(tempFilePath);
      await sendMessage(chatId, '📸 *已收到第 ' + session.pendingPhotos.length + ' 張截圖！*\n請傳送此 Deal 的文字資料以完成建立，或可繼續發送更多照片。\n或隨時點擊【❌ 取消操作】取消。');
    } else {
      userSessions[chatId] = {
        state: 'WAITING_TEXT',
        pendingPhotos: [tempFilePath],
        timestamp: Date.now()
      };

      await sendMessage(chatId, '📸 *已收到機票截圖！*\n\n📝 *【下一步：請傳送此 Deal 的文字資料】*\n請點擊下方【➕ 新增 Deal 格式】獲取範本，或直接修改複製以下格式傳送：\n`日期,天數,出發地,到達地,價格,航空公司,購買平台,截圖連結`\n\n📌 範例：\n`2026-11-10,14,TPE 台北,MXP 米蘭,22,729,阿提哈德航空,Trip.com,2026-11-10阿提哈德航空`\n\n_（第 9 欄「更新日期」未提供將自動填入今日日期；若還有其他截圖可繼續發送；或隨時點擊【❌ 取消操作】取消）_');
    }
  } catch (err) {
    console.error('❌ 照片暫存失敗:', err);
    await sendMessage(chatId, '❌ 照片下載暫存失敗: ' + err.message);
  }
}

async function savePhotoToExistingFolder(chatId, folderName, fileId, session = null) {
  const targetDir = path.join(__dirname, 'screenshot', folderName);
  if (!fs.existsSync(targetDir)) {
    fs.mkdirSync(targetDir, { recursive: true });
  }

  try {
    const nextFileName = getNextScreenshotName(targetDir);
    const savePath = path.join(targetDir, nextFileName);
    await downloadTelegramPhoto(fileId, savePath);

    console.log('📸 已儲存截圖: ' + folderName + '/' + nextFileName);

    if (session) {
      session.photoCount = (session.photoCount || 0) + 1;

      if (session.timer) clearTimeout(session.timer);
      session.timer = setTimeout(async () => {
        if (userSessions[chatId] && userSessions[chatId].folder === folderName) {
          delete userSessions[chatId];
          clearTempPhotos(chatId);
          console.log('⏱️ 會話已自動結束 (' + folderName + ')');
          await sendMessage(chatId, '⏱️ *會話已自動結束*（Deal「`' + folderName + '`」的照片追加通道已關閉）。\n\n若要新增下一筆 Deal，請直接發送文字（方式一）或照片（方式二）！');
        }
      }, 30000);
    }

    runBuild();
    let pushMsg = '';
    if (AUTO_PUSH) {
      const pushRes = runPush(folderName);
      if (pushRes.ok) {
        const pruneInfo = pushRes.prunedCount > 0 ? '（已清理 ' + pushRes.prunedCount + ' 筆逾期截圖與 Deal）' : '';
        pushMsg = '🚀 已自動推送到 GitHub！' + (pruneInfo ? ' ' + pruneInfo : '');
      } else {
        pushMsg = '⚠️ 推送失敗: `' + formatGitError(pushRes.error) + '`';
      }
    }

    const totalCount = fs.readdirSync(targetDir).filter(f => ['.png', '.jpg', '.jpeg', '.webp'].includes(path.extname(f).toLowerCase())).length;

    await sendMessage(chatId, '📸 *截圖已成功儲存！*\n📁 截圖連結: `' + folderName + '`\n🖼️ 檔名: `' + nextFileName + '`（目前共 ' + totalCount + ' 張截圖）\n' + pushMsg + '\n\n💡 _若此 Deal 還有其他截圖，請於 30 秒內繼續傳送照片；若已完成可點擊【✅ 完成 Deal (/done)】，或直接傳送下一筆 Deal 文字。_\n🌐 網頁查看: https://saojsm.github.io/FlightDealAsia/');

  } catch (err) {
    console.error('❌ 儲存截圖失敗:', err);
    await sendMessage(chatId, '❌ 儲存截圖失敗: ' + err.message);
  }
}

async function handleSkipPhoto(chatId) {
  const session = userSessions[chatId];
  if (!session || session.state !== 'WAITING_PHOTO') {
    await sendMessage(chatId, 'ℹ️ 目前沒有等待上傳截圖的 Deal。');
    return;
  }

  if (session.timer) clearTimeout(session.timer);
  const folder = session.folder;
  const noShot = isNoScreenshot(folder);
  delete userSessions[chatId];

  let pushMsg = '';
  if (AUTO_PUSH) {
    const pushRes = runPush(noShot ? null : folder);
    if (pushRes.ok) {
      const pruneInfo = pushRes.prunedCount > 0 ? '（已清理 ' + pushRes.prunedCount + ' 筆逾期截圖與 Deal）' : '';
      pushMsg = '\n🚀 已同步推送到 GitHub！' + (pruneInfo ? '\n' + pruneInfo : '');
    } else {
      pushMsg = '\n⚠️ 推送失敗: `' + formatGitError(pushRes.error) + '`';
    }
  } else {
    runBuild({ prune: true });
  }

  await sendMessage(chatId, '⏩ 已略過截圖上傳。Deal 資訊已保留在 deals.csv！' + pushMsg);
}

// ========== 輔助指令訊息 ==========

async function sendHelpMessage(chatId) {
  const help = '✈️ *FlightDealAsia Telegram 機器人使用說明*\n\n支援以下兩種靈活的新增方式：\n\n━━━━━━━━━━━━━━━━━━━━━\n1️⃣ *【方式一：先傳文字 ➔ 再傳截圖】*\n傳送符合 8 個欄位的 CSV 文字：\n`日期,天數,出發地,到達地,價格,航空公司,購買平台,截圖連結`\n\n📌 範例：\n`2026-11-10,14,TPE 台北,MXP 米蘭,22,729,阿提哈德航空,Trip.com,2026-11-10阿提哈德航空`\n👉 機器人會寫入 CSV 並建立資料夾，接著提示您傳送截圖圖片！\n_（第 9 欄「更新日期」為選填，未填寫將自動填入今日日期）_\n\n━━━━━━━━━━━━━━━━━━━━━\n2️⃣ *【方式二：先傳截圖 ➔ 再傳文字】*\n直接在此*發送機票截圖照片*！\n👉 機器人收到照片後，會提示您提供 Deal 文字，文字送出後自動將照片存入指定截圖連結資料夾並推送到雲端！\n\n━━━━━━━━━━━━━━━━━━━━━\n📱 *快捷工具箱鍵盤：*\n點擊輸入框右側的 ⊞ 圖示即可展開快捷按鈕！\n• ➕ *新增 Deal 格式* — 獲取可直接複製修改的填寫範本\n• 🚀 *同步發布網頁 (/push)* — 拉取最新 CSV、比對更名資料夾、編譯並推送\n• 🔄 *比對修復資料夾 (/sync)* — 比對 CSV 截圖連結更名並搬移資料夾\n• ✅ *完成 Deal (/done)* — 完成當前 Deal 並立即關閉照片追加通道\n• ⚙️ *重新編譯 (/build)* — 重新編譯本地網頁\n• 📋 *最近清單 (/list)* — 查看最近的 Deals 清單\n• 📊 *系統狀態 (/status)* — 查看機器人與會話狀態\n• ⏭️ *略過截圖 (/skip)* — 略過截圖上傳直接推送\n• ❌ *取消操作 (/cancel)* — 取消操作並自 CSV 刪除未完成 Deal\n• ❓ *使用說明 (/help)* — 顯示此說明';

  await sendMessage(chatId, help);
}

async function sendStatusMessage(chatId) {
  const session = userSessions[chatId];
  let sessionDesc = '閒置中 (無進行中的對話)';
  if (session) {
    if (session.state === 'WAITING_PHOTO') {
      sessionDesc = '正在等待圖片上傳 (目標資料夾: `' + session.folder + '`)';
    } else if (session.state === 'WAITING_TEXT') {
      sessionDesc = '正在等待文字輸入 (已暫存 ' + (session.pendingPhotos || []).length + ' 張圖片)';
    }
  }

  let gitBranch = 'main';
  try {
    gitBranch = execSync('git branch --show-current', { cwd: __dirname, encoding: 'utf-8' }).trim();
  } catch (_) {}

  await sendMessage(chatId, '📊 *系統狀態：*\n• 自動推送: ' + (AUTO_PUSH ? '✅ 開啟' : '❌ 關閉') + '\n• Git 分支: `' + gitBranch + '`\n• 當前會話狀態: ' + sessionDesc + '\n• 雲端展示網址:\n  https://saojsm.github.io/FlightDealAsia/');
}

async function sendListMessage(chatId) {
  const csvPath = path.join(__dirname, 'data', 'deals.csv');
  if (!fs.existsSync(csvPath)) {
    await sendMessage(chatId, '❌ 找不到 deals.csv');
    return;
  }
  const lines = fs.readFileSync(csvPath, 'utf-8').trim().split('\n').filter(l => l.trim());
  const recent = lines.slice(Math.max(1, lines.length - 5)).join('\n');
  await sendMessage(chatId, '📋 *最近的 Deals（資料庫共 ' + Math.max(0, lines.length - 1) + ' 筆）：*\n```csv\n' + recent + '\n```');
}

// ========== Long Polling 輪詢核心 ==========

async function startPolling() {
  console.log('======================================================');
  console.log('  ✈️ FlightDealAsia Telegram Bot 已啟動！');
  console.log('  📱 支援快捷鍵盤工具箱 (ReplyKeyboardMarkup)');
  console.log('  🔄 支援純 Git Diff 截圖連結比對與資料夾自動更名（零快照）');
  console.log('  🛡️ 支援 /cancel 取消自動刪除 CSV 記錄');
  console.log('  ⚡ 遠端拉取後自動即時重編 index.html 並發布');
  console.log('======================================================');

  await registerBotCommands();

  let offset = 0;

  while (true) {
    try {
      const updates = await tgApi('getUpdates', {
        offset: offset,
        timeout: 25
      });

      for (const update of updates) {
        offset = update.update_id + 1;
        if (update.message) {
          await handleMessage(update.message);
        }
      }
    } catch (err) {
      console.error('⚠️ Polling 暫時錯誤，3 秒後重試:', err.message);
      await new Promise(r => setTimeout(r, 3000));
    }
  }
}

if (require.main === module) {
  startPolling();
}

module.exports = {
  parseCsvInput,
  parseCsvLine,
  isNoScreenshot,
  getTaipeiToday,
  getNextScreenshotName,
  runBuild,
  syncRemote,
  runPush,
  syncFoldersFromCsv,
  removeDealFromCsv,
  TOOLBOX_KEYBOARD,
  isCommand,
  userSessions
};
