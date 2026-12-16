import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
    articleDedupeKeys,
    deduplicateArticles,
    googleNewsArticleId,
    isGoogleNewsArticleUrl,
    mergeArticleDedupeKeys,
    resolveGoogleNewsPublisherUrl,
    resolvePublisherUrls,
} from '../src/utils.js';
import { filterSeenArticles, mergeSeenArticles } from '../src/state.js';

const GNEWS_ID = 'CBMic0FVX3lxTE9NTEZ0VXRCRUloZzVGUzFFb1RhMXNOclJ4TmtQS09uSTYwX1NYc18yT3Z2TW5Pb0ItV0VlVVk3RUxIdklRdGIzUGFjNzlDVXF3c3FWS0locC1VU0dUTjdMU2QxQTRiOGpLSFk4RmxBUWxfZ2M';
const GNEWS_URL = `https://news.google.com/rss/articles/${GNEWS_ID}?oc=5`;
const PUBLISHER_URL = 'https://mashable.com/tech/best-black-friday-apple-live-deals-2026';

describe('isGoogleNewsArticleUrl / googleNewsArticleId', () => {
    it('detects RSS and articles wrapper URLs', () => {
        assert.equal(isGoogleNewsArticleUrl(GNEWS_URL), true);
        assert.equal(isGoogleNewsArticleUrl(`https://news.google.com/articles/${GNEWS_ID}`), true);
        assert.equal(isGoogleNewsArticleUrl(`https://news.google.com/read/${GNEWS_ID}`), true);
        assert.equal(googleNewsArticleId(GNEWS_URL), GNEWS_ID);
    });

    it('rejects publisher and search URLs', () => {
        assert.equal(isGoogleNewsArticleUrl(PUBLISHER_URL), false);
        assert.equal(isGoogleNewsArticleUrl('https://news.google.com/rss/search?q=Apple'), false);
        assert.equal(googleNewsArticleId(PUBLISHER_URL), null);
    });
});

describe('resolveGoogleNewsPublisherUrl', () => {
    it('returns non-Google URLs unchanged without fetching', async () => {
        let calls = 0;
        const fetchImpl = async () => {
            calls += 1;
            throw new Error('should not fetch');
        };
        assert.equal(
            await resolveGoogleNewsPublisherUrl(PUBLISHER_URL, { fetchImpl }),
            PUBLISHER_URL,
        );
        assert.equal(calls, 0);
    });

    it('resolves via signature page + batchexecute', async () => {
        const fetchImpl = async (url, init = {}) => {
            if (String(url).includes('/_/DotsSplashUi/data/batchexecute')) {
                assert.equal(init.method, 'POST');
                return {
                    ok: true,
                    text: async () => `)]}'\n\n${JSON.stringify([['wrb.fr', 'Fbv4je', JSON.stringify(['garturlres', PUBLISHER_URL, 1]), null, null, null, 'generic']])}`,
                };
            }
            return {
                ok: true,
                text: async () => '<html><body data-n-a-sg="sig123" data-n-a-ts="1795544266"></body></html>',
            };
        };

        assert.equal(
            await resolveGoogleNewsPublisherUrl(GNEWS_URL, { fetchImpl, timeoutMs: 5_000 }),
            PUBLISHER_URL,
        );
    });

    it('keeps the redirect when signature params are missing', async () => {
        const fetchImpl = async () => ({
            ok: true,
            text: async () => '<html><body>no params</body></html>',
        });
        assert.equal(
            await resolveGoogleNewsPublisherUrl(GNEWS_URL, { fetchImpl }),
            GNEWS_URL,
        );
    });

    it('keeps the redirect when fetch throws', async () => {
        const fetchImpl = async () => {
            throw new Error('network down');
        };
        assert.equal(
            await resolveGoogleNewsPublisherUrl(GNEWS_URL, { fetchImpl }),
            GNEWS_URL,
        );
    });
});

