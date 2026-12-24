#!/usr/bin/env node
/**
 * 公共媒體世界報｜每日自動更新腳本
 * 流程：
 *   1. 並發抓取 sources.json 所有啟用中的公共媒體 RSS（含逾時重試與單站獨立憑證設定）
 *   2. 階段一（全球總編輯）：一次審閱各國最新標題，挑出每國 1 則最重要且不重複的國內新聞
 *   3. 階段二（分批撰寫導讀）：每批 5 國，依版權安全「事實提煉＋背景脈絡重述」格式輸出 JSON
 *   4. 驗證結構完整後，原子性覆寫 today.json（若失敗則保留舊檔，確保網站不白屏）
 */
import fs from "node:fs/promises";
import path from "node:path";
import Parser from "rss-parser";
import { GoogleGenAI } from "@google/genai";

const ROOT = process.cwd();
const API_KEY = process.env.GEMINI_API_KEY;

if (!API_KEY) {
  console.error(
    "❌ 找不到環境變數 GEMINI_API_KEY。請在 GitHub Repository Secrets 或本機環境設定。",
  );
  process.exit(1);
}

// 預設優先順序：環境變數 GEMINI_MODEL > 3.8-flash > 3.5-flash-lite > 2.5-flash
const MODEL_CANDIDATES = [
  process.env.GEMINI_MODEL?.trim(),
  "gemini-3.8-flash",
  "gemini-3.5-flash-lite",
  "gemini-2.5-flash",
].filter((v, i, arr) => Boolean(v) && arr.indexOf(v) === i);

const MAX_CANDIDATES_PER_SOURCE = 12;
const RSS_TIMEOUT_MS = 25000;
const RSS_MAX_ATTEMPTS = 2;
const BATCH_SIZE = 5;
const BATCH_DELAY_MS = 12000;
const MIN_VALID_COUNTRIES = 3;

const RSS_HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  Accept: "application/rss+xml, application/xml, text/xml;q=0.9, */*;q=0.8",
  "Accept-Language": "en-US,en;q=0.9",
};

