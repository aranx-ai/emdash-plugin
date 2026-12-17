import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CronEvent, PluginContext } from 'emdash/plugin';
import plugin from '../src/plugin';
import { runArticleTask } from '../src/sync';

/**
 * The incidents of 2026-12-02 and 2026-12-03 on clemaroundthecorner.com.
 * EmDash logged an article run as failed after `content.create`, before the
 * link record. Its retry, or a second task for the same article, created a
 * second entry. A run that EmDash gave up on could also finish its writes
 * later.
 *
 * The plugin-test host cannot stop a run in the middle. This fake context
 * keeps the site state across runs and lets a test stop a run (every later
 * call throws, as when the host ends the cron event) or pause it.
 */

const API = 'https://api.aranx.com/api/v1/public';
const ARTICLE_ID = 'article-1';
const ARTICLE_URL = `${API}/articles/${ARTICLE_ID}?format=json&image_format=webp`;
const FEATURED = 'https://images.aranx.com/w/a/featured.webp';
const T0 = Date.parse('2026-12-03T07:14:10.000Z');
const PNG = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

function article(overrides: Record<string, unknown> = {}) {
    return {
        id: ARTICLE_ID,
        title: 'Best brunch in Lyon',
        slug: 'best-brunch-in-lyon',
        meta_title: 'Best brunch in Lyon',
        meta_description: 'Where to eat brunch.',
        categories: [{ id: '7', name: 'Food', slug: 'food' }],
        content_format: 'json',
        content: [{ tag: 'p', children: ['Intro.'] }],
        images: [
            { id: 'i1', url: FEATURED, alt: 'Cover', width: 1792, height: 1024 }
        ],
        status: 'unpublished',
        url: null,
        created_at: '2026-12-03T07:13:00.000Z',
        updated_at: '2026-12-03T07:13:58.000Z',
        ...overrides
    };
}

interface Entry {
    id: string;
    collection: string;
    data: Record<string, unknown>;
    status: string;
    createdAt: string;
    trashed: boolean;
    version?: number;
}

interface World {
    article: Record<string, unknown> | null;
    entries: Entry[];
    rows: Map<string, { value: unknown; revision: string }>;
    uploads: string[];
    scheduled: Map<string, Record<string, unknown> | undefined>;
    logs: Array<{ level: string; message: string; data: unknown }>;
    articleStatus: number;
}

function createWorld(): World {
    return {
        article: article(),
        entries: [],
        rows: new Map(),
        uploads: [],
        scheduled: new Map(),
        logs: [],
        articleStatus: 200
    };
}

const live = (world: World) => world.entries.filter((entry) => !entry.trashed);
const trashed = (world: World) => world.entries.filter((entry) => entry.trashed);
const row = (world: World) =>
    world.rows.get(ARTICLE_ID)?.value as Record<string, unknown> | undefined;

interface Control {
    calls?: string[];
    kvCredentials?: boolean;
    /** After this call returns, every later call of the run throws. */
    dieAfter?: string;
    /** The run waits before this call until `until` resolves. */
    pauseBefore?: { call: string; until: Promise<void> };
    /** The run waits after this call until `until` resolves. */
    pauseAfter?: { call: string; until: Promise<void> };
}

let revisions = 0;
const nextRevision = () => `rev-${++revisions}`;

function notFound(): Error {
    return Object.assign(new Error('Content not found'), { code: 'NOT_FOUND' });
}