describe('resolvePublisherUrls', () => {
    it('mutates only Google News articleLink values and reports counts', async () => {
        const articles = [
            { articleLink: GNEWS_URL, headline: 'A' },
            { articleLink: 'https://www.cnbc.com/story.html', headline: 'B' },
            { articleLink: `https://news.google.com/articles/${GNEWS_ID}2`, headline: 'C' },
        ];

        let postCount = 0;
        const fetchImpl = async (url) => {
            if (String(url).includes('batchexecute')) {
                postCount += 1;
                // Fail the second resolve to exercise fallback.
                if (postCount === 2) {
                    return { ok: false, text: async () => '' };
                }
                return {
                    ok: true,
                    text: async () => `)]}'\n\n${JSON.stringify([['wrb.fr', 'Fbv4je', JSON.stringify(['garturlres', PUBLISHER_URL, 1])]])}`,
                };
            }
            return {
                ok: true,
                text: async () => '<div data-n-a-sg="abc" data-n-a-ts="123"></div>',
            };
        };

        const stats = await resolvePublisherUrls(articles, { fetchImpl, concurrency: 1 });
        assert.deepEqual(stats, { attempted: 2, resolved: 1, failed: 1, skipped: 0, budgetExceeded: false });
        assert.equal(articles[0].articleLink, PUBLISHER_URL);
        assert.equal(articles[0].dedupeKey, PUBLISHER_URL);
        assert.equal(articles[1].articleLink, 'https://www.cnbc.com/story.html');
        assert.equal(articles[2].articleLink, `https://news.google.com/articles/${GNEWS_ID}2`);
    });

    it('no-ops when there are no Google News links', async () => {
        const articles = [{ articleLink: 'https://www.cnbc.com/a' }];
        const stats = await resolvePublisherUrls(articles, {
            fetchImpl: async () => {
                throw new Error('should not fetch');
            },
        });
        assert.deepEqual(stats, { attempted: 0, resolved: 0, failed: 0, skipped: 0, budgetExceeded: false });
    });

    it('aborts in-flight work at the budget and keeps remaining redirects', async () => {
        const articles = Array.from({ length: 300 }, (_, i) => ({
            articleLink: `https://news.google.com/rss/articles/id${i}`,
            dedupeKey: `https://news.google.com/rss/articles/id${i}`,
        }));
        let calls = 0;
        const startedAt = Date.now();
        const stats = await resolvePublisherUrls(articles, {
            concurrency: 2,
            budgetMs: 100,
            timeoutMs: 5_000,
            fetchImpl: async (url, { signal }) => {
                calls += 1;
                return new Promise((resolve, reject) => {
                    if (signal.aborted) reject(signal.reason);
                    else signal.addEventListener('abort', () => reject(signal.reason), { once: true });
                });
            },
        });
        assert.ok(Date.now() - startedAt < 1_500);
        assert.deepEqual(stats, { attempted: 2, resolved: 0, failed: 2, skipped: 298, budgetExceeded: true });
        assert.equal(calls, 2);
        assert.ok(articles.every((article) => article.articleLink === article.dedupeKey));
    });

    it('resolves duplicate Google wrappers once and preserves aliases for history', async () => {
        const otherWrapper = `https://news.google.com/articles/${GNEWS_ID}`;
        const articles = [
            { articleLink: GNEWS_URL, dedupeKey: GNEWS_URL, tickers: ['AAPL'] },
            { articleLink: otherWrapper, dedupeKey: otherWrapper, tickers: ['TSLA'] },
            { articleLink: PUBLISHER_URL, dedupeKey: PUBLISHER_URL, tickers: ['NVDA'] },
        ];
        let calls = 0;
        const fetchImpl = async (url) => {
            calls += 1;
            return {
                ok: true,
                text: async () => String(url).includes('batchexecute')
                    ? JSON.stringify([['wrb.fr', 'Fbv4je', JSON.stringify(['garturlres', PUBLISHER_URL, 1])]])
                    : '<div data-n-a-sg="abc" data-n-a-ts="123"></div>',
            };
        };
        const stats = await resolvePublisherUrls(articles, { fetchImpl });
        assert.equal(calls, 2);
        assert.equal(stats.resolved, 2);
        const candidates = deduplicateArticles(articles, (existing, duplicate) => {
            existing.tickers.push(...duplicate.tickers);
        });
        assert.equal(candidates.length, 1);
        assert.deepEqual(candidates[0].tickers, ['AAPL', 'TSLA', 'NVDA']);
        assert.deepEqual(new Set(articleDedupeKeys(candidates[0])), new Set([PUBLISHER_URL, GNEWS_URL, otherWrapper]));

        const now = Date.now();
        const seen = mergeSeenArticles({}, articleDedupeKeys(candidates[0]), now);
        assert.equal(filterSeenArticles([{ articleLink: GNEWS_URL, dedupeKey: GNEWS_URL }], seen).candidates.length, 0);
        assert.equal(filterSeenArticles([{ articleLink: PUBLISHER_URL, dedupeKey: PUBLISHER_URL }], seen).candidates.length, 0);

        const olderSeen = { [GNEWS_URL]: now - 1_000 };
        const filtered = filterSeenArticles(candidates, olderSeen);
        assert.equal(filtered.candidates.length, 0);
        assert.equal(filtered.aliasesAdded, true);
        assert.equal(olderSeen[PUBLISHER_URL], now - 1_000);
    });

    it('merges previously separate candidates connected by a later alias', () => {
        const first = { dedupeKey: 'first', tickers: ['AAPL'] };
        const second = { dedupeKey: 'second', tickers: ['TSLA'] };
        const bridge = { dedupeKey: 'first', tickers: ['NVDA'] };
        mergeArticleDedupeKeys(bridge, second);
        const result = deduplicateArticles([first, second, bridge], (existing, duplicate) => {
            existing.tickers.push(...duplicate.tickers);
        });
        assert.deepEqual(result, [first]);
        assert.deepEqual(first.tickers, ['AAPL', 'TSLA', 'NVDA']);
        assert.deepEqual(new Set(articleDedupeKeys(first)), new Set(['first', 'second']));
    });
});
