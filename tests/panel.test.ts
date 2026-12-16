import { describe, expect, it } from 'vitest';
import type { PluginRuntimeTestHost } from '@emdash-cms/plugin-test';
import { useRuntimeHost } from './runtime-host';
import { PANEL_ID } from '../src/panel';
import { sign } from '../src/signature';
import {
    MAX_ENTRY_WRITES,
    toArticleRecord,
    withActivity,
    type ArticleRecord
} from '../src/store';

const API = 'https://api.aranx.com/api/v1/public';
const SECRET = 'arx_whsec_test';
const ARTICLE_ID = 'article-1';

function article(overrides: Record<string, unknown> = {}) {
    return {
        id: ARTICLE_ID,
        title: 'How to start a blog',
        slug: 'how-to-start-a-blog',
        meta_title: 'Start a blog | Guide',
        meta_description: 'A step-by-step guide.',
        keywords: ['blog'],
        category: null,
        categories: [],
        content_format: 'json',
        content: [{ tag: 'p', children: ['Intro.'] }],
        images: [],
        status: 'unpublished',
        url: null,
        published_at: null,
        scheduled_at: null,
        created_at: '2026-11-01T10:00:00.000Z',
        updated_at: '2026-11-01T10:00:00.000Z',
        ...overrides
    };
}

async function setup(host: PluginRuntimeTestHost) {
    await host.fixtures.collection({
        slug: 'posts',
        label: 'Posts',
        supports: ['drafts', 'revisions'],
        urlPattern: '/posts/{slug}',
        fields: [
            { slug: 'title', label: 'Title', type: 'string', required: true },
            { slug: 'content', label: 'Content', type: 'portableText' },
            { slug: 'excerpt', label: 'Excerpt', type: 'text' }
        ]
    });
    await host.fixtures.taxonomyDefinition({
        name: 'category',
        label: 'Categories',
        hierarchical: true,
        collections: ['posts']
    });
    await host.fixtures.plugin.setting('apiKey', 'arx_sk_test');
    await host.fixtures.plugin.setting('webhookSecret', SECRET);
    // Schedule the feed after the ticks used to drain webhook tasks.
    const now = Date.now();
    host.scheduled.setTime(new Date(now + 15 * 60_000));
    await host.actions.plugin.activate();
    host.scheduled.setTime(new Date(now));
}

async function deliver(
    current: PluginRuntimeTestHost,
    payload: Record<string, unknown>
) {
    const body = JSON.stringify({
        website_id: 'website-1',
        timestamp: new Date().toISOString(),
        ...payload
    });
    await current.actions.routes.request('webhook', {
        method: 'POST',
        rawBody: body,
        headers: {
            'content-type': 'application/json',
            'x-webhook-signature': await sign(SECRET, body)
        }
    });
}

/** Queues the article fetch and the status report for the next task run. */
async function queueArticle(current: PluginRuntimeTestHost, body = article()) {
    await current.http.respond(
        `${API}/articles/${ARTICLE_ID}?format=json&image_format=webp`,
        Response.json(body)
    );
    await current.http.respond(
        `${API}/articles/${ARTICLE_ID}`,
        Response.json({ id: ARTICLE_ID })
    );
}

async function drain(current: PluginRuntimeTestHost) {
    for (let i = 0; i < 6; i++) {
        await current.waitForDeferredTasks();
        current.scheduled.setTime(new Date(Date.now() + 1000));
        const { processed } = await current.scheduled.run();
        await current.waitForDeferredTasks();
        if (processed === 0) return;
    }
}

async function importAndUpdate(current: PluginRuntimeTestHost) {
    await deliver(current, {
        event: 'article.published',
        article_id: ARTICLE_ID,
        requested_status: 'published'
    });
    await queueArticle(current);
    await drain(current);

    await deliver(current, { event: 'article.updated', article_id: ARTICLE_ID });
    await queueArticle(
        current,
        article({
            title: 'How to start a blog in 2027',
            updated_at: '2026-11-02T10:00:00.000Z'
        })
    );
    await drain(current);

    // Only the Aranx update time changes: the plugin writes nothing.
    await deliver(current, { event: 'article.updated', article_id: ARTICLE_ID });
    await queueArticle(
        current,
        article({
            title: 'How to start a blog in 2027',
            updated_at: '2026-11-03T10:00:00.000Z'
        })
    );
    await drain(current);
}

type PanelBlock = Record<string, unknown> & { type: string };

function panelBlocks(response: unknown): PanelBlock[] {
    return (response as { blocks: PanelBlock[] }).blocks;
}

function writeRows(blocks: PanelBlock[]) {
    const table = blocks.find((block) => block.type === 'table') as
        | { rows: Array<{ change: string; at: string }> }
        | undefined;
    return table?.rows ?? null;
}

const ROLE_CONTRIBUTOR = 20;
const ROLE_EDITOR = 40;

function user(role: number) {
    return {
        id: `user-${role}`,
        email: `user-${role}@example.com`,
        name: null,
        role,
        createdAt: '2026-11-01T00:00:00.000Z'
    };
}

