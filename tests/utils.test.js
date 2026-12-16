import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EVENT_TYPE_IDS } from '../src/enrich.js';
import {
    FEED_PRESETS,
    createYahooRateLimitCircuit,
    fetchAllFeeds,
    parseFeedWithRetries,
} from '../src/feeds.js';
import {
    DEFAULT_INCLUDE_KEYWORDS,
    MAX_SEARCH_QUERIES,
    MAX_TICKER_FEEDS,
    applyEnrichmentFilters,
    GOOGLE_NEWS_SHOPPING_EXCLUSIONS,
    buildGoogleNewsFeeds,
    buildGoogleNewsQuery,
    buildStatusMessage,
    buildTickerFeeds,
    canonicalizeUrl,
    cleanText,
    detectTickers,
    enrichmentFiltersActive,
    feedRetryDelayMs,
    isRateLimitError,
    isValidHttpUrl,
    mapPool,
    matchesKeyword,
    matchesTickerFilter,
    normalizeFilterEventTypes,
    projectOutputFields,
    resolveIncludeKeywords,
    resolveRunStatus,
    shouldAppendShoppingExclusions,
    stripPublisherSuffix,
    validateCustomFeeds,
    assertPublicHttpUrl,
    isPrivateOrReservedIp,
    safeFetchText,
} from '../src/utils.js';

describe('cleanText', () => {
    it('strips HTML and decodes entities', () => {
        assert.equal(cleanText('<p>Apple &amp; Co</p>'), 'Apple & Co');
    });

    it('collapses whitespace', () => {
        assert.equal(cleanText('  hello   world  '), 'hello world');
    });
});

describe('canonicalizeUrl', () => {
    it('removes UTM parameters', () => {
        const url = 'https://example.com/article?utm_source=twitter&id=1';
        assert.equal(canonicalizeUrl(url), 'https://example.com/article?id=1');
    });

    it('removes the Yahoo .tsrc tracking parameter', () => {
        const url = 'https://finance.yahoo.com/news/apple-deal-195000172.html?.tsrc=rss';
        assert.equal(canonicalizeUrl(url), 'https://finance.yahoo.com/news/apple-deal-195000172.html');
    });

    it('rejects non-http schemes', () => {
        assert.equal(canonicalizeUrl('javascript:alert(1)'), null);
        assert.equal(canonicalizeUrl('ftp://example.com/rss'), null);
    });

    it('returns null for invalid URLs', () => {
        assert.equal(canonicalizeUrl('not-a-url'), null);
    });
});

describe('isValidHttpUrl', () => {
    it('accepts http and https', () => {
        assert.equal(isValidHttpUrl('https://example.com/rss'), true);
        assert.equal(isValidHttpUrl('http://example.com/rss'), true);
    });

    it('rejects other schemes', () => {
        assert.equal(isValidHttpUrl('javascript:alert(1)'), false);
        assert.equal(isValidHttpUrl('file:///etc/passwd'), false);
    });
});

describe('matchesKeyword', () => {
    it('matches whole words for short keywords', () => {
        assert.equal(matchesKeyword('Dow Jones hits record', 'dow'), true);
        assert.equal(matchesKeyword('Download report today', 'dow'), false);
    });

    it('matches multi-word phrases', () => {
        assert.equal(matchesKeyword('S&P 500 hits record', 's&p'), true);
    });
});

describe('detectTickers', () => {
    it('detects dollar-prefixed tickers', () => {
        assert.deepEqual(detectTickers('Shares of $AAPL rose today'), ['AAPL']);
    });

    it('detects exchange-prefixed tickers', () => {
        assert.deepEqual(detectTickers('NASDAQ: NVDA gains on AI news'), ['NVDA']);
    });

    it('filters false positives', () => {
        assert.deepEqual(detectTickers('THE market is UP today'), []);
    });

    it('filters Indian regulatory and macro acronyms', () => {
        assert.deepEqual(detectTickers('RBI keeps rates; NSE and BSE closed on account of SEBI directive'), []);
        assert.deepEqual(detectTickers('CPI inflation data; FII outflows; NPA concerns for PSU banks'), []);
        assert.deepEqual(detectTickers('INR strengthens against EUR and GBP after IMF forecast'), []);
    });
});