function makeContext(world: World, control: Control = {}): PluginContext {
    let dead = false;
    let paused = false;
    function guard<A extends unknown[], R>(
        name: string,
        fn: (...args: A) => R | Promise<R>
    ): (...args: A) => Promise<R> {
        return async (...args: A) => {
            control.calls?.push(name);
            if (dead) throw new Error(`The run ended before ${name}`);
            if (control.pauseBefore?.call === name && !paused) {
                paused = true;
                await control.pauseBefore.until;
            }
            if (dead) throw new Error(`The run ended before ${name}`);
            const result = await fn(...args);
            if (control.dieAfter === name) dead = true;
            if (control.pauseAfter?.call === name && !paused) {
                paused = true;
                await control.pauseAfter.until;
            }
            return result;
        };
    }
    const item = (entry: Entry) => ({
        id: entry.id,
        version: entry.version ?? 1,
        type: entry.collection,
        slug: null,
        status: entry.status,
        locale: 'en',
        data: entry.data,
        createdAt: entry.createdAt,
        updatedAt: entry.createdAt,
        publishedAt: null
    });
    const find = (id: string) =>
        world.entries.find((entry) => entry.id === id && !entry.trashed);
    const write = (id: string, value: unknown) => {
        const revision = nextRevision();
        world.rows.set(id, { value: structuredClone(value), revision });
        return revision;
    };
    return {
        url: (path: string) => `https://blog.example.com${path}`,
        settings: {
            list: guard('settings.list', () => control.kvCredentials ? [] : [
                { key: 'apiKey', value: 'arx_sk_test' },
                { key: 'webhookSecret', value: 'arx_whsec_test' }
            ]),
            get: guard('settings.get', () => null)
        },
        kv: {
            get: guard('kv.get', () => control.kvCredentials
                ? { apiKey: 'arx_sk_test', webhookSecret: 'arx_whsec_test' }
                : null)
        },
        http: {
            fetch: guard('http.fetch', (url: string) => {
                if (url === ARTICLE_URL) {
                    return world.article && world.articleStatus === 200
                        ? Response.json(world.article)
                        : Response.json(
                              { error: 'failed' },
                              {
                                  status: world.article
                                      ? world.articleStatus
                                      : 404
                              }
                          );
                }
                if (url === FEATURED)
                    return new Response(PNG, {
                        headers: { 'content-type': 'image/png' }
                    });
                return Response.json({ id: ARTICLE_ID });
            })
        },
        storage: {
            articles: {
                get: guard(
                    'storage.get',
                    (id: string) => world.rows.get(id)?.value ?? null
                ),
                getVersioned: guard('storage.getVersioned', (id: string) => {
                    const stored = world.rows.get(id);
                    return stored
                        ? {
                              value: structuredClone(stored.value),
                              revision: stored.revision
                          }
                        : null;
                }),
                compareAndSet: guard(
                    'storage.compareAndSet',
                    (id: string, expected: string | null, value: unknown) => {
                        const stored = world.rows.get(id);
                        const matches =
                            expected === null
                                ? !stored
                                : stored?.revision === expected;
                        return matches
                            ? { applied: true, revision: write(id, value) }
                            : { applied: false };
                    }
                ),
                compareAndDelete: guard(
                    'storage.compareAndDelete',
                    (id: string, expected: string) => {
                        if (world.rows.get(id)?.revision !== expected)
                            return { applied: false };
                        world.rows.delete(id);
                        return { applied: true };
                    }
                ),
                put: guard('storage.put', (id: string, value: unknown) => {
                    write(id, value);
                }),
                delete: guard('storage.delete', (id: string) =>
                    world.rows.delete(id)
                )
            }
        },
        schema: {
            getCollection: guard('schema.getCollection', (slug: string) => ({
                slug,
                label: 'Posts',
                titleField: 'title',
                hasSeo: false,
                fields: [
                    { slug: 'title', type: 'string' },
                    { slug: 'content', type: 'portableText' },
                    { slug: 'excerpt', type: 'text' },
                    { slug: 'featured_image', type: 'image' }
                ]
            }))
        },
        media: {
            upload: guard('media.upload', (filename: string) => {
                world.uploads.push(filename);
                const mediaId = `media-${world.uploads.length}`;
                return { mediaId, storageKey: `${mediaId}.webp`, url: '' };
            })
        },
        content: {
            create: guard(
                'content.create',
                (collection: string, data: Record<string, unknown>) => {
                    const entry: Entry = {
                        id: `entry-${world.entries.length + 1}`,
                        collection,
                        data,
                        status: 'draft',
                        createdAt: new Date().toISOString(),
                        trashed: false
                    };
                    world.entries.push(entry);
                    return item(entry);
                }
            ),
            update: guard(
                'content.update',
                (_collection: string, id: string, data: Record<string, unknown>) => {
                    const entry = find(id);
                    if (!entry) throw notFound();
                    entry.version = (entry.version ?? 1) + 1;
                    entry.data = { ...entry.data, ...data };
                    return item(entry);
                }
            ),
            delete: guard('content.delete', (_collection: string, id: string) => {
                const entry = find(id);
                if (!entry) throw notFound();
                entry.trashed = true;
                return true;
            }),
            getVersioned: guard(
                'content.getVersioned',
                (_collection: string, id: string) => {
                    const entry = find(id);
                    return entry ? { item: item(entry), _rev: nextRevision() } : null;
                }
            ),
            get: guard('content.get', (_collection: string, id: string) => {
                const entry = find(id);
                return entry ? item(entry) : null;
            }),
            // As EmDash 1.6 `ContentRepository.findMany`: `where.status`, then
            // `created_at` and `id`, both descending.
            list: guard(
                'content.list',
                (
                    collection: string,
                    options: {
                        limit?: number;
                        where?: { status?: string };
                        orderBy?: Record<string, 'asc' | 'desc'>;
                    } = {}
                ) => {
                    if (options.orderBy && !('createdAt' in options.orderBy))
                        throw new Error('The fake orders by createdAt only');
                    const status = options.where?.status;
                    const items = world.entries
                        .filter(
                            (entry) =>
                                !entry.trashed &&
                                entry.collection === collection &&
                                (!status || entry.status === status)
                        )
                        .sort(
                            (a, b) =>
                                b.createdAt.localeCompare(a.createdAt) ||
                                b.id.localeCompare(a.id)
                        )
                        .slice(0, options.limit ?? 50)
                        .map(item);
                    return { items, hasMore: false };
                }
            )
        },
        cron: {
            schedule: guard(
                'cron.schedule',
                (name: string, options: { data?: Record<string, unknown> }) => {
                    world.scheduled.set(name, options.data);
                }
            )
        },
        log: {
            debug: (message: string, data?: unknown) =>
                world.logs.push({ level: 'debug', message, data }),
            info: (message: string, data?: unknown) =>
                world.logs.push({ level: 'info', message, data }),
            warn: (message: string, data?: unknown) =>
                world.logs.push({ level: 'warn', message, data }),
            error: (message: string, data?: unknown) =>
                world.logs.push({ level: 'error', message, data })
        }
    } as unknown as PluginContext;
}