describe('editor panel', () => {
    const withHost = useRuntimeHost('https://blog.example.com');

    it('lists each Aranx write to the entry, newest first', withHost(async (current) => {
        await setup(current);
        await importAndUpdate(current);
        const [entry] = await current.inspect.content.list('posts');

        const blocks = panelBlocks(
            await current.admin.loadEditorPanel(PANEL_ID, 'posts', entry!.id)
        );
        const rows = writeRows(blocks);
        expect(rows?.map((row) => row.change)).toEqual([
            'Updated from Aranx',
            'Imported from Aranx'
        ]);
        expect(Date.parse(rows![0]!.at)).toBeGreaterThanOrEqual(
            Date.parse(rows![1]!.at)
        );
        expect(blocks).toContainEqual({
            type: 'context',
            text: 'The revision history shows these changes as "Unknown author".'
        });

        // The status report between the two writes is not a write.
        const stored = toArticleRecord(
            await current.inspect.storage.get('articles', ARTICLE_ID)
        );
        expect(stored?.writes.map((write) => write.kind)).toEqual([
            'updated',
            'imported'
        ]);
    }));

    it('separates writes to a post and a page with the same ID', withHost(async (current) => {
        await setup(current);
        await current.fixtures.collection({
            slug: 'pages',
            label: 'Pages',
            fields: [{ slug: 'title', label: 'Title', type: 'string' }]
        });
        const id = 'shared-entry';
        const at = '2026-12-16T14:31:47.465Z';
        for (const [collection, kind] of [
            ['posts', 'imported'],
            ['pages', 'updated']
        ] as const) {
            await current.fixtures.content(collection, {
                id,
                data: { title: collection }
            });
            await current.fixtures.plugin.storage(
                'articles',
                collection,
                record({ entryId: id, collection, writes: [{ kind, at }] })
            );
        }

        const post = await current.admin.loadEditorPanel(PANEL_ID, 'posts', id);
        const page = await current.admin.loadEditorPanel(PANEL_ID, 'pages', id);
        expect(writeRows(panelBlocks(post))).toEqual([
            { change: 'Imported from Aranx', at }
        ]);
        expect(writeRows(panelBlocks(page))).toEqual([
            { change: 'Updated from Aranx', at }
        ]);
    }));

    it('says when the entry did not come from Aranx', withHost(async (current) => {
        await setup(current);
        const created = await current.actions.content.create('posts', {
            data: { title: 'Written by an editor' }
        });
        if (!created.success) throw new Error('create failed');

        const blocks = panelBlocks(
            await current.admin.loadEditorPanel(
                PANEL_ID,
                'posts',
                created.data.item.id
            )
        );
        expect(blocks).toEqual([
            { type: 'context', text: 'This entry did not come from Aranx.' }
        ]);
    }));

    // An Aranx entry has no owner, so EmDash asks for `content:edit_any`.
    it('opens for editors, not only admins', withHost(async (current) => {
        await setup(current);
        await importAndUpdate(current);
        const [entry] = await current.inspect.content.list('posts');

        const blocks = panelBlocks(
            await current.admin.loadEditorPanel(PANEL_ID, 'posts', entry!.id, {
                user: user(ROLE_EDITOR)
            })
        );
        expect(writeRows(blocks)).toHaveLength(2);
        await expect(
            current.admin.loadEditorPanel(PANEL_ID, 'posts', entry!.id, {
                user: user(ROLE_CONTRIBUTOR)
            })
        ).rejects.toThrow('403');
    }));
});

function record(overrides: Record<string, unknown> = {}) {
    return {
        entryId: 'entry-1',
        entryVersion: 1,
        collection: 'posts',
        aranxUpdatedAt: '2026-11-01T00:00:00.000Z',
        ...overrides
    };
}

describe('entry writes', () => {
    it('starts an older record from its last activity from Aranx', () => {
        expect(
            toArticleRecord(
                record({
                    activity: { direction: 'in', kind: 'updated' },
                    activityAt: '2026-12-16T14:31:47.465Z'
                })
            )?.writes
        ).toEqual([{ kind: 'updated', at: '2026-12-16T14:31:47.465Z' }]);
        expect(
            toArticleRecord(
                record({
                    activity: {
                        direction: 'out',
                        kind: 'reported',
                        status: 'published'
                    },
                    activityAt: '2026-12-16T14:31:47.465Z'
                })
            )?.writes
        ).toEqual([]);
    });

    it('does not credit Aranx for an unverified recovered draft', () => {
        const recovered = toArticleRecord(record({
            entryVersion: null,
            activity: { direction: 'in', kind: 'imported' },
            activityAt: '2026-12-16T14:31:47.465Z'
        }));
        expect(recovered?.writes).toEqual([]);
    });

    it('drops bad items and keeps the newest writes', () => {
        const writes = Array.from({ length: MAX_ENTRY_WRITES + 2 }, (_, i) => ({
            kind: 'updated',
            at: `2026-12-${String(30 - i).padStart(2, '0')}T00:00:00.000Z`
        }));
        const parsed = toArticleRecord(
            record({ writes: [{ kind: 'reported', at: 'x' }, ...writes] })
        );
        expect(parsed?.writes).toHaveLength(MAX_ENTRY_WRITES);
        expect(parsed?.writes[0]).toEqual(writes[0]);
    });

    it('adds imports and updates, not reports', () => {
        const base = toArticleRecord(record()) as ArticleRecord;
        const updated = withActivity(base, {
            direction: 'in',
            kind: 'updated',
            status: null,
            error: null
        });
        expect(updated.writes).toEqual([
            { kind: 'updated', at: updated.activityAt }
        ]);
        const reported = withActivity(updated, {
            direction: 'out',
            kind: 'reported',
            status: 'published',
            error: null
        });
        expect(reported.writes).toEqual(updated.writes);
    });
});