describe('matchesTickerFilter', () => {
    it('matches any ticker by default', () => {
        assert.equal(matchesTickerFilter('Apple $AAPL news', ['AAPL', 'TSLA'], 'any'), true);
        assert.equal(matchesTickerFilter('Tesla stock rises', ['AAPL'], 'any'), false);
    });

    it('requires all tickers in all mode', () => {
        const text = 'Apple and Tesla: $AAPL and $TSLA';
        assert.equal(matchesTickerFilter(text, ['AAPL', 'TSLA'], 'all'), true);
        assert.equal(matchesTickerFilter('Apple $AAPL only', ['AAPL', 'TSLA'], 'all'), false);
    });

    it('passes when no tickers configured', () => {
        assert.equal(matchesTickerFilter('any text', [], 'any'), true);
    });

    it('does not match short tickers against lowercase words', () => {
        assert.equal(matchesTickerFilter('Stocks fall on all fronts as rates rise', ['ON', 'ALL'], 'any'), false);
        assert.equal(matchesTickerFilter('Ford (F) and ON Semiconductor rally', ['F', 'ON'], 'all'), true);
    });

    it('treats known tickers from a ticker feed as matched', () => {
        assert.equal(matchesTickerFilter('Apple hires podcast startup team', ['AAPL'], 'any', ['AAPL']), true);
        assert.equal(matchesTickerFilter('Apple hires podcast startup team', ['AAPL', 'TSLA'], 'all', ['AAPL']), false);
    });

    it('normalizes lowercase and dollar-prefixed input tickers', () => {
        assert.equal(matchesTickerFilter('NVDA jumps after earnings', ['$nvda'], 'any'), true);
    });
});

describe('isRateLimitError / feedRetryDelayMs', () => {
    it('detects HTTP 429 and rate-limit wording', () => {
        assert.equal(isRateLimitError({ statusCode: 429 }), true);
        assert.equal(isRateLimitError(new Error('Status code 429')), true);
        assert.equal(isRateLimitError(new Error('Too Many Requests')), true);
        assert.equal(isRateLimitError(new Error('Status code 500')), false);
    });

    it('uses longer backoff for rate limits', () => {
        assert.equal(feedRetryDelayMs(0, new Error('ok')), 500);
        assert.equal(feedRetryDelayMs(0, { statusCode: 429 }), 2000);
        assert.equal(feedRetryDelayMs(1, { statusCode: 429 }), 4000);
        assert.equal(feedRetryDelayMs(3, { statusCode: 429 }), 15000);
    });
});

describe('Yahoo rate-limit fallback', () => {
    const parser = { parseString: async (text) => ({ text }) };

    it('stops Yahoo requests after two consecutive 429s and skips delays for remaining tickers', async () => {
        const tickers = Array.from({ length: MAX_TICKER_FEEDS }, (_, i) => `T${i}`);
        const feeds = [{ name: 'Other', url: 'https://example.com/rss' }, ...buildTickerFeeds(tickers).feeds];
        const circuit = createYahooRateLimitCircuit();
        const requests = [];
        const delays = [];
        const fetchText = async (url) => {
            requests.push(url);
            if (url.includes('yahoo.com')) throw new Error('HTTP 429');
            return { text: 'ok' };
        };
        const sleep = async (ms) => { delays.push(ms); };
        const results = await fetchAllFeeds(feeds, (feed) => parseFeedWithRetries(
            parser, feed, 3, 5_000, {
                fetchText,
                sleep,
                ...(feed.ticker ? { onFailure: circuit.recordFailure, onSuccess: circuit.recordSuccess } : {}),
            },
        ), { shouldSkipTickerFeed: () => circuit.isOpen(), sleep });

        assert.equal(results[0].status, 'fulfilled');
        assert.equal(requests.filter((url) => url.includes('yahoo.com')).length, 2);
        assert.deepEqual(delays, [2_000]);
        assert.equal(results[1].reason.message, 'HTTP 429');
        assert.equal(results.slice(2).length, 19);
        assert.ok(results.slice(2).every((result) => result.status === 'rejected' && result.reason.skippedDueToRateLimit));
        assert.ok(results.slice(2).every((result) => isRateLimitError(result.reason)));

        const fallback = buildGoogleNewsFeeds(tickers, { maxQueries: MAX_TICKER_FEEDS });
        assert.equal(fallback.feeds.length, 20);
        assert.equal(fallback.skipped.length, 0);
    });

    it('continues Yahoo feeds after intermittent 429s recover', async () => {
        const feeds = buildTickerFeeds(['AAPL', 'TSLA']).feeds;
        const circuit = createYahooRateLimitCircuit();
        const attempts = new Map();
        const delays = [];
        const sleep = async (ms) => { delays.push(ms); };
        const fetchText = async (url) => {
            const count = (attempts.get(url) || 0) + 1;
            attempts.set(url, count);
            if (count === 1) throw new Error('HTTP 429');
            return { text: 'ok' };
        };
        const results = await fetchAllFeeds(feeds, (feed) => parseFeedWithRetries(parser, feed, 0, 5_000, {
            fetchText, sleep, onFailure: circuit.recordFailure, onSuccess: circuit.recordSuccess,
        }), { shouldSkipTickerFeed: () => circuit.isOpen(), sleep });
        assert.ok(results.every((result) => result.status === 'fulfilled'));
        assert.deepEqual([...attempts.values()], [2, 2]);
        assert.equal(circuit.isOpen(), false);
        assert.deepEqual(delays, [2_000, 1_500, 2_000]);
    });

    it('retains normal retries for non-rate-limit Yahoo errors and other feeds', async () => {
        const circuit = createYahooRateLimitCircuit();
        const feed = { url: 'https://example.com/rss' };
        let attempts = 0;
        await assert.rejects(parseFeedWithRetries(parser, feed, 1, 5_000, {
            fetchText: async () => { attempts += 1; throw new Error('HTTP 500'); },
            sleep: async () => {},
            onFailure: circuit.recordFailure,
        }), /HTTP 500/);
        assert.equal(attempts, 2);
        assert.equal(circuit.isOpen(), false);

        attempts = 0;
        await assert.rejects(parseFeedWithRetries(parser, feed, 1, 5_000, {
            fetchText: async () => { attempts += 1; throw new Error('HTTP 429'); },
            sleep: async () => {},
        }), /HTTP 429/);
        assert.equal(attempts, 3);
    });
});