/** One run of an `article` task. */
function run(
    world: World,
    requestedStatus: 'draft' | 'published' | null,
    control: Control = {}
): Promise<void> {
    return runArticleTask(makeContext(world, control), ARTICLE_ID, requestedStatus);
}

function at(offsetMs: number) {
    vi.setSystemTime(T0 + offsetMs);
}

function gate() {
    let open!: () => void;
    const until = new Promise<void>((resolve) => {
        open = resolve;
    });
    return { until, open };
}

/** Lets a paused run reach its gate. */
async function settle() {
    for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0));
}

const SECOND = 1000;
const MINUTE = 60 * SECOND;

beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    at(0);
});

afterEach(() => {
    vi.useRealTimers();
});

describe('one entry per Aranx article', () => {
    it('links the entry when the retry follows a run that failed after create (2026-12-03)', async () => {
        const world = createWorld();
        await expect(
            run(world, 'draft', { dieAfter: 'content.create' })
        ).rejects.toThrow();
        expect(live(world)).toHaveLength(1);

        // EmDash retries the failed one-shot task about 2 minutes later.
        at(2 * MINUTE + 30 * SECOND);
        await run(world, 'draft');

        expect(live(world)).toHaveLength(1);
        expect(row(world)).toMatchObject({ entryId: 'entry-1' });
        // The retry does not upload the featured image again.
        expect(world.uploads).toHaveLength(1);
        expect(world.scheduled.get(`terms_${ARTICLE_ID}`)).toMatchObject({
            entryId: 'entry-1',
            requestedStatus: 'draft'
        });
    });

    it('finds the entry of the failed run on a site with scheduled posts created in the future (2026-12-09)', async () => {
        const world = createWorld();
        // clemaroundthecorner.com keeps 156 scheduled posts whose
        // `created_at` is their publish date in 2027 or 2028. They fill the
        // 10 newest entries by `createdAt`.
        for (let i = 0; i < 12; i++) {
            world.entries.push({
                id: `scheduled-${i}`,
                collection: 'posts',
                data: { title: `Scheduled post ${i}` },
                status: 'scheduled',
                createdAt: new Date(Date.UTC(2028, 0, 1 + i)).toISOString(),
                trashed: false
            });
        }
        const before = world.entries.length;

        await expect(
            run(world, 'draft', { dieAfter: 'content.create' })
        ).rejects.toThrow();
        expect(world.entries).toHaveLength(before + 1);

        at(2 * MINUTE);
        await run(world, 'draft');

        expect(world.entries).toHaveLength(before + 1);
        expect(row(world)).toMatchObject({ entryId: `entry-${before + 1}` });
        expect(world.uploads).toHaveLength(1);
    });

    it('keeps the feed task from creating a second entry next to a failed webhook task (2026-12-02)', async () => {
        const world = createWorld();
        await expect(
            run(world, 'draft', { dieAfter: 'content.create' })
        ).rejects.toThrow();

        // The feed task `article_<id>` runs right after, in the same tick.
        at(6 * SECOND);
        await expect(run(world, null)).rejects.toMatchObject({
            name: 'ImportRetryError'
        });
        expect(world.entries).toHaveLength(1);

        // The retries of both tasks.
        at(2 * MINUTE + 30 * SECOND);
        await run(world, 'draft');
        at(3 * MINUTE + 30 * SECOND);
        await run(world, null);

        expect(world.entries).toHaveLength(1);
        expect(row(world)).toMatchObject({ entryId: 'entry-1' });
        expect(world.scheduled.get(`terms_${ARTICLE_ID}`)).toMatchObject({
            requestedStatus: 'draft'
        });
    });

    it('lets a run that EmDash gave up on finish without a second entry (2026-12-02)', async () => {
        const world = createWorld();
        const late = gate();
        // EmDash logged this run as failed after create. It keeps running
        // and writes the link a few seconds later.
        const zombie = run(world, 'draft', {
            pauseAfter: { call: 'content.create', until: late.until }
        });
        await settle();
        expect(world.entries).toHaveLength(1);

        at(6 * SECOND);
        await expect(run(world, null)).rejects.toMatchObject({
            name: 'ImportRetryError'
        });

        late.open();
        await zombie;

        expect(world.entries).toHaveLength(1);
        expect(row(world)).toMatchObject({ entryId: 'entry-1' });
    });

    it('creates one entry when two runs overlap before either one creates', async () => {
        const world = createWorld();
        const hold = gate();
        const first = run(world, 'published', {
            pauseBefore: { call: 'content.create', until: hold.until }
        });
        await settle();

        at(2 * SECOND);
        await expect(run(world, null)).rejects.toMatchObject({
            name: 'ImportRetryError'
        });

        hold.open();
        await first;

        expect(world.entries).toHaveLength(1);
        expect(row(world)).toMatchObject({ entryId: 'entry-1' });
        expect(world.scheduled.get(`terms_${ARTICLE_ID}`)).toMatchObject({
            requestedStatus: 'published'
        });
    });

    it('keeps the entry that a later run linked when the first run finishes late', async () => {
        const world = createWorld();
        const late = gate();
        const zombie = run(world, 'draft', {
            pauseAfter: { call: 'content.create', until: late.until }
        });
        await settle();

        at(2 * MINUTE);
        await run(world, 'draft');
        expect(row(world)).toMatchObject({ entryId: 'entry-1' });

        late.open();
        await zombie;

        expect(live(world)).toHaveLength(1);
        expect(trashed(world)).toHaveLength(0);
        // The creator restores the version of its own create, so the next
        // Aranx change still updates the entry.
        expect(row(world)).toMatchObject({ entryId: 'entry-1', entryVersion: 1 });
        world.article = article({
            title: 'Changed in Aranx',
            updated_at: '2026-12-04T08:00:00.000Z'
        });
        at(3 * MINUTE);
        await run(world, 'draft');
        expect(row(world)).toMatchObject({ entryVersion: 2, conflict: false });
    });

    it('counts both writes when two imports update the same version', async () => {
        const world = createWorld();
        await run(world, 'draft');
        world.article = article({
            title: 'Changed in Aranx',
            updated_at: '2026-12-04T08:00:00.000Z'
        });
        const hold = gate();
        // Both runs pass the version check before either writes.
        const first = run(world, 'draft', {
            pauseBefore: { call: 'content.update', until: hold.until }
        });
        await settle();
        at(SECOND);
        await run(world, null);
        expect(row(world)).toMatchObject({ entryVersion: 2 });

        at(2 * SECOND);
        hold.open();
        await first;

        expect(row(world)).toMatchObject({
            entryVersion: 3,
            conflict: false,
            writes: [
                { kind: 'updated', at: new Date(T0 + 2 * SECOND).toISOString() },
                { kind: 'updated', at: new Date(T0 + SECOND).toISOString() },
                { kind: 'imported', at: new Date(T0).toISOString() }
            ]
        });
        expect(world.entries[0]).toMatchObject({ version: 3 });
    });

    it('trashes the entry of a late run whose claim a later run cleared', async () => {
        const world = createWorld();
        const hold = gate();
        // The first run stalls before create and outlives its claim.
        const zombie = run(world, 'draft', {
            pauseBefore: { call: 'content.create', until: hold.until }
        });
        await settle();

        at(2 * MINUTE);
        // No entry yet: the run clears the claim and asks for a retry.
        await expect(run(world, 'draft')).rejects.toMatchObject({
            name: 'ImportRetryError'
        });

        hold.open();
        await zombie;
        expect(live(world)).toHaveLength(0);

        at(3 * MINUTE);
        await run(world, 'draft');

        expect(live(world)).toHaveLength(1);
        expect(row(world)).toMatchObject({ entryId: live(world)[0]!.id });
    });

    it('trashes the unlinked entry when the article is deleted in Aranx', async () => {
        const world = createWorld();
        await expect(
            run(world, 'draft', { dieAfter: 'content.create' })
        ).rejects.toThrow();
        world.article = null;

        at(2 * MINUTE);
        await run(world, null);

        expect(live(world)).toHaveLength(0);
        expect(world.rows.has(ARTICLE_ID)).toBe(false);
    });

    it('clears its claim when it fails before create, so the retry need not wait', async () => {
        const world = createWorld();
        const base = makeContext(world);
        const failing = {
            ...base,
            schema: {
                getCollection: () => Promise.reject(new Error('D1 is busy'))
            }
        } as unknown as PluginContext;
        await expect(
            runArticleTask(failing, ARTICLE_ID, 'draft')
        ).rejects.toThrow('D1 is busy');
        expect(world.rows.has(ARTICLE_ID)).toBe(false);

        at(5 * SECOND);
        await run(world, 'draft');
        expect(live(world)).toHaveLength(1);
    });

    it.each([
        { linked: true, kvCredentials: false, expected: 10 },
        { linked: false, kvCredentials: false, expected: 9 },
        { linked: true, kvCredentials: true, expected: 9 },
        { linked: false, kvCredentials: true, expected: 10 }
    ])('stays within budget with a new cover ($linked, $kvCredentials)', async ({
        linked, kvCredentials, expected
    }) => {
        const world = createWorld();
        world.article = article({ images: [] });
        await run(world, 'draft');
        world.article = article({ updated_at: '2026-12-04T08:00:00.000Z' });
        const calls: string[] = [];
        const ctx = makeContext(world, { calls, kvCredentials });
        await runArticleTask(ctx, ARTICLE_ID, null, linked);

        expect(calls).toHaveLength(expected);
        expect(calls.slice(-4)).toEqual([
            'content.getVersioned', 'content.update', 'storage.compareAndSet', 'cron.schedule'
        ]);
        expect(world.entries[0]!.data.featured_image).toMatchObject(
            linked && !kvCredentials ? { provider: 'local' } : { src: FEATURED }
        );
        expect(row(world)?.entryVersion).toBe(2);
    });

    it('updates a linked entry without a claim', async () => {
        const world = createWorld();
        await run(world, 'draft');
        world.article = article({
            title: 'Best brunch in Lyon in 2027',
            updated_at: '2026-12-04T08:00:00.000Z'
        });

        at(MINUTE);
        await runArticleTask(makeContext(world), ARTICLE_ID, null, true);

        expect(world.entries).toHaveLength(1);
        expect(world.entries[0]!.data.title).toBe('Best brunch in Lyon in 2027');
        expect(row(world)).toMatchObject({
            entryId: 'entry-1',
            title: 'Best brunch in Lyon in 2027'
        });
    });
});

