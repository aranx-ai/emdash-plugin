import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CronEvent, PluginContext } from 'emdash/plugin';
import plugin from '../src/plugin';
import { sign } from '../src/signature';
import { handleWebhook } from '../src/webhook';
import { runArticleTask, runPublishTask, runReportTask } from '../src/sync';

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
    scheduledAt?: string;
}

interface World {
    article: Record<string, unknown> | null;
    entries: Entry[];
    rows: Map<string, { value: unknown; revision: string }>;
    uploads: string[];
    categoryTerms: Record<string, string>;
    terms: Set<string>;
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
        categoryTerms: {},
        terms: new Set(),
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
    storage?: 'updateIf' | 'cas' | 'legacy';
    kvCredentials?: boolean;
    /** After this call returns, every later call of the run throws. */
    dieAfter?: string;
    failAt?: string;
    /** The run waits before this call until `until` resolves. */
    pauseBefore?: { call: string; until: Promise<void>; reached: () => void };
    /** The run waits after this call until `until` resolves. */
    pauseAfter?: { call: string; until: Promise<void>; reached: () => void };
}

let revisions = 0;
const nextRevision = () => `rev-${++revisions}`;

function notFound(): Error {
    return Object.assign(new Error('Content not found'), { code: 'NOT_FOUND' });
}