describe('mapPool', () => {
    it('preserves order with limited concurrency', async () => {
        const seen = [];
        const results = await mapPool([1, 2, 3, 4], 2, async (n) => {
            seen.push(n);
            await new Promise((r) => setTimeout(r, 5));
            return n * 10;
        });
        assert.deepEqual(results.map((r) => r.status), ['fulfilled', 'fulfilled', 'fulfilled', 'fulfilled']);
        assert.deepEqual(results.map((r) => r.value), [10, 20, 30, 40]);
        assert.equal(seen.length, 4);
    });

    it('captures rejections without stopping siblings', async () => {
        const results = await mapPool([1, 2, 3], 2, async (n) => {
            if (n === 2) throw new Error('boom');
            return n;
        });
        assert.equal(results[0].status, 'fulfilled');
        assert.equal(results[1].status, 'rejected');
        assert.equal(results[2].status, 'fulfilled');
        assert.equal(results[2].value, 3);
    });
});

describe('buildTickerFeeds', () => {
    it('builds one Yahoo feed per unique ticker', () => {
        const { feeds, skipped } = buildTickerFeeds(['aapl', '$AAPL', 'BRK-B']);
        assert.deepEqual(feeds.map((f) => f.ticker), ['AAPL', 'BRK-B']);
        assert.match(feeds[1].url, /headline\?s=BRK-B&region=US/);
        assert.equal(skipped.length, 0);
    });

    it('skips invalid symbols and caps the feed count', () => {
        const many = Array.from({ length: MAX_TICKER_FEEDS + 2 }, (_, i) => `T${i}`);
        const { feeds, skipped } = buildTickerFeeds(['bad ticker', ...many]);
        assert.equal(feeds.length, MAX_TICKER_FEEDS);
        assert.equal(skipped.length, 3);
    });
});

describe('FEED_PRESETS', () => {
    it('opts curated presets out of automatic finance keywords', () => {
        for (const name of ['us_markets', 'global_markets', 'earnings', 'india_markets', 'crypto', 'none']) {
            assert.equal(FEED_PRESETS[name].useDefaultKeywords, false, name);
        }
    });
});