const ai = new GoogleGenAI({ apiKey: API_KEY });
const rssParser = new Parser({ timeout: RSS_TIMEOUT_MS, headers: RSS_HEADERS });
// 僅給 sources.json 中明確標記 "allowIncompleteCert": true 的單一公開來源使用
const insecureRssParser = new Parser({
  timeout: RSS_TIMEOUT_MS,
  headers: RSS_HEADERS,
  requestOptions: { rejectUnauthorized: false },
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function cleanText(str = "", maxLen = 280) {
  return String(str)
    .replace(/<[^>]*>/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}

function toIsoDate(rawDate) {
  if (!rawDate) return new Date().toISOString();
  const d = new Date(rawDate);
  if (Number.isNaN(d.getTime())) return new Date().toISOString();
  const now = Date.now();
  if (d.getTime() > now + 3600_000) return new Date(now).toISOString();
  return d.toISOString();
}

function getDateLabelJST(date = new Date()) {
  const fmt = new Intl.DateTimeFormat("zh-TW", {
    timeZone: "Asia/Tokyo",
    year: "numeric",
    month: "long",
    day: "numeric",
    weekday: "short",
  });
  return fmt.format(date);
}

function getNextUpdateIsoJST(updateHour = 6) {
  const now = new Date();
  const jstOffsetMs = 9 * 60 * 60 * 1000;
  const jstNow = new Date(now.getTime() + jstOffsetMs);
  const nextJst = new Date(
    Date.UTC(
      jstNow.getUTCFullYear(),
      jstNow.getUTCMonth(),
      jstNow.getUTCDate(),
      updateHour,
      0,
      0,
    ),
  );
  if (nextJst.getTime() <= jstNow.getTime() + 60_000) {
    nextJst.setUTCDate(nextJst.getUTCDate() + 1);
  }
  return new Date(nextJst.getTime() - jstOffsetMs).toISOString();
}

function parseJsonSafely(text) {
  if (!text) throw new Error("模型回傳空白內容");
  const cleaned = text
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
  return JSON.parse(cleaned);
}

function isTransientRssError(err) {
  const msg = String(err?.message || err);
  return /timed out|timeout|ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket hang up|Status code (?:429|5\d\d)/i.test(
    msg,
  );
}

let activeModel = null;
const deadModels = new Set();
const usedModels = new Set();

async function callGeminiJSON(prompt, jsonSchema, label = "API") {
  // activeModel 只決定優先順序；若遇暫時塞車 (503/429) 仍會往下輪試其他候選模型
  const ordered = activeModel
    ? [activeModel, ...MODEL_CANDIDATES.filter((m) => m !== activeModel)]
    : MODEL_CANDIDATES;
  const candidates = ordered.filter((m) => !deadModels.has(m));
  const maxAttempts = candidates.length === 1 ? 3 : 2;
  let lastError = null;

  for (const model of candidates) {
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        console.log(`🤖 [${label}] 呼叫模型：${model} (第 ${attempt} 次)`);
        const res = await ai.models.generateContent({
          model,
          contents: prompt,
          config: {
            temperature: 0.3,
            responseMimeType: "application/json",
            responseJsonSchema: jsonSchema,
          },
        });
        const parsed = parseJsonSafely(res.text);
        if (activeModel !== model) {
          activeModel = model;
          console.log(`✅ 目前優先使用模型：${activeModel}`);
        }
        usedModels.add(model);
        return parsed;
      } catch (err) {
        lastError = err;
        const msg = String(err?.message || err);
        const isNotFound =
          /404|not found|unsupported|deprecated|invalid model/i.test(msg);
        const isRateLimit = /429|quota|rate|resource_exhausted/i.test(msg);
        const isOverloaded = /503|unavailable|high demand|overloaded/i.test(
          msg,
        );

        console.warn(`⚠️ [${label}] 模型 ${model} 失敗：${msg.slice(0, 200)}`);

        if (isNotFound) {
          deadModels.add(model);
          break;
        }
        if (attempt < maxAttempts) {
          const waitMs = isRateLimit
            ? 20000 * attempt
            : isOverloaded
              ? 15000 * attempt
              : 5000;
          console.log(`⏳ 等待 ${waitMs / 1000} 秒後重試...`);
          await sleep(waitMs);
        }
      }
    }
  }

  throw new Error(
    `[${label}] 所有候選模型皆呼叫失敗：${lastError?.message || lastError}`,
  );
}

// 階段一：抓取單一與全部 RSS
async function fetchOneFeed(src) {
  const parser = src.allowIncompleteCert ? insecureRssParser : rssParser;
  let lastErr;
  for (let attempt = 1; attempt <= RSS_MAX_ATTEMPTS; attempt++) {
    try {
      const feed = await parser.parseURL(src.rss);
      const items = (feed.items || [])
        .filter((it) => it.title && (it.link || it.guid))
        .slice(0, MAX_CANDIDATES_PER_SOURCE)
        .map((it, idx) => ({
          idx,
          title: cleanText(it.title, 180),
          snippet: cleanText(
            it.contentSnippet || it.summary || it.content || "",
            260,
          ),
          link: (it.link || it.guid || src.siteUrl).trim(),
          publishedAt: toIsoDate(it.isoDate || it.pubDate),
        }));

      if (items.length === 0) throw new Error("RSS 內容為空");
      return { source: src, items };
    } catch (err) {
      lastErr = err;
      if (attempt < RSS_MAX_ATTEMPTS && isTransientRssError(err)) {
        console.log(
          `  ⏳ [${src.code}] ${src.country} 連線暫時異常，3 秒後重試...`,
        );
        await sleep(3000);
        continue;
      }
      break;
    }
  }
  throw lastErr;
}

async function fetchAllFeeds(sources) {
  console.log(`📡 開始抓取 ${sources.length} 個公共媒體 RSS...`);
  const settled = await Promise.allSettled(
    sources.map((src) => fetchOneFeed(src)),
  );

  const succeeded = [];
  const failed = [];

  settled.forEach((res, i) => {
    const src = sources[i];
    if (res.status === "fulfilled") {
      succeeded.push(res.value);
      console.log(
        `  ✅ [${src.code}] ${src.country}（${src.source}）：取得 ${res.value.items.length} 則`,
      );
    } else {
      failed.push({
        id: src.id,
        country: src.country,
        source: src.source,
        error: String(res.reason?.message || res.reason),
      });
      console.warn(
        `  ⚠️ [${src.code}] ${src.country}（${src.source}）抓取失敗，將跳過：${res.reason?.message || res.reason}`,
      );
    }
  });

  return { succeeded, failed };
}

// 階段二：全球總編輯選題（每國挑 1 則最重要且跨國不重複）
async function selectTopStories(fetchedFeeds) {
  const digestText = fetchedFeeds
    .map(({ source, items }) => {
      const lines = items.map(
        (it) =>
          `  [${it.idx}] ${it.title}${it.snippet ? ` — ${it.snippet.slice(0, 120)}` : ""}`,
      );
      return `### countryId: ${source.id} (${source.country} / ${source.source} / ${source.lang})\n${lines.join("\n")}`;
    })
    .join("\n\n");

  const schema = {
    type: "object",
    properties: {
      selections: {
        type: "array",
        items: {
          type: "object",
          properties: {
            countryId: { type: "string" },
            itemIndex: { type: "integer" },
          },
          required: ["countryId", "itemIndex"],
        },
      },
    },
    required: ["selections"],
  };

  const prompt = `你是「公共媒體世界報」的全球總編輯。請從以下各國公共媒體最新 RSS 清單中，為每一個國家精選「最值得今日關注的 1 則重要新聞」。

【選題鐵則】
1. 優先選擇該國獨有的重要國內大事：重大政策或法案變動、憲政司法爭議、總體經濟與物價民生、重大能源/科技/醫療進展、具代表性的社會或環境議題。
2. 跨國去重複：若多個國家同時報導同一件國際事件，最多只讓最核心的 1 個國家報導，其他國家請改選該國自己的國內重要新聞。
3. 排除雜訊：盡量避開單一地方治安案件、一般車禍火災、娛樂八卦、例行體育賽事比數、純天氣提醒、以及資訊不足的兩行速報。
4. 每個列出的 countryId 都必須回傳恰好 1 筆，且 itemIndex 必須是該國清單中真實存在的整數編號。

以下是今日各國候選清單：

${digestText}`;

  const result = await callGeminiJSON(prompt, schema, "階段一：全球選題");
  const map = new Map();
  for (const sel of result.selections || []) {
    map.set(sel.countryId, sel.itemIndex);
  }

  return fetchedFeeds.map(({ source, items }) => {
    const pickedIdx = map.get(source.id);
    const picked =
      typeof pickedIdx === "number" &&
      pickedIdx >= 0 &&
      pickedIdx < items.length
        ? items[pickedIdx]
        : items[0];
    return { source, picked };
  });
}

// 階段三：分批生成版權安全的繁體中文四模組深度導讀
async function writeBriefingsInBatches(selectedList) {
  const itemSchema = {
    type: "object",
    properties: {
      id: { type: "string" },
      category: {
        type: "string",
        enum: ["政治", "經濟", "社會", "科技", "環境", "國際"],
      },
      readMinutes: { type: "integer" },
      title: { type: "string" },
      hook: { type: "string" },
      oneLiner: { type: "string" },
      context: { type: "array", items: { type: "string" } },
      glossary: {
        type: "array",
        items: {
          type: "object",
          properties: {
            term: { type: "string" },
            desc: { type: "string" },
          },
          required: ["term", "desc"],
        },
      },
      perspectives: {
        type: "object",
        properties: {
          impact: { type: "string" },
          pro: { type: "string" },
          con: { type: "string" },
          watchNext: { type: "string" },
        },
        required: ["impact", "pro", "con", "watchNext"],
      },
      qa: {
        type: "array",
        items: {
          type: "object",
          properties: {
            q: { type: "string" },
            a: { type: "string" },
          },
          required: ["q", "a"],
        },
      },
    },
    required: [
      "id",
      "category",
      "readMinutes",
      "title",
      "hook",
      "oneLiner",
      "context",
      "glossary",
      "perspectives",
      "qa",
    ],
  };

  const batchSchema = {
    type: "object",
    properties: {
      briefings: { type: "array", items: itemSchema },
    },
    required: ["briefings"],
  };

  const allItems = [];
  const failedBriefings = [];
  const totalBatches = Math.ceil(selectedList.length / BATCH_SIZE);

  for (let b = 0; b < totalBatches; b++) {
    const chunk = selectedList.slice(b * BATCH_SIZE, (b + 1) * BATCH_SIZE);
    const inputText = chunk
      .map(
        ({ source, picked }) =>
          `- id: ${source.id}
  國家: ${source.country} | 媒體: ${source.source} | 原語種: ${source.lang}
  發布時間: ${picked.publishedAt}
  原標題: ${picked.title}
  RSS 摘要: ${picked.snippet || "(無摘要)"}`,
      )
      .join("\n\n");

    const prompt = `你是「公共媒體世界報」資深繁體中文編輯，專門替台灣與華語讀者撰寫「好讀、客觀、具備背景脈絡」的國際公共新聞導讀。

【版權安全與寫作規範（務必嚴守）】
1. 嚴禁逐句直譯原文：請只提煉客觀新聞事實，用你自己的流暢「台灣繁體中文」重新敘述，並在內文自然標註該筆資料的媒體名稱（例如「據該媒體報導…」）。
2. 用字自然易讀：使用台灣慣用詞彙（例如「軟體」「網路」「晶片」「總理」），避免生硬翻譯腔；重要專有名詞可在首次出現時附註原文。
3. 絕不捏造未在事實中出現的具體數字或引言；背景脈絡與名詞解釋請基於可靠公開常識補充，讓沒追該國時事的讀者 2 分鐘就能完全看懂。
4. 欄位規格：
   - id：必須原封不動回傳輸入的 id。
   - category：從「政治」「經濟」「社會」「科技」「環境」「國際」選最適合的一項。
   - readMinutes：預估閱讀分鐘數（通常為 2 或 3）。
   - title：簡潔有力的繁中標題（20～32 字）。
   - hook：首頁卡片用的 2 句話導言（55～85 字），清楚點出發生了什麼事。
   - oneLiner：一句話先抓重點（35～60 字），讓讀者進內頁 3 秒抓到核心意義。
   - context：陣列，包含 3 段簡短流暢的脈絡說明（每段 2～3 句，約 80～120 字），每段請用 **雙星號** 標出 1～2 個最關鍵詞句作為視線抓手。
   - glossary：2～3 個外國讀者容易卡住的專有名詞白話辭典（term 與 desc）。
   - perspectives：包含 impact（核心影響）、pro（支持或正面觀點）、con（反對或擔憂觀點）、watchNext（後續觀察重點），各 1～2 句。
   - qa：2～3 題讀者看完最可能追問的延伸快問快答（q 與 a）。

請為以下 ${chunk.length} 個國家撰寫導讀：

${inputText}`;

    try {
      const batchRes = await callGeminiJSON(
        prompt,
        batchSchema,
        `階段二：撰寫導讀 (${b + 1}/${totalBatches})`,
      );
      const lookup = new Map(chunk.map((c) => [c.source.id, c]));

      for (const item of batchRes.briefings || []) {
        const meta = lookup.get(item.id);
        if (!meta) continue;
        allItems.push({
          id: meta.source.id,
          country: meta.source.country,
          code: meta.source.code,
          region: meta.source.region,
          source: meta.source.source,
          lang: meta.source.lang,
          category: item.category,
          publishedAt: meta.picked.publishedAt,
          readMinutes: Math.max(1, Math.min(5, Number(item.readMinutes) || 2)),
          title: item.title,
          hook: item.hook,
          oneLiner: item.oneLiner,
          context: Array.isArray(item.context) ? item.context.slice(0, 5) : [],
          glossary: Array.isArray(item.glossary)
            ? item.glossary.slice(0, 4)
            : [],
          perspectives: item.perspectives,
          qa: Array.isArray(item.qa) ? item.qa.slice(0, 4) : [],
          originalUrl: meta.picked.link,
          originalTitle: meta.picked.title,
        });
      }
    } catch (err) {
      console.error(
        `⚠️ 第 ${b + 1} 批導讀生成失敗，略過本批以保護其餘國家：`,
        err.message,
      );
      for (const c of chunk) {
        failedBriefings.push(
          `${c.source.country} (${c.source.source} - 導讀生成失敗)`,
        );
      }
    }

    if (b < totalBatches - 1) {
      console.log(`⏳ 等待 ${BATCH_DELAY_MS / 1000} 秒後處理下一批...`);
      await sleep(BATCH_DELAY_MS);
    }
  }

  return { allItems, failedBriefings };
}

async function main() {
  const sourcesRaw = await fs.readFile(path.join(ROOT, "sources.json"), "utf8");
  const config = JSON.parse(sourcesRaw);
  const enabledSources = (config.sources || []).filter(
    (s) => s.enabled !== false,
  );

  if (enabledSources.length === 0) {
    throw new Error("sources.json 中沒有任何啟用的新聞來源");
  }

  const { succeeded, failed } = await fetchAllFeeds(enabledSources);
  if (succeeded.length < MIN_VALID_COUNTRIES) {
    throw new Error(
      `可用 RSS 來源僅 ${succeeded.length} 個（低於最低門檻 ${MIN_VALID_COUNTRIES}），為避免覆蓋正常頁面已中止更新。`,
    );
  }

  const selected = await selectTopStories(succeeded);
  const { allItems: generatedItems, failedBriefings } =
    await writeBriefingsInBatches(selected);

  if (generatedItems.length < MIN_VALID_COUNTRIES) {
    throw new Error(
      `成功生成的導讀僅 ${generatedItems.length} 則，低於最低安全門檻，保留原本的 today.json。`,
    );
  }

  generatedItems.sort(
    (a, b) =>
      new Date(b.publishedAt).getTime() - new Date(a.publishedAt).getTime(),
  );

  const now = new Date();
  const modelLabel =
    usedModels.size > 0 ? [...usedModels].join(", ") : activeModel || "unknown";
  const allSkipped = [
    ...failed.map((f) => `${f.country} (${f.source})`),
    ...failedBriefings,
  ];

  const payload = {
    updatedAt: now.toISOString(),
    dateLabel: getDateLabelJST(now),
    nextUpdateAt: getNextUpdateIsoJST(config.updateHourJST ?? 6),
    modelUsed: modelLabel,
    totalCount: generatedItems.length,
    failedSources: allSkipped,
    items: generatedItems,
  };

  const tmpPath = path.join(ROOT, "today.json.tmp");
  const finalPath = path.join(ROOT, "today.json");
  await fs.writeFile(tmpPath, JSON.stringify(payload, null, 2) + "\n", "utf8");
  await fs.rename(tmpPath, finalPath);

  console.log(
    `\n🎉 更新成功！共產出 ${generatedItems.length} 國深度導讀並寫入 today.json（使用模型：${modelLabel}）。`,
  );
  if (allSkipped.length > 0) {
    console.log(
      `ℹ️ 本次略過 ${allSkipped.length} 個來源：${allSkipped.join("、")}`,
    );
  }
}

main()
  .then(async () => {
    // 稍等 200ms 確保日誌完整輸出後強制結束，避免殘留連線卡住 Actions
    await sleep(200);
    process.exit(0);
  })
  .catch(async (err) => {
    console.error(
      "\n❌ 今日更新中止（已保留既有 today.json）：",
      err.message || err,
    );
    await sleep(200);
    process.exit(1);
  });