function makeContext(world: World, control: Control = {}): PluginContext {
    let dead = false;
    const calls = control.calls ?? [];
    const count = (name: string) => {
        calls.push(name);
        if (calls.length > 10) throw new Error(`Over budget: ${calls.join(', ')}`);
    };
    let paused = false;
    function guard<A extends unknown[], R>(
        name: string,
        fn: (...args: A) => R | Promise<R>
    ): (...args: A) => Promise<R> {
        return async (...args: A) => {
            count(name);
            if (dead) throw new Error(`The run ended before ${name}`);
            if (control.pauseBefore?.call === name && !paused) {
                paused = true;
                control.pauseBefore.reached();
                await control.pauseBefore.until;
            }
            if (dead) throw new Error(`The run ended before ${name}`);
            if (control.failAt === name) throw new Error('Failure with private details');
            const result = await fn(...args);
            if (control.dieAfter === name) dead = true;
            if (control.pauseAfter?.call === name && !paused) {
                paused = true;
                control.pauseAfter.reached();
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
        scheduledAt: entry.scheduledAt,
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
    const ctx = {
        url: (path: string) => `https://blog.example.com${path}`,
        settings: {
            list: guard('settings.list', () => control.kvCredentials ? [] : [
                { key: 'apiKey', value: 'arx_sk_test' },
                { key: 'webhookSecret', value: 'arx_whsec_test' }
            ]),
            get: guard('settings.get', () => null)
        },
        kv: {
            get: guard('kv.get', (key: string) => key === 'categoryTerms'
                ? structuredClone(world.categoryTerms)
                : control.kvCredentials
                ? { apiKey: 'arx_sk_test', webhookSecret: 'arx_whsec_test' }
                : null),
            set: guard('kv.set', (key: string, value: Record<string, string>) => {
                if (key === 'categoryTerms') world.categoryTerms = structuredClone(value);
            })
        },
        taxonomies: {
            getTerms: guard('getTerms', () => []),
            createTerm: guard('createTerm', (_name: string, term: { slug: string }) =>
                ({ id: term.slug })),
            getEntryTerms: guard('getEntryTerms', () =>
                [...world.terms].map((id) => ({ id }))),
            addEntryTerms: guard('addEntryTerms',
                (_collection: string, _entry: string, _taxonomy: string, ids: string[]) => {
                    for (const id of ids) world.terms.add(id);
                }),
            removeEntryTerms: guard('removeEntryTerms',
                (_collection: string, _entry: string, _taxonomy: string, ids: string[]) => {
                    for (const id of ids) world.terms.delete(id);
                })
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
                query: guard('storage.query', ({ where }: { where: { entryId: string } }) => ({
                    items: [...world.rows].flatMap(([id, stored]) =>
                        (stored.value as Record<string, unknown>).entryId === where.entryId
                            ? [{ id, data: stored.value }] : [])
                })),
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
                // The EmDash trigger rotates the revision, but updateIf returns only data.
                updateIf: guard(
                    'storage.updateIf',
                    (id: string, { where, set }: {
                        where: Record<string, unknown>;
                        set: Record<string, unknown>;
                    }) => {
                        const stored = world.rows.get(id);
                        if (!stored) return { applied: false };
                        const value = stored.value as Record<string, unknown>;
                        for (const [field, expected] of Object.entries(where)) {
                            if (typeof expected === 'object' && expected && 'gt' in expected) {
                                if (!value[field]) return { applied: false };
                            } else if ((value[field] ?? null) !== expected) {
                                return { applied: false };
                            }
                        }
                        const data = { ...value, ...set };
                        write(id, data);
                        return { applied: true, data: structuredClone(data) };
                    }
                ),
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
            publish: guard('content.publish', (_collection: string, id: string) => {
                const entry = find(id);
                if (!entry) throw notFound();
                entry.status = 'published';
                entry.version = (entry.version ?? 1) + 1;
                return { item: item(entry), _rev: nextRevision() };
            }),
            getPublicUrl: guard('content.getPublicUrl', () => '/posts/entry-1'),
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
            warn: (message: string, data?: unknown) => {
                count('log.warn');
                world.logs.push({ level: 'warn', message, data });
            },
            error: (message: string, data?: unknown) => {
                count('log.error');
                world.logs.push({ level: 'error', message, data });
            }
        }
    };
    if (control.storage && control.storage !== 'updateIf')
        Object.assign(ctx.storage.articles, { updateIf: undefined });
    if (control.storage === 'legacy')
        Object.assign(ctx.storage.articles, { compareAndSet: undefined });
    return ctx as unknown as PluginContext;
}

const hook = plugin.hooks?.cron as unknown as {
    timeout: number;
    handler: (event: CronEvent, ctx: PluginContext) => Promise<void>;
};
const cron = hook.handler;

// A successful one-shot task disappears. A failed one keeps its queue slot,
// which another schedule of the same name can overwrite before the retry.
async function tick(world: World, name: string, control: Control = {}) {
    const data = world.scheduled.get(name);
    if (!data) throw new Error(`Missing task ${name}`);
    const calls = control.calls ?? [];
    try {
        await cron({ name, data, scheduledAt: new Date().toISOString() },
            makeContext(world, { ...control, calls }));
        world.scheduled.delete(name);
    } finally {
        expect(calls.length, calls.join(', ')).toBeLessThanOrEqual(10);
    }
}

function reconcileName(world: World) {
    const name = [...world.scheduled.keys()].find((key) => key.startsWith('reconcile_'));
    if (!name) throw new Error('Creator did not schedule reconciliation');
    return name;
}

function termsName(world: World) {
    return [...world.scheduled.keys()].find((name) => name.startsWith('terms_'))!;
}

async function drain(world: World, control: Control = {}) {
    for (let i = 0; world.scheduled.size && i < 20; i++) {
        await tick(world, [...world.scheduled.keys()][0]!, control);
    }
    expect(world.scheduled.size).toBe(0);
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
    let reached!: () => void;
    const paused = new Promise<void>((resolve) => {
        reached = resolve;
    });
    return { until, open, reached, paused };
}

const publishTask = {
    kind: 'publish',
    articleId: ARTICLE_ID,
    collection: 'posts',
    entryId: 'entry-1',
    requestedStatus: 'published'
} as const;

async function nextChange(world: World, version: number) {
    world.article = article({
        title: 'The next change',
        updated_at: '2026-12-05T08:00:00.000Z'
    });
    await runArticleTask(makeContext(world), ARTICLE_ID, null, true);
    expect(world.entries[0]).toMatchObject({
        version, data: { title: 'The next change' }
    });
    expect(row(world)).toMatchObject({ entryVersion: version, conflict: false });
}

const SECOND = 1000;
const MINUTE = 60 * SECOND;

beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    at(0);
});

afterEach(() => {
    vi.restoreAllMocks();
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
        expect(world.scheduled.get(termsName(world))).toMatchObject({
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
        expect(world.scheduled.get(termsName(world))).toMatchObject({
            requestedStatus: 'draft'
        });
    });

    it('allows only one recovery to search for the draft', async () => {
        const world = createWorld();
        await expect(run(world, 'draft', { dieAfter: 'content.create' })).rejects.toThrow();
        at(2 * MINUTE);
        const hold = gate();
        const recovery = run(world, null, {
            pauseBefore: { call: 'content.list', ...hold }
        });
        await hold.paused;
        const calls: string[] = [];
        await expect(run(world, 'published', { calls })).rejects.toMatchObject({
            name: 'ImportRetryError'
        });
        expect(calls).not.toContain('content.list');
        hold.open();
        await recovery;
        expect(live(world)).toHaveLength(1);
        expect(row(world)).toMatchObject({ entryId: 'entry-1', entryVersion: null });
    });

    it.each(['creator', 'recovery'])(
        'drains an empty recovery scan when %s finishes first',
        async (first) => {
            const world = createWorld();
            const late = gate();
            const calls: string[] = [];
            const creator = run(world, 'draft', {
                calls, pauseBefore: { call: 'content.create', ...late }
            });
            await late.paused;
            at(2 * MINUTE);
            const scan = gate();
            world.scheduled.set('recover', {
                kind: 'article', articleId: ARTICLE_ID, requestedStatus: 'draft'
            });
            const recovery = tick(world, 'recover', {
                pauseAfter: { call: 'content.list', ...scan }
            });
            await scan.paused;
            if (first === 'creator') {
                late.open();
                await creator;
                await expect(tick(world, reconcileName(world)))
                    .rejects.toMatchObject({ name: 'ImportRetryError' });
            }
            scan.open();
            await expect(recovery).rejects.toMatchObject({ name: 'ImportRetryError' });
            if (first === 'recovery') {
                late.open();
                await creator;
            }
            expect(calls.at(-1)).toBe('cron.schedule');
            expect(calls.length).toBeLessThanOrEqual(10);
            at(3 * MINUTE);
            await drain(world);
            expect(live(world)).toHaveLength(1);
            expect(trashed(world)).toHaveLength(1);
            expect(row(world)).toMatchObject({ entryId: live(world)[0]!.id, entryVersion: 1 });
        }
    );

    it('keeps the proof of a create that returns during recovery', async () => {
        const world = createWorld();
        const late = gate();
        const creator = run(world, 'published', {
            pauseAfter: { call: 'content.create', ...late }
        });
        await late.paused;
        at(2 * MINUTE);
        const scan = gate();
        const recovery = run(world, null, {
            pauseAfter: { call: 'content.list', ...scan }
        });
        await scan.paused;
        late.open();
        await creator;
        await expect(tick(world, reconcileName(world)))
            .rejects.toMatchObject({ name: 'ImportRetryError' });
        scan.open();
        await recovery;
        await drain(world);
        expect(live(world)).toHaveLength(1);
        expect(live(world)[0]?.status).toBe('published');
        expect(row(world)).toMatchObject({ entryId: 'entry-1', entryVersion: 2 });
        await nextChange(world, 3);
    });

    it.each([null, 'draft', 'published'] as const)(
        'reconciles after a publish ran without proof and a later request was %s',
        async (later) => {
            const world = createWorld();
            const late = gate();
            const creator = run(world, 'published', {
                pauseAfter: { call: 'content.create', ...late }
            });
            await late.paused;
            at(2 * MINUTE);
            await run(world, later);
            await drain(world);
            expect(live(world)[0]?.status).toBe('draft');
            late.open();
            await creator;
            await drain(world);
            expect(live(world)[0]?.status).toBe(later ?? 'published');
            expect(row(world)?.conflict).toBe(false);
        }
    );

    it.each(['held', 'lost restore'])(
        'retries the creator proof across a report lock (%s)',
        async (race) => {
            const world = createWorld();
            const late = gate();
            const creator = run(world, 'draft', {
                pauseAfter: { call: 'content.create', ...late }
            });
            await late.paused;
            at(2 * MINUTE);
            await run(world, null);
            const hold = gate();
            const report = () => runReportTask(makeContext(world, {
                pauseBefore: { call: 'http.fetch', ...hold }
            }), { kind: 'report', articleId: ARTICLE_ID, gone: false });
            const pending = race === 'held' ? report() : null;
            if (pending) await hold.paused;
            late.open();
            await creator;
            const restore = gate();
            const reconcile = tick(world, reconcileName(world), {
                pauseBefore: { call: 'storage.compareAndSet', ...restore }
            });
            let running = pending;
            if (!running) {
                await restore.paused;
                running = report();
                await hold.paused;
                restore.open();
            }
            await expect(reconcile).rejects.toMatchObject({ name: 'ImportRetryError' });
            hold.open();
            await running;
            await drain(world);
            expect(row(world)).toMatchObject({ entryId: 'entry-1', entryVersion: 1 });
            await nextChange(world, 2);
        }
    );

    it.each(['hash', 'version'] as const)(
        'leaves a recovered link alone after its %s changes',
        async (change) => {
            const world = createWorld();
            const hold = gate();
            const creator = run(world, 'draft', {
                pauseAfter: { call: 'content.create', ...hold }
            });
            await hold.paused;
            at(2 * MINUTE);
            await run(world, null);
            hold.open();
            await creator;
            const altered = change === 'hash'
                ? { contentHash: 'changed', entryVersion: null }
                : { entryVersion: 3 };
            Object.assign(row(world)!, altered);
            await tick(world, reconcileName(world));
            expect(row(world)).toMatchObject(altered);
            expect(live(world)).toHaveLength(1);
        }
    );

    it('lets a run that EmDash gave up on finish without a second entry (2026-12-02)', async () => {
        const world = createWorld();
        const late = gate();
        // EmDash logged this run as failed after create. It keeps running
        // and writes the link a few seconds later.
        const zombie = run(world, 'draft', {
            pauseAfter: { call: 'content.create', ...late }
        });
        await late.paused;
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
            pauseBefore: { call: 'content.create', ...hold }
        });
        await hold.paused;

        at(2 * SECOND);
        await expect(run(world, null)).rejects.toMatchObject({
            name: 'ImportRetryError'
        });

        hold.open();
        await first;

        expect(world.entries).toHaveLength(1);
        expect(row(world)).toMatchObject({ entryId: 'entry-1' });
        expect(world.scheduled.get(termsName(world))).toMatchObject({
            requestedStatus: 'published'
        });
    });

    it('keeps the entry that a later run linked when the first run finishes late', async () => {
        const world = createWorld();
        const late = gate();
        const zombie = run(world, 'draft', {
            pauseAfter: { call: 'content.create', ...late }
        });
        await late.paused;

        at(2 * MINUTE);
        await run(world, 'draft');
        expect(row(world)).toMatchObject({ entryId: 'entry-1' });

        late.open();
        await zombie;
        await drain(world);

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

    it.each([
        { pause: 'pauseBefore', storage: 'updateIf' },
        { pause: 'pauseAfter', storage: 'updateIf' },
        { pause: 'pauseBefore', storage: 'cas' },
        { pause: 'pauseAfter', storage: 'cas' }
    ] as const)('serializes a feed and a webhook $pause update with $storage', async ({
        pause, storage
    }) => {
        const world = createWorld();
        world.article = article({ images: [] });
        await run(world, 'draft', { storage });
        world.article = article({ updated_at: '2026-12-04T08:00:00.000Z' });
        const hold = gate();
        const calls: string[] = [];
        const first = runArticleTask(makeContext(world, {
            calls, storage, [pause]: { call: 'content.update', ...hold }
        }), ARTICLE_ID, null, true);
        await hold.paused;
        await expect(run(world, 'published', { storage })).rejects.toMatchObject({
            name: 'ImportRetryError'
        });
        expect(world.scheduled.has(`report_${ARTICLE_ID}_conflict`)).toBe(false);
        hold.open();
        await first;
        expect(calls.length).toBeLessThanOrEqual(10);
        await run(world, 'published', { storage });
        expect(world.entries[0]?.version).toBe(2);
        expect(row(world)).toMatchObject({ entryVersion: 2, conflict: false });
        expect(world.scheduled.get(`publish_${ARTICLE_ID}`)).toMatchObject({
            requestedStatus: 'published'
        });
        await nextChange(world, 3);
    });

    it.each([false, true])(
        'drains a blocked publish after a feed import changes categories %s',
        async (categoriesChanged) => {
            const world = createWorld();
            world.article = article({ categories: [] });
            await run(world, 'published');
            world.article = article({
                title: 'Feed edit', updated_at: '2026-12-04T08:00:00Z',
                ...(!categoriesChanged && { categories: [] })
            });
            const hold = gate();
            const feed = run(world, null, { pauseAfter: { call: 'content.update', ...hold } });
            await hold.paused;
            await expect(tick(world, `publish_${ARTICLE_ID}`))
                .rejects.toMatchObject({ name: 'ImportRetryError' });
            hold.open();
            await feed;
            if (categoriesChanged) await tick(world, termsName(world));
            await drain(world);
            expect(live(world)[0]).toMatchObject({
                status: 'published', version: 3, data: { title: 'Feed edit' }
            });
        }
    );

    it.each(['draft', 'published'] as const)(
        'honors the latest explicit %s when article retries run in reverse order',
        async (latest) => {
            const world = createWorld();
            world.article = article({ categories: [] });
            for (const [status, timestamp] of [
                [latest, T0 + SECOND],
                [latest === 'draft' ? 'published' : 'draft', T0]
            ] as const) {
                const body = new TextEncoder().encode(JSON.stringify({
                    event: 'article.published',
                    website_id: 'site',
                    article_id: ARTICLE_ID,
                    requested_status: status,
                    timestamp: new Date(timestamp).toISOString()
                }));
                await handleWebhook(makeContext(world), {
                    method: 'POST', body,
                    headers: { 'x-webhook-signature': await sign('arx_whsec_test', body) }
                });
            }
            expect(world.scheduled.size).toBe(2);
            await drain(world);
            expect(live(world)[0]?.status).toBe(latest);
        }
    );

    it.each(['first', 'last'])(
        'ignores stale terms and publish data when the old terms run %s',
        async (order) => {
            const world = createWorld();
            await run(world, 'published');
            const name = termsName(world);
            const old = world.scheduled.get(name)!;
            at(SECOND);
            world.article = article({
                title: 'Keep in draft', updated_at: '2026-12-04T08:00:00Z',
                categories: [{ id: '8', name: 'News', slug: 'news' }]
            });
            await run(world, 'draft');
            if (order === 'last') {
                world.scheduled.delete(name);
                world.scheduled.set(name, old);
            }
            await drain(world);
            expect([...world.terms]).toEqual(['news']);
            expect(row(world)?.categoryIds).toEqual(['8']);
            world.scheduled.set('late-publish', publishTask);
            await drain(world);
            expect(live(world)[0]?.status).toBe('draft');
        }
    );

    it('does not retry a refused publish on a later feed edit', async () => {
        const world = createWorld();
        await run(world, 'published');
        world.entries[0]!.scheduledAt = '2026-12-08T00:00:00Z';
        await drain(world);
        delete world.entries[0]!.scheduledAt;
        await nextChange(world, 2);
        await drain(world);
        expect(live(world)[0]?.status).toBe('draft');
    });

    it('keeps an explicit publish through a feed-only category change', async () => {
        const world = createWorld();
        await run(world, 'published');
        world.article = article({
            updated_at: '2026-12-04T08:00:00Z',
            categories: [{ id: '8', name: 'News', slug: 'news' }]
        });
        await run(world, null);
        await drain(world);
        expect(live(world)[0]?.status).toBe('published');
        expect([...world.terms]).toEqual(['news']);
    });

    it.each(['content.getVersioned', 'content.publish'])(
        'waits for publish paused after %s before importing',
        async (call) => {
            const world = createWorld();
            await run(world, 'published');
            const hold = gate();
            const first = runPublishTask(makeContext(world, {
                pauseAfter: { call, ...hold }, kvCredentials: true
            }), publishTask);
            await hold.paused;
            world.article = article({
                title: 'Import after publish', updated_at: '2026-12-04T08:00:00.000Z'
            });
            await expect(run(world, null)).rejects.toMatchObject({
                name: 'ImportRetryError'
            });
            hold.open();
            await first;
            await run(world, null);
            expect(row(world)).toMatchObject({ entryVersion: 3, conflict: false });
            expect(world.entries[0]).toMatchObject({ version: 3, status: 'published' });
            await nextChange(world, 4);
        }
    );

    it.each(['content.update', 'cron.schedule'])(
        'delays publish and reports during an import paused after %s',
        async (call) => {
            const world = createWorld();
            await run(world, 'published');
            world.article = article({
                ...(call === 'cron.schedule' ? { categories: [] } : { title: 'Body' }),
                updated_at: '2026-12-04T08:00:00.000Z'
            });
            const hold = gate();
            const first = run(world, null, { pauseAfter: { call, ...hold } });
            await hold.paused;
            await expect(runPublishTask(makeContext(world), publishTask))
                .rejects.toMatchObject({ name: 'ImportRetryError' });
            await expect(runReportTask(makeContext(world), {
                kind: 'report', articleId: ARTICLE_ID, gone: false
            })).rejects.toMatchObject({ name: 'ImportRetryError' });
            hold.open();
            await first;
            await runPublishTask(makeContext(world), publishTask);
            const version = call === 'cron.schedule' ? 2 : 3;
            expect(row(world)).toMatchObject({ entryVersion: version, conflict: false });
            await nextChange(world, version + 1);
        }
    );

    it('stops a stale version read before it can undo a newer import', async () => {
        const world = createWorld();
        await run(world, 'draft');
        world.article = article({ title: 'Older', updated_at: '2026-12-04T01:00:00Z' });
        const hold = gate();
        const old = runArticleTask(makeContext(world, {
            pauseAfter: { call: 'content.getVersioned', ...hold }
        }), ARTICLE_ID, null, true);
        await hold.paused;
        at(5 * MINUTE);
        world.article = article({ title: 'Newer', updated_at: '2026-12-04T02:00:00Z' });
        await run(world, null);
        hold.open();
        await expect(old).rejects.toMatchObject({ name: 'ImportRetryError' });
        expect(world.entries[0]).toMatchObject({ version: 2, data: { title: 'Newer' } });
        await nextChange(world, 3);
    });

    it('keeps a newer import when the older article fetch returns late', async () => {
        const world = createWorld();
        await run(world, 'draft');
        world.article = article({ title: 'Older', updated_at: '2026-12-04T01:00:00Z' });
        const hold = gate();
        const old = run(world, 'published', { pauseAfter: { call: 'http.fetch', ...hold } });
        await hold.paused;
        world.article = article({ title: 'Newer', updated_at: '2026-12-04T02:00:00Z' });
        await run(world, null);
        hold.open();
        await old;
        expect(world.entries[0]).toMatchObject({ version: 2, data: { title: 'Newer' } });
        expect(world.scheduled.get(`publish_${ARTICLE_ID}`)).toMatchObject({
            requestedStatus: 'published'
        });
        await nextChange(world, 3);
    });

    it('does not let a delayed skip replace an update after the lease expires', async () => {
        const world = createWorld();
        await run(world, 'draft');
        world.entries[0]!.scheduledAt = '2026-12-08T00:00:00Z';
        world.article = article({ title: 'Skipped', updated_at: '2026-12-04T01:00:00Z' });
        const hold = gate();
        const skip = run(world, null, { pauseAfter: { call: 'cron.schedule', ...hold } });
        await hold.paused;
        await expect(run(world, 'draft')).rejects.toMatchObject({ name: 'ImportRetryError' });
        at(5 * MINUTE);
        delete world.entries[0]!.scheduledAt;
        world.article = article({ title: 'Applied', updated_at: '2026-12-04T02:00:00Z' });
        await run(world, null);
        hold.open();
        await expect(skip).rejects.toMatchObject({ name: 'ImportRetryError' });
        expect(row(world)).toMatchObject({ entryVersion: 2, conflict: false });
        await nextChange(world, 3);
    });

    it('reclaims a crashed update without replacing the link', async () => {
        const world = createWorld();
        await run(world, 'draft');
        world.article = article({ title: 'New', updated_at: '2026-12-04T01:00:00Z' });
        await expect(runArticleTask(makeContext(world, {
            dieAfter: 'storage.updateIf'
        }), ARTICLE_ID, null, true)).rejects.toThrow();
        await expect(run(world, null)).rejects.toMatchObject({ name: 'ImportRetryError' });
        at(5 * MINUTE);
        await run(world, null);
        await nextChange(world, 3);
    });

    it('keeps the lock while a successful publish takes two minutes to return', async () => {
        const world = createWorld();
        await run(world, 'published');
        const hold = gate();
        const publish = runPublishTask(makeContext(world, {
            pauseAfter: { call: 'content.publish', ...hold }
        }), publishTask);
        await hold.paused;
        at(2 * MINUTE);
        await expect(run(world, null)).rejects.toMatchObject({ name: 'ImportRetryError' });
        hold.open();
        await publish;
        await nextChange(world, 3);
    });

    it('rejects a minute-old version read even while the lock is live', async () => {
        const world = createWorld();
        await run(world, 'draft');
        world.article = article({ title: 'Update', updated_at: '2026-12-04T08:00:00Z' });
        const hold = gate();
        const update = run(world, null, { pauseAfter: { call: 'content.getVersioned', ...hold } });
        await hold.paused;
        at(MINUTE);
        world.entries[0]!.version = 2;
        hold.open();
        await expect(update).rejects.toMatchObject({ name: 'ImportRetryError' });
        expect(world.entries[0]?.version).toBe(2);
    });

    it('saves the legacy publish version before a crash at PATCH', async () => {
        const world = createWorld();
        await run(world, 'published', { storage: 'legacy' });
        const hold = gate();
        const publish = runPublishTask(makeContext(world, {
            storage: 'legacy', kvCredentials: true,
            pauseBefore: { call: 'http.fetch', ...hold }, dieAfter: 'http.fetch'
        }), publishTask);
        await hold.paused;
        const saved = row(world)?.entryVersion;
        hold.open();
        await expect(publish).rejects.toThrow('The run ended');
        expect(saved).toBe(2);
        await nextChange(world, 3);
    });

    it.each(['delete', 'entry', 'collection', 'version'] as const)(
        'merges a delayed legacy report after a change to %s',
        async (change) => {
            const world = createWorld();
            await run(world, 'draft', { storage: 'legacy' });
            const hold = gate();
            const calls: string[] = [];
            const report = runReportTask(makeContext(world, {
                storage: 'legacy', calls, pauseBefore: { call: 'http.fetch', ...hold }
            }), { kind: 'report', articleId: ARTICLE_ID, gone: false });
            await hold.paused;
            if (change === 'delete') world.rows.delete(ARTICLE_ID);
            else if (change === 'version') {
                world.article = article({ title: 'New', updated_at: '2026-12-04T08:00:00Z' });
                await run(world, null, { storage: 'legacy' });
            } else {
                const replacement = change === 'entry' ? { entryId: 'other' } : { collection: 'pages' };
                Object.assign(row(world)!, replacement);
            }
            const latest = structuredClone(row(world));
            hold.open();
            await report;
            if (change === 'version') {
                expect(row(world)).toMatchObject({
                    entryVersion: 2, title: 'New', reported: { status: 'draft' },
                    activity: { kind: 'reported' }
                });
                await nextChange(world, 3);
            } else {
                expect(row(world)).toEqual(latest);
                expect(calls).not.toContain('storage.put');
            }
        }
    );

    it('keeps a legacy skipped publish from flagging a newer version', async () => {
        const world = createWorld();
        await run(world, 'published', { storage: 'legacy' });
        const hold = gate();
        const publish = runPublishTask(makeContext(world, {
            storage: 'legacy', pauseBefore: { call: 'content.getVersioned', ...hold }
        }), publishTask);
        await hold.paused;
        world.article = article({ title: 'New', updated_at: '2026-12-04T08:00:00Z' });
        await run(world, null, { storage: 'legacy' });
        hold.open();
        await publish;
        expect(row(world)).toMatchObject({ entryVersion: 2, conflict: false });
        await nextChange(world, 3);
    });

    it('does not rewrite an unchanged legacy report', async () => {
        const world = createWorld();
        await run(world, 'draft', { storage: 'legacy' });
        await drain(world, { storage: 'legacy' });
        const calls: string[] = [];
        await runReportTask(makeContext(world, { storage: 'legacy', calls }),
            { kind: 'report', articleId: ARTICLE_ID, gone: false });
        expect(calls).not.toContain('storage.put');
    });

    it('reads an existing link even without conditional storage or a link hint', async () => {
        const world = createWorld();
        await run(world, 'draft', { storage: 'legacy' });
        world.article = article({ title: 'New', updated_at: '2026-12-04T01:00:00Z' });
        await run(world, 'draft', { storage: 'legacy' });
        expect(world.entries).toHaveLength(1);
        expect(row(world)).toMatchObject({ entryVersion: 2 });
    });

    it('trashes the entry of a late run whose claim a later run cleared', async () => {
        const world = createWorld();
        const hold = gate();
        // The first run stalls before create and outlives its claim.
        const zombie = run(world, 'draft', {
            pauseBefore: { call: 'content.create', ...hold }
        });
        await hold.paused;

        at(2 * MINUTE);
        // No entry yet: the run clears the claim and asks for a retry.
        await expect(run(world, 'draft')).rejects.toMatchObject({
            name: 'ImportRetryError'
        });

        hold.open();
        await zombie;
        await drain(world);
        expect(live(world)).toHaveLength(0);

        at(3 * MINUTE);
        await run(world, 'draft');

        expect(live(world)).toHaveLength(1);
        expect(row(world)).toMatchObject({ entryId: live(world)[0]!.id });
    });

    it.each(['updateIf', 'cas', 'legacy'] as const)(
        'stops an explicit import after permanent deletion with %s storage',
        async (storage) => {
            const world = createWorld();
            await run(world, 'draft', { storage });
            await drain(world, { storage });
            world.article = article({ title: 'Update', updated_at: '2026-12-04T08:00:00Z' });
            const hold = gate();
            world.scheduled.set('import', {
                kind: 'article', articleId: ARTICLE_ID, requestedStatus: 'published'
            });
            const pending = tick(world, 'import', {
                storage, pauseBefore: { call: 'content.getVersioned', ...hold }
            });
            await hold.paused;
            const [entry] = world.entries.splice(0, 1);
            const afterDelete = plugin.hooks!['content:afterDelete'] as (
                event: { id: string; permanent: boolean }, ctx: PluginContext
            ) => Promise<void>;
            await afterDelete({ id: entry!.id, permanent: true }, makeContext(world, { storage }));
            hold.open();
            const result = await Promise.allSettled([pending]);
            await drain(world, { storage });
            expect(world.entries).toHaveLength(0);
            expect(row(world)).toBeUndefined();
            expect(result[0].status).toBe('fulfilled');
        }
    );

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
        { linked: false, kvCredentials: false, expected: 10 },
        { linked: true, kvCredentials: true, expected: 10 },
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
            'content.getVersioned', 'content.update',
            linked && !kvCredentials ? 'storage.updateIf' : 'storage.compareAndSet',
            'cron.schedule'
        ]);
        expect(world.entries[0]!.data.featured_image).toMatchObject(
            linked && !kvCredentials ? { provider: 'local' } : { src: FEATURED }
        );
        expect(row(world)?.entryVersion).toBe(2);
    });

    it('saves the publish version before a failed report and unlocks for retry', async () => {
        const world = createWorld();
        await run(world, 'published');
        const ctx = makeContext(world, { kvCredentials: true });
        vi.spyOn(ctx.http!, 'fetch').mockRejectedValueOnce(new Error('offline'));
        await expect(runPublishTask(ctx, publishTask)).rejects.toThrow();
        expect(row(world)).toMatchObject({ entryVersion: 2 });
        await runPublishTask(makeContext(world), publishTask);
        expect(world.entries[0]).toMatchObject({ status: 'published', version: 2 });
        await nextChange(world, 3);
    });

    it('queues the report without spending a bridge call on the skip warning', async () => {
        const world = createWorld();
        world.article = article({ images: [] });
        await run(world, 'draft');
        world.entries[0]!.version = 2;
        world.article = article({ updated_at: '2026-12-04T08:00:00.000Z' });
        const calls: string[] = [];
        await runArticleTask(makeContext(world, { calls }), ARTICLE_ID, null, true);
        expect(calls).toHaveLength(9);
        expect(row(world)).toMatchObject({ conflict: true, entryVersion: 1 });
        expect(world.entries[0]?.data.featured_image).toBeUndefined();
    });

    it('updates a linked entry without creating a second entry', async () => {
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
    it('gives a task 25 s, not the 5 s default (2026-12-09)', () => {
        expect(hook.timeout).toBe(25_000);
    });

    it('finishes a slow cover update without an eleventh bridge call', async () => {
        const world = createWorld();
        world.article = article({ images: [] });
        await run(world, 'draft');
        world.article = article({ updated_at: '2026-12-04T08:00:00.000Z' });
        const hold = gate();
        const calls: string[] = [];
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        try {
            const task = cron({
                name: `article_${ARTICLE_ID}`,
                data: { kind: 'article', articleId: ARTICLE_ID, linked: true },
                scheduledAt: new Date().toISOString()
            }, makeContext(world, {
                calls, pauseBefore: { call: 'media.upload', ...hold }
            }));
            await hold.paused;
            at(21 * SECOND);
            hold.open();
            await task;
            expect(calls).toHaveLength(10);
            expect(row(world)?.entryVersion).toBe(2);
            expect(warn).toHaveBeenCalledOnce();
        } finally {
            warn.mockRestore();
        }
    });

    it('logs a failed KV publish after call ten without exposing the error', async () => {
        const world = createWorld();
        world.article = article({ categories: [] });
        await run(world, 'published');
        const calls: string[] = [];
        const error = vi.spyOn(console, 'error').mockImplementation(() => {});
        await expect(tick(world, `publish_${ARTICLE_ID}`, {
            calls, kvCredentials: true, failAt: 'http.fetch'
        })).rejects.toThrow('Failure with private details');
        expect(calls).toHaveLength(10);
        expect(error).toHaveBeenCalledOnce();
        expect(JSON.stringify(error.mock.calls)).not.toContain('private details');
    });

    it('queues publish after term removal fails with two new categories', async () => {
        const world = createWorld();
        world.categoryTerms = { old: 'old' };
        world.terms.add('old');
        world.article = article({ categories: [
            { id: '7', name: 'Food', slug: 'food' },
            { id: '8', name: 'News', slug: 'news' }
        ] });
        await run(world, 'published');
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const calls: string[] = [];
        await tick(world, termsName(world), { calls, failAt: 'removeEntryTerms' });
        expect(calls).toContain('removeEntryTerms');
        expect(warn).toHaveBeenCalledOnce();
        expect(JSON.stringify(warn.mock.calls)).not.toContain('private details');
        await drain(world);
        expect(live(world)[0]?.status).toBe('published');
    });

    it('keeps a skipped cover update within budget when it loses the lock', async () => {
        const world = createWorld();
        world.article = article({ images: [] });
        await run(world, 'draft');
        world.entries[0]!.version = 2;
        world.article = article({ updated_at: '2026-12-04T08:00:00.000Z' });
        world.scheduled.set('import', { kind: 'article', articleId: ARTICLE_ID, linked: true });
        const hold = gate();
        const calls: string[] = [];
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const skip = tick(world, 'import', {
            calls, pauseAfter: { call: 'cron.schedule', ...hold }
        });
        await hold.paused;
        at(6 * MINUTE);
        await run(world, null);
        hold.open();
        await expect(skip).rejects.toMatchObject({ name: 'ImportRetryError' });
        expect(warn).toHaveBeenCalledWith(
            expect.any(String), expect.objectContaining({ code: 'IMPORT_RETRY' })
        );
    });

    it('logs only the task and HTTP status for an API failure', async () => {
        const world = createWorld();
        world.articleStatus = 500;
        const error = vi.spyOn(console, 'error').mockImplementation(() => {});
        world.scheduled.set('import', { kind: 'article', articleId: ARTICLE_ID });
        await expect(tick(world, 'import')).rejects.toThrow('failed with 500');
        expect(error).toHaveBeenCalledWith(expect.any(String), {
            task: 'article', status: 500, elapsedMs: 0
        });
    });
});