describe('resolveIncludeKeywords', () => {
    it('uses default keywords when nothing is set', () => {
        assert.deepEqual(resolveIncludeKeywords({}).keywords, DEFAULT_INCLUDE_KEYWORDS);
    });

    it('drops default keywords when tickers, companies, or search queries are set', () => {
        assert.deepEqual(resolveIncludeKeywords({ tickers: ['AAPL'] }).keywords, []);
        assert.deepEqual(resolveIncludeKeywords({ companies: ['Apple'] }).keywords, []);
        assert.deepEqual(resolveIncludeKeywords({ searchQueries: ['Infosys'] }).keywords, []);
    });

    it('drops default keywords for presets that opt out', () => {
        assert.deepEqual(resolveIncludeKeywords({ useDefaultKeywords: false }).keywords, []);
    });

    it('respects an explicit list, including an empty one', () => {
        assert.deepEqual(resolveIncludeKeywords({ includeKeywords: ['ipo'], tickers: ['AAPL'] }).keywords, ['ipo']);
        assert.deepEqual(resolveIncludeKeywords({ includeKeywords: [] }).keywords, []);
    });

    it('warns on non-array input', () => {
        const { keywords, warning } = resolveIncludeKeywords({ includeKeywords: 'stock' });
        assert.deepEqual(keywords, DEFAULT_INCLUDE_KEYWORDS);
        assert.ok(warning);
    });
});

describe('buildGoogleNewsQuery / shopping exclusions', () => {
    it('appends shopping exclusions and a time window by default', () => {
        assert.equal(shouldAppendShoppingExclusions('Tesla OR TSLA'), true);
        const q = buildGoogleNewsQuery('Tesla OR TSLA', { hoursBack: 24 });
        assert.match(q, /^Tesla OR TSLA /);
        assert.match(q, /when:24h$/);
        assert.ok(q.includes(GOOGLE_NEWS_SHOPPING_EXCLUSIONS));
    });

    it('does not rewrite intentional shopping queries or existing -shopping', () => {
        assert.equal(shouldAppendShoppingExclusions('iPhone shopping deals'), false);
        assert.equal(shouldAppendShoppingExclusions('Tesla -shopping'), false);
        assert.equal(
            buildGoogleNewsQuery('iPhone shopping deals', { hoursBack: 24 }),
            'iPhone shopping deals when:24h',
        );
    });
});

describe('buildGoogleNewsFeeds', () => {
    it('builds a localized search URL with a time window', () => {
        const { feeds } = buildGoogleNewsFeeds(['Reliance Industries'], { language: 'en', country: 'in', hoursBack: 24 });
        const url = new URL(feeds[0].url);
        assert.equal(
            url.searchParams.get('q'),
            `Reliance Industries ${GOOGLE_NEWS_SHOPPING_EXCLUSIONS} when:24h`,
        );
        assert.equal(url.searchParams.get('hl'), 'en-IN');
        assert.equal(url.searchParams.get('gl'), 'IN');
        assert.equal(url.searchParams.get('ceid'), 'IN:en');
        assert.equal(feeds[0].query, 'Reliance Industries');
    });

    it('keeps a user-supplied when: operator and falls back on invalid locale', () => {
        const { feeds } = buildGoogleNewsFeeds(['nvidia when:7d'], { language: 'english', country: 'USA', hoursBack: 24 });
        const url = new URL(feeds[0].url);
        assert.equal(url.searchParams.get('q'), `nvidia when:7d ${GOOGLE_NEWS_SHOPPING_EXCLUSIONS}`);
        assert.equal(url.searchParams.get('hl'), 'en-US');
    });

    it('dedupes queries and caps the count', () => {
        const queries = ['a', 'A', ...Array.from({ length: MAX_SEARCH_QUERIES + 1 }, (_, i) => `q${i}`)];
        const { feeds, skipped } = buildGoogleNewsFeeds(queries);
        assert.equal(feeds.length, MAX_SEARCH_QUERIES);
        assert.equal(skipped.length, 2);
    });
});

describe('stripPublisherSuffix', () => {
    it('removes the trailing publisher name Google News appends', () => {
        assert.equal(stripPublisherSuffix('Infosys rallies 3% - NDTV', 'NDTV'), 'Infosys rallies 3%');
        assert.equal(stripPublisherSuffix('Infosys rallies 3%', 'NDTV'), 'Infosys rallies 3%');
    });
});

