import Parser from 'rss-parser';
import { log } from 'apify';
import { feedRetryDelayMs, isRateLimitError, mapPool, safeFetchText } from './utils.js';

const DEFAULT_FEED_CONCURRENCY = 4;
const TICKER_FEED_GAP_MS = 1_500;
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Browser-like UA: some publishers (e.g. Business Standard) return 403 for bot UAs.
export const USER_AGENT = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

export const FEEDS = {
    marketWatchTopStories: { name: 'MarketWatch Top Stories', url: 'https://feeds.content.dowjones.io/public/rss/mw_topstories' },
    marketWatchBulletins: { name: 'MarketWatch Breaking News', url: 'https://feeds.content.dowjones.io/public/rss/mw_bulletins' },
    bloombergMarkets: { name: 'Bloomberg Markets', url: 'https://www.bloomberg.com/feeds/markets/news.rss' },
    cnbcInvesting: { name: 'CNBC Investing', url: 'https://www.cnbc.com/id/15839069/device/rss/rss.html' },
    cnbcEarnings: { name: 'CNBC Earnings', url: 'https://www.cnbc.com/id/15839135/device/rss/rss.html' },
    cnbcInternational: { name: 'CNBC International', url: 'https://www.cnbc.com/id/100727362/device/rss/rss.html' },
    economicTimesMarkets: { name: 'Economic Times Markets', url: 'https://economictimes.indiatimes.com/markets/rssfeeds/1977021501.cms' },
    economicTimesStocks: { name: 'Economic Times Stocks', url: 'https://economictimes.indiatimes.com/markets/stocks/rssfeeds/2146842.cms' },
    economicTimesSensex: { name: 'Economic Times Sensex/Nifty', url: 'https://economictimes.indiatimes.com/markets/stocks/recos/rssfeeds/2146842.cms' },
    livemintMarkets: { name: 'Mint Markets', url: 'https://www.livemint.com/rss/markets' },
    livemintCompanies: { name: 'Mint Companies', url: 'https://www.livemint.com/rss/companies' },
    businessStandard: { name: 'Business Standard Markets', url: 'https://www.business-standard.com/rss/markets-106.rss' },
    hinduBusinessLineMarkets: { name: 'Hindu Business Line Markets', url: 'https://www.thehindubusinessline.com/markets/feeder/default.rss' },
    ndtvProfit: { name: 'NDTV Profit', url: 'https://feeds.feedburner.com/ndtvprofit-latest' },
    coinDesk: { name: 'CoinDesk', url: 'https://www.coindesk.com/arc/outboundfeeds/rss/' },
    cointelegraph: { name: 'Cointelegraph', url: 'https://cointelegraph.com/rss' },
    decrypt: { name: 'Decrypt', url: 'https://decrypt.co/feed' },
    theBlock: { name: 'The Block', url: 'https://www.theblock.co/rss.xml' },
};

export const DEFAULT_PRESET = 'us_markets';

/**
 * `useDefaultKeywords` controls whether the built-in finance keyword list is
 * applied when the user leaves includeKeywords unset. Curated presets skip it
 * because their feeds are already on-topic; only `custom` (and explicit
 * includeKeywords arrays) apply keyword filtering by default.
 */
export const FEED_PRESETS = {
    us_markets: {
        feeds: [FEEDS.marketWatchTopStories, FEEDS.marketWatchBulletins, FEEDS.cnbcInvesting, FEEDS.bloombergMarkets],
        useDefaultKeywords: false,
    },
    global_markets: {
        feeds: [FEEDS.bloombergMarkets, FEEDS.cnbcInternational, FEEDS.marketWatchTopStories],
        useDefaultKeywords: false,
    },
    earnings: {
        feeds: [FEEDS.cnbcEarnings, FEEDS.cnbcInvesting, FEEDS.bloombergMarkets],
        useDefaultKeywords: false,
    },
    india_markets: {
        feeds: [
            FEEDS.economicTimesMarkets,
            FEEDS.economicTimesStocks,
            FEEDS.economicTimesSensex,
            FEEDS.livemintMarkets,
            FEEDS.livemintCompanies,
            FEEDS.businessStandard,
            FEEDS.hinduBusinessLineMarkets,
            FEEDS.ndtvProfit,
        ],
        useDefaultKeywords: false,
    },
    crypto: {
        feeds: [FEEDS.coinDesk, FEEDS.cointelegraph, FEEDS.decrypt, FEEDS.theBlock],
        useDefaultKeywords: false,
    },
    none: {
        feeds: [],
        useDefaultKeywords: false,
    },
};

