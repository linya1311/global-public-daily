#!/usr/bin/env node
/**
 * RSS 來源健檢工具
 * 執行方式：npm run check-rss
 * 用途：一鍵測試 sources.json 裡所有公共媒體 RSS 是否正常回應。
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import Parser from 'rss-parser';

const ROOT = process.cwd();
const parser = new Parser({
  timeout: 12000,
  headers: {
    'User-Agent': 'GlobalPublicDailyBot/1.0 (+https://github.com/)',
    Accept: 'application/rss+xml, application/xml, text/xml, */*',
  },
});

async function main() {
  const raw = await fs.readFile(path.join(ROOT, 'sources.json'), 'utf8');
  const config = JSON.parse(raw);
  const sources = config.sources.filter((s) => s.enabled !== false);

  console.log(`\n正在檢查 ${sources.length} 個公共媒體 RSS 來源...\n`);

  const results = await Promise.allSettled(
    sources.map(async (src) => {
      const start = Date.now();
      const feed = await parser.parseURL(src.rss);
      const ms = Date.now() - start;
      const count = feed.items?.length ?? 0;
      const latest = feed.items?.[0]?.isoDate || feed.items?.[0]?.pubDate || '無日期';
      return { src, count, latest, ms };
    })
  );

  let okCount = 0;
  let failCount = 0;

  results.forEach((res, idx) => {
    const src = sources[idx];
    if (res.status === 'fulfilled') {
      okCount++;
      const { count, latest, ms } = res.value;
      console.log(`✅ [${src.code}] ${src.country.padEnd(4, '　')} | ${src.source} — ${count} 則 (${ms}ms) | 最新：${latest}`);
    } else {
      failCount++;
      console.log(`❌ [${src.code}] ${src.country.padEnd(4, '　')} | ${src.source} — 失敗：${res.reason?.message || res.reason}`);
      console.log(`   RSS: ${src.rss}`);
    }
  });

  console.log(`\n檢查完成：成功 ${okCount} / ${sources.length}，失敗 ${failCount}。`);
  if (failCount > 0) {
    console.log('提示：可在 sources.json 將暫時失效的來源設為 "enabled": false，或更換新的 RSS 網址。\n');
  }
}

main().catch((err) => {
  console.error('執行健檢失敗：', err);
  process.exit(1);
});