describe('resolveRunStatus', () => {
    it('returns all_feeds_failed when nothing succeeded', () => {
        assert.equal(resolveRunStatus({
            feedsSucceeded: 0,
            itemCount: 0,
            failures: [{ error: 'timeout' }],
        }), 'all_feeds_failed');
    });

    it('returns no_items when feeds ok but empty output', () => {
        assert.equal(resolveRunStatus({
            feedsSucceeded: 2,
            itemCount: 0,
            failures: [],
        }), 'no_items');
    });

    it('returns partial when some feeds failed', () => {
        assert.equal(resolveRunStatus({
            feedsSucceeded: 2,
            itemCount: 5,
            failures: [{ error: 'timeout' }],
        }), 'partial');
    });

    it('returns ok when all feeds succeed with items', () => {
        assert.equal(resolveRunStatus({
            feedsSucceeded: 3,
            itemCount: 10,
            failures: [],
        }), 'ok');
    });

    it('returns no_new_items when everything was already seen', () => {
        assert.equal(resolveRunStatus({
            feedsSucceeded: 3,
            itemCount: 0,
            failures: [],
            skippedAlreadySeen: 12,
        }), 'no_new_items');
    });
});

describe('buildStatusMessage', () => {
    it('mentions the spending limit when output was cut', () => {
        const msg = buildStatusMessage({
            itemCount: 10,
            feedsRequested: 4,
            failures: [],
            runStatus: 'ok',
            warnings: [],
            spendingLimitReached: true,
        });
        assert.match(msg, /Saved 10 news item\(s\)\. Stopped at your maximum cost per run\./);
        assert.match(msg, /If this saved you time, a review helps other builders find it\./);
    });

    it('asks for a review when articles were saved', () => {
        const msg = buildStatusMessage({
            itemCount: 5,
            feedsRequested: 4,
            failures: [],
            runStatus: 'ok',
            warnings: [],
        });
        assert.match(msg, /Saved 5 news item\(s\)\./);
        assert.match(msg, /If this saved you time, a review helps other builders find it\./);
    });

    it('explains a run with no new articles', () => {
        const msg = buildStatusMessage({ itemCount: 0, feedsRequested: 4, failures: [], runStatus: 'no_new_items', warnings: [] });
        assert.match(msg, /No new articles since the last run/);
        assert.doesNotMatch(msg, /review helps other builders/);
    });
});

describe('validateCustomFeeds', () => {
    it('accepts valid http feeds', () => {
        const { valid, skipped } = validateCustomFeeds([
            { name: 'Test', url: 'https://example.com/rss.xml' },
        ]);
        assert.equal(valid.length, 1);
        assert.equal(skipped.length, 0);
    });

    it('skips invalid URLs', () => {
        const { valid, skipped } = validateCustomFeeds([
            'javascript:alert(1)',
            { url: 'not-a-url' },
        ]);
        assert.equal(valid.length, 0);
        assert.equal(skipped.length, 2);
    });

    it('caps feed count at MAX_CUSTOM_FEEDS', () => {
        const feeds = Array.from({ length: 25 }, (_, i) => `https://example.com/feed-${i}.xml`);
        const { valid, skipped } = validateCustomFeeds(feeds);
        assert.equal(valid.length, 20);
        assert.ok(skipped.some((s) => s.reason.includes('20')));
    });

    it('skips localhost and private literal hosts', () => {
        const { valid, skipped } = validateCustomFeeds([
            'http://localhost/feed.xml',
            'http://127.0.0.1/feed.xml',
            'http://10.0.0.20/feed.xml',
            'http://[::1]/feed.xml',
            'https://example.com/feed.xml',
        ]);
        assert.equal(valid.length, 1);
        assert.equal(skipped.length, 4);
        assert.ok(skipped.every((entry) => /private|local|reserved/i.test(entry.reason)));
    });
});

describe('applyEnrichmentFilters', () => {
    const articles = [
        { dedupeKey: 'a', eventTypes: ['earnings'], sentimentScore: 0.5 },
        { dedupeKey: 'b', eventTypes: ['macro'], sentimentScore: -0.4 },
        { dedupeKey: 'c', eventTypes: ['earnings', 'guidance'], sentimentScore: -0.2 },
        { dedupeKey: 'd', eventTypes: [], sentimentScore: undefined },
    ];

    it('is a no-op when filters are empty', () => {
        assert.equal(applyEnrichmentFilters(articles, {}).length, 4);
        assert.equal(applyEnrichmentFilters(articles, { filterEventTypes: [] }).length, 4);
    });

    it('keeps articles matching any selected event type', () => {
        const kept = applyEnrichmentFilters(articles, { filterEventTypes: ['earnings'] });
        assert.deepEqual(kept.map((a) => a.dedupeKey), ['a', 'c']);
    });

    it('applies inclusive sentiment bounds and treats missing score as 0', () => {
        const kept = applyEnrichmentFilters(articles, { maxSentimentScore: 0 });
        assert.deepEqual(kept.map((a) => a.dedupeKey), ['b', 'c', 'd']);
        const positive = applyEnrichmentFilters(articles, { minSentimentScore: 0 });
        assert.deepEqual(positive.map((a) => a.dedupeKey), ['a', 'd']);
    });

    it('combines event and sentiment filters', () => {
        const kept = applyEnrichmentFilters(articles, {
            filterEventTypes: ['earnings'],
            maxSentimentScore: -0.1,
        });
        assert.deepEqual(kept.map((a) => a.dedupeKey), ['c']);
    });
});