describe('task failure log', () => {
    const hook = plugin.hooks?.cron as unknown as {
        timeout: number;
        handler: (event: CronEvent, ctx: PluginContext) => Promise<void>;
    };
    const cron = hook.handler;

    it('gives a task 25 s, not the 5 s default (2026-12-09)', () => {
        expect(hook.timeout).toBe(25_000);
    });

    it('logs the error message and stack of a failed task', async () => {
        const world = createWorld();
        world.articleStatus = 500;
        const event: CronEvent = {
            name: `article_${ARTICLE_ID}_draft`,
            data: { kind: 'article', articleId: ARTICLE_ID, requestedStatus: 'draft' },
            scheduledAt: new Date().toISOString()
        };

        await expect(cron(event, makeContext(world))).rejects.toThrow(
            'failed with 500'
        );

        const [entry] = world.logs.filter((log) => log.level === 'error');
        expect(entry?.message).toContain(
            `Task article_${ARTICLE_ID}_draft failed: Aranx API GET`
        );
        expect(entry?.data).toMatchObject({
            task: `article_${ARTICLE_ID}_draft`,
            error: {
                name: 'AranxApiError',
                message: expect.stringContaining('failed with 500'),
                stack: expect.stringContaining('AranxApiError')
            }
        });
    });
});