export const BUILT_IN_FEEDS = Object.values(FEEDS);

export function createParser(timeoutMs) {
    return new Parser({
        timeout: timeoutMs,
        headers: {
            'User-Agent': USER_AGENT,
            'Accept': 'application/rss+xml, application/atom+xml, application/xml, text/xml, */*',
        },
        customFields: {
            item: [
                ['content:encoded', 'contentEncoded'],
                ['dc:creator', 'dcCreator'],
                ['media:content', 'mediaContent'],
                'source',
            ],
        },
    });
}

export function createYahooRateLimitCircuit() {
    let consecutiveRateLimits = 0;
    let open = false;
    return {
        isOpen: () => open,
        recordSuccess: () => { consecutiveRateLimits = 0; },
        recordFailure(error) {
            consecutiveRateLimits = isRateLimitError(error) ? consecutiveRateLimits + 1 : 0;
            if (consecutiveRateLimits >= 2) open = true;
            return open;
        },
    };
}

export async function parseFeedWithRetries(parser, feed, retries, timeoutMs, {
    onFailure = () => false,
    onSuccess = () => {},
    fetchText = safeFetchText,
    sleep = delay,
} = {}) {
    let lastError;
    let attempt = 0;
    let maxAttempts = Math.max(0, Number(retries) || 0) + 1;
    let bonusRateLimitRetry = false;

    while (attempt < maxAttempts) {
        try {
            const fetched = await fetchText(feed.url, {
                timeoutMs,
                headers: {
                    'User-Agent': USER_AGENT,
                    'Accept': 'application/rss+xml, application/atom+xml, application/xml, text/xml, */*',
                },
            });
            const parsed = await parser.parseString(fetched.text);
            onSuccess();
            return parsed;
        } catch (error) {
            lastError = error;
            if (isRateLimitError(error) && !bonusRateLimitRetry) {
                bonusRateLimitRetry = true;
                maxAttempts += 1;
            }
            log.warning(`Feed failed: ${feed.url}. Attempt ${attempt + 1}/${maxAttempts}. ${error.message}`);
            attempt += 1;
            if (onFailure(error) || attempt >= maxAttempts) break;
            await sleep(feedRetryDelayMs(attempt - 1, error));
        }
    }

    throw lastError;
}

export async function fetchAllFeeds(feeds, fetchOne, {
    shouldSkipTickerFeed = () => false,
    sleep = delay,
} = {}) {
    const results = new Array(feeds.length);
    const otherIndexes = [];
    const tickerIndexes = [];

    for (let i = 0; i < feeds.length; i += 1) {
        if (feeds[i].ticker) tickerIndexes.push(i);
        else otherIndexes.push(i);
    }

    const otherResults = await mapPool(
        otherIndexes,
        DEFAULT_FEED_CONCURRENCY,
        async (index) => fetchOne(feeds[index]),
    );
    for (let i = 0; i < otherIndexes.length; i += 1) {
        results[otherIndexes[i]] = otherResults[i];
    }

    for (let i = 0; i < tickerIndexes.length; i += 1) {
        const index = tickerIndexes[i];
        if (shouldSkipTickerFeed(feeds[index])) {
            const reason = new Error('Skipped Yahoo ticker feed after repeated HTTP 429 responses from Yahoo');
            reason.skippedDueToRateLimit = true;
            results[index] = { status: 'rejected', reason };
            continue;
        }
        try {
            results[index] = { status: 'fulfilled', value: await fetchOne(feeds[index]) };
        } catch (reason) {
            results[index] = { status: 'rejected', reason };
        }
        if (i < tickerIndexes.length - 1 && !shouldSkipTickerFeed(feeds[tickerIndexes[i + 1]])) {
            await sleep(TICKER_FEED_GAP_MS);
        }
    }

    return results;
}