describe('normalizeFilterEventTypes', () => {
    it('keeps known ids and reports unknown ones', () => {
        const { types, unknown } = normalizeFilterEventTypes(
            ['earnings', 'not_a_type', 'earnings', 'macro'],
            EVENT_TYPE_IDS,
        );
        assert.deepEqual(types, ['earnings', 'macro']);
        assert.deepEqual(unknown, ['not_a_type']);
        assert.equal(enrichmentFiltersActive({ filterEventTypes: types }), true);
        assert.equal(enrichmentFiltersActive({}), false);
    });
});

describe('projectOutputFields', () => {
    const articles = [
        {
            headline: 'AAPL earnings beat',
            articleLink: 'https://example.com/a',
            tickers: ['AAPL'],
            sentimentLabel: 'positive',
            publishedDate: '2026-11-09T00:00:00.000Z',
            source: 'CNBC',
            fetchedAt: '2026-11-09T01:00:00.000Z',
            dedupeKey: 'https://example.com/a',
        },
    ];

    it('returns the same articles when fields are empty', () => {
        assert.equal(projectOutputFields(articles, []), articles);
        assert.equal(projectOutputFields(articles, null), articles);
    });

    it('keeps requested fields plus dataset-required fields', () => {
        const projected = projectOutputFields(articles, [
            'tickers',
            'sentimentLabel',
            'notAField',
        ]);
        assert.deepEqual(projected, [{
            headline: 'AAPL earnings beat',
            articleLink: 'https://example.com/a',
            source: 'CNBC',
            fetchedAt: '2026-11-09T01:00:00.000Z',
            tickers: ['AAPL'],
            sentimentLabel: 'positive',
        }]);
    });
});

describe('SSRF protection', () => {
    it('blocks loopback, private, link-local, and reserved IPv4 addresses', () => {
        for (const address of ['127.0.0.1', '10.0.0.1', '172.16.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '224.0.0.1']) {
            assert.equal(isPrivateOrReservedIp(address), true, address);
        }
        assert.equal(isPrivateOrReservedIp('8.8.8.8'), false);
    });

    it('blocks localhost literals and IPv6 private addresses', () => {
        assert.equal(isPrivateOrReservedIp('::1'), true);
        assert.equal(isPrivateOrReservedIp('fc00::1'), true);
        assert.equal(isPrivateOrReservedIp('fe80::1'), true);
        assert.equal(isPrivateOrReservedIp('2001:4860:4860::8888'), false);
    });

    it('rejects hostnames that resolve to a private address', async () => {
        await assert.rejects(
            assertPublicHttpUrl('https://internal.example/rss', {
                lookupImpl: async () => [{ address: '10.0.0.20', family: 4 }],
            }),
            /private or reserved/i,
        );
    });

    it('allows public DNS results', async () => {
        await assert.doesNotReject(assertPublicHttpUrl('https://example.com/rss', {
            lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }],
        }));
    });

    it('rejects redirects to private addresses', async () => {
        await assert.rejects(safeFetchText('https://public.example/rss', {
            lookupImpl: async (hostname) => [{ address: hostname === 'public.example' ? '93.184.216.34' : '127.0.0.1', family: 4 }],
            fetchImpl: async () => new Response(null, {
                status: 302,
                headers: { location: 'http://127.0.0.1/admin' },
            }),
        }), /private or reserved/i);
    });

    it('returns text for public URLs', async () => {
        const result = await safeFetchText('https://example.com/rss', {
            lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }],
            fetchImpl: async () => new Response('<rss />', {
                status: 200,
                headers: { 'content-type': 'application/rss+xml' },
            }),
        });
        assert.equal(result.text, '<rss />');
    });
});
