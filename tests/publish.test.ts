import { describe, expect, it, vi } from 'vitest';
import type { PluginContext } from 'emdash/plugin';
import { CONFLICT_ERROR, runPublishTask, runReportTask } from '../src/sync';
import type { ArticleRecord, ReportedState } from '../src/store';

const API = 'https://api.aranx.com/api/v1/public';
const ARTICLE_ID = 'article-1';
const REASON = 'Assign a category before publishing.';

/** The error the sandbox throws when a `content:beforePublish` hook cancels. */
function contentActionError(code: string, message: string): Error {
    return Object.assign(new Error(message), { code, name: code });
}

function storedRecord(reported: Partial<ReportedState> | null): ArticleRecord {
    return {
        entryId: 'entry-1',
        entryVersion: 1,
        collection: 'posts',
        aranxUpdatedAt: '2026-11-01T00:00:00.000Z',
        categoryIds: [],
        featuredUrl: null,
        featuredImage: null,
        contentHash: null,
        adopted: false,
        conflict: false,
        title: 'Article',
        activity: null,
        activityAt: null,
        reported: reported
            ? {
                  status: 'draft',
                  url: null,
                  scheduledAt: null,
                  publishError: null,
                  ...reported
              }
            : null
    };
}

/**
 * The plugin-test runtime host loads only this plugin, so it cannot run a
 * second plugin's publish policy. This fake context covers the calls that the
 * publish task makes. `publish` is either the error to throw or the published
 * entry to return. Storage is an in-memory map.
 */
function fakeContext(
    publish: Error | 'published',
    stored: object | null = storedRecord(null)
) {
    const fetch = vi.fn(async () => Response.json({ id: ARTICLE_ID }));
    const warn = vi.fn();
    const records = new Map<string, unknown>();
    if (stored) records.set(ARTICLE_ID, stored);
    const ctx = {
        settings: {
            list: async () => [
                { key: 'apiKey', value: 'arx_sk_test' },
                { key: 'webhookSecret', value: 'arx_whsec_test' }
            ]
        },
        storage: {
            articles: {
                get: async (id: string) => records.get(id) ?? null,
                put: async (id: string, value: unknown) => {
                    records.set(id, value);
                }
            }
        },
        content: {
            getVersioned: async () => ({
                item: { id: 'entry-1', status: 'draft', version: 1 },
                _rev: 'rev-1'
            }),
            publish: async () => {
                if (publish instanceof Error) throw publish;
                return {
                    item: {
                        id: 'entry-1',
                        status: 'published',
                        version: 2,
                        publishedAt: '2026-11-05T10:00:00.000Z'
                    }
                };
            },
            getPublicUrl: async () => 'https://site.example/posts/entry-1'
        },
        http: { fetch },
        log: { warn }
    } as unknown as PluginContext;
    const record = () => records.get(ARTICLE_ID) as ArticleRecord | undefined;
    const reported = () => record()?.reported;
    const bodies = () =>
        fetch.mock.calls.map((call) =>
            JSON.parse(String((call as unknown as [string, RequestInit])[1].body))
        );
    return { ctx, fetch, warn, reported, bodies, stored: record };
}

function publishTask(requestedStatus: 'published' | 'draft' | null) {
    return {
        kind: 'publish',
        articleId: ARTICLE_ID,
        entryId: 'entry-1',
        collection: 'posts',
        requestedStatus
    } as const;
}

const task = publishTask('published');
const rejected = (reason = REASON) =>
    contentActionError('PUBLISH_REJECTED', reason);

describe('publish task', () => {
    it.each([null, 'draft', 'published'] as const)(
        'skips a live entry with an editor draft for requested status %s',
        async (requestedStatus) => {
            const { ctx, warn, fetch, bodies, reported } = fakeContext('published');
            const publish = vi.spyOn(ctx.content!, 'publish');
            const read = vi.spyOn(ctx.content!, 'getVersioned');
            const initial = await ctx.content!.getVersioned!('posts', 'entry-1');
            read.mockResolvedValue({
                _rev: 'rev-2',
                item: {
                    ...initial!.item,
                    status: 'published',
                    version: 2,
                    liveRevisionId: 'live',
                    draftRevisionId: 'editor-draft'
                }
            });

            await runPublishTask(ctx, publishTask(requestedStatus));

            expect(publish).not.toHaveBeenCalled();
            expect(warn).toHaveBeenCalledOnce();
            if (requestedStatus === null) {
                // A feed import tells Aranx nothing: Aranx asked for nothing.
                expect(fetch).not.toHaveBeenCalled();
            } else {
                // Aranx asked, so its article page shows why nothing happened.
                expect(bodies()).toEqual([
                    {
                        status: 'published',
                        url: 'https://site.example/posts/entry-1',
                        publish_error: CONFLICT_ERROR
                    }
                ]);
                expect(reported()?.publishError).toBe(CONFLICT_ERROR);
            }
        }
    );

    it('keeps a scheduled entry instead of publishing it on request', async () => {
        const { ctx, fetch, bodies, reported, stored } = fakeContext('published');
        const publish = vi.spyOn(ctx.content!, 'publish');
        vi.spyOn(ctx.content!, 'getVersioned').mockResolvedValue({
            _rev: 'rev-1',
            // Scheduling does not advance the version, so only scheduledAt
            // shows the editor's choice.
            item: {
                id: 'entry-1',
                status: 'scheduled',
                version: 1,
                scheduledAt: '2026-12-20T08:00:00.000Z'
            }
        } as never);

        await runPublishTask(ctx, task);

        expect(publish).not.toHaveBeenCalled();
        expect(fetch).toHaveBeenCalledOnce();
        expect(bodies()[0]).toMatchObject({ publish_error: CONFLICT_ERROR });
        expect(reported()?.publishError).toBe(CONFLICT_ERROR);
        // The entry holds the Aranx content, so a retry after the editor
        // cancels the schedule may publish it.
        expect(stored()?.conflict).toBe(false);
    });

    it('flags the link when an editor saved before a publish request', async () => {
        const { ctx, stored } = fakeContext('published');
        vi.spyOn(ctx.content!, 'getVersioned').mockResolvedValue({
            _rev: 'rev-2',
            item: { id: 'entry-1', status: 'draft', version: 2 }
        } as never);

        await runPublishTask(ctx, task);

        expect(stored()?.conflict).toBe(true);
        expect(stored()?.reported?.publishError).toBe(CONFLICT_ERROR);
    });

    it('does not restore an older link when another task wrote first', async () => {
        const newer = { ...storedRecord(null), entryVersion: 3 };
        const { ctx, stored } = fakeContext('published');
        // Conditional storage whose row changed after this task read it.
        Object.assign(ctx.storage.articles, {
            getVersioned: async () => ({
                value: storedRecord(null),
                revision: 'old'
            }),
            compareAndSet: vi.fn(async (id: string, _revision: string) => {
                await ctx.storage.articles.put(id, newer);
                return { applied: false, revision: 'new' };
            }),
            compareAndDelete: async () => ({ applied: false })
        });
        // A live entry with an editor draft: a feed import skips the publish.
        vi.spyOn(ctx.content!, 'getVersioned').mockResolvedValue({
            _rev: 'rev-2',
            item: {
                id: 'entry-1',
                status: 'published',
                version: 2,
                liveRevisionId: 'live',
                draftRevisionId: 'editor-draft'
            }
        } as never);

        // Another writer won the lock. Retry before reading the entry.
        await expect(runPublishTask(ctx, publishTask(null))).rejects.toMatchObject({
            name: 'ImportRetryError'
        });

        expect(stored()).toEqual(newer);
    });

    it('keeps reporting an earlier conflict on a repeat publish request', async () => {
        const { ctx, fetch, bodies } = fakeContext('published', {
            ...storedRecord({ publishError: CONFLICT_ERROR }),
            conflict: true
        });
        const publish = vi.spyOn(ctx.content!, 'publish');
        vi.spyOn(ctx.content!, 'getVersioned').mockResolvedValue({
            _rev: 'rev-3',
            // The editor already published their version: nothing to publish.
            item: {
                id: 'entry-1',
                status: 'published',
                version: 3,
                liveRevisionId: 'live',
                draftRevisionId: 'live'
            }
        } as never);

        await runPublishTask(ctx, task);

        expect(publish).not.toHaveBeenCalled();
        expect(fetch).toHaveBeenCalledOnce();
        expect(bodies()[0]).toMatchObject({ publish_error: CONFLICT_ERROR });
    });

    it('clears the conflict reason after a write resolves the conflict', async () => {
        const { ctx, bodies, reported } = fakeContext(
            'published',
            storedRecord({ publishError: CONFLICT_ERROR })
        );
        vi.spyOn(ctx.content!, 'getVersioned').mockResolvedValue({
            _rev: 'rev-1',
            item: {
                id: 'entry-1',
                status: 'draft',
                version: 1,
                draftRevisionId: 'aranx'
            }
        } as never);

        // A feed import: Aranx asked for nothing, so the entry stays a draft.
        await runPublishTask(ctx, publishTask(null));

        expect(bodies()).toEqual([{ status: 'draft', publish_error: null }]);
        expect(reported()?.publishError).toBeNull();
    });

    it.each([
        ['another entry', { conflict: true, entryId: 'entry-2' }],
        ['a resolved conflict', { conflict: false, entryId: 'entry-1' }]
    ])('drops a conflict report for %s', async (_case, link) => {
        const { ctx, fetch } = fakeContext('published', {
            ...storedRecord(null),
            ...link
        });

        await runReportTask(ctx, {
            kind: 'report',
            articleId: ARTICLE_ID,
            gone: false,
            conflictEntryId: 'entry-1'
        });

        expect(fetch).not.toHaveBeenCalled();
    });

    it('reports a draft with the reason when a site policy refuses the publish', async () => {
        const { ctx, fetch, warn } = fakeContext(rejected());

        await expect(runPublishTask(ctx, task)).resolves.toBeUndefined();

        expect(warn).toHaveBeenCalledWith(
            'The site refused to publish the Aranx article',
            { articleId: ARTICLE_ID, reason: REASON }
        );
        expect(fetch).toHaveBeenCalledTimes(1);
        expect(fetch).toHaveBeenCalledWith(
            `${API}/articles/${ARTICLE_ID}`,
            expect.objectContaining({
                method: 'PATCH',
                body: JSON.stringify({ status: 'draft', publish_error: REASON })
            })
        );
    });

    it('sends the reason when the stored state is already a draft', async () => {
        const { ctx, bodies, reported } = fakeContext(
            rejected(),
            storedRecord({ status: 'draft' })
        );

        await runPublishTask(ctx, task);

        expect(bodies()).toEqual([{ status: 'draft', publish_error: REASON }]);
        expect(reported()?.publishError).toBe(REASON);
    });

    it('reads a stored state without an error field as no error', async () => {
        const record = storedRecord({ status: 'draft' });
        const legacy = {
            ...record,
            reported: { status: 'draft', url: null, scheduledAt: null }
        };
        const { ctx, bodies } = fakeContext(rejected(), legacy);

        await runPublishTask(ctx, task);

        expect(bodies()).toEqual([{ status: 'draft', publish_error: REASON }]);
    });

    it('sends the reason after every refusal, because Aranx may have cleared it', async () => {
        const { ctx, bodies } = fakeContext(
            rejected(),
            storedRecord({ status: 'draft' })
        );

        await runPublishTask(ctx, task);
        await runPublishTask(ctx, task);

        expect(bodies()).toEqual([
            { status: 'draft', publish_error: REASON },
            { status: 'draft', publish_error: REASON }
        ]);
    });

    it('sends the reason with a live entry whose URL changed', async () => {
        const { ctx, bodies } = fakeContext(
            rejected(),
            storedRecord({
                status: 'published',
                url: 'https://old.example/posts/entry-1',
                publishError: REASON
            })
        );
        (
            ctx.content as unknown as { getVersioned: () => Promise<unknown> }
        ).getVersioned = async () => ({
            item: {
                id: 'entry-1',
                status: 'published',
                publishedAt: '2026-11-05T10:00:00.000Z',
                version: 1,
                liveRevisionId: 'rev-live',
                draftRevisionId: 'rev-draft'
            },
            _rev: 'rev-1'
        });

        await runPublishTask(ctx, task);

        expect(bodies()).toEqual([
            {
                status: 'published',
                url: 'https://site.example/posts/entry-1',
                publish_error: REASON
            }
        ]);
    });

    it('sends a changed reason even when the status is the same', async () => {
        const { ctx, bodies } = fakeContext(
            rejected('Add a cover image.'),
            storedRecord({ status: 'draft', publishError: REASON })
        );

        await runPublishTask(ctx, task);

        expect(bodies()).toEqual([
            { status: 'draft', publish_error: 'Add a cover image.' }
        ]);
    });

    it('resets the stored error after a successful publish without sending null', async () => {
        const { ctx, bodies, reported } = fakeContext(
            'published',
            storedRecord({ status: 'draft', publishError: REASON })
        );

        await runPublishTask(ctx, task);

        expect(bodies()).toEqual([
            {
                status: 'published',
                url: 'https://site.example/posts/entry-1',
                published_at: '2026-11-05T10:00:00.000Z'
            }
        ]);
        expect(reported()).toMatchObject({
            status: 'published',
            publishError: null
        });
    });

    it('clears the stored error on a draft request that is not refused', async () => {
        const { ctx, bodies, reported } = fakeContext(
            rejected(),
            storedRecord({ status: 'draft', publishError: REASON })
        );

        await runPublishTask(ctx, publishTask('draft'));

        expect(bodies()).toEqual([{ status: 'draft', publish_error: null }]);
        expect(reported()?.publishError).toBeNull();
    });

    it('keeps the stored error on a feed import', async () => {
        const { ctx, fetch } = fakeContext(
            rejected(),
            storedRecord({ status: 'draft', publishError: REASON })
        );

        await runPublishTask(ctx, publishTask(null));

        expect(fetch).not.toHaveBeenCalled();
    });

    it('trims the reason', async () => {
        const { ctx, bodies } = fakeContext(rejected(`  ${REASON}\n`));

        await runPublishTask(ctx, task);

        expect(bodies()[0].publish_error).toBe(REASON);
    });

    it('truncates the reason to 1000 characters', async () => {
        const { ctx, bodies } = fakeContext(rejected('a'.repeat(1200)));

        await runPublishTask(ctx, task);

        expect(bodies()[0].publish_error).toBe('a'.repeat(1000));
    });

    it('sends a fallback when the reason is empty', async () => {
        const { ctx, bodies } = fakeContext(rejected('   '));

        await runPublishTask(ctx, task);

        expect(bodies()[0].publish_error).toBe(
            'The site refused to publish this entry.'
        );
    });

    it('throws other publish errors so EmDash retries the task', async () => {
        const { ctx, fetch } = fakeContext(
            contentActionError('CONFLICT', 'Revision precondition did not match')
        );

        await expect(runPublishTask(ctx, task)).rejects.toThrow(
            'Revision precondition did not match'
        );
        expect(fetch).not.toHaveBeenCalled();
    });
});
