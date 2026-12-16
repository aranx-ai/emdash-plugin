import type { PluginContext } from 'emdash/plugin';
import {
    AranxApiError,
    getArticle,
    getFeedPage,
    reportArticle,
    type AranxArticle,
    type AranxCategory,
    type AranxImage,
    type FeedItem,
    type FeedPage,
    type ArticleReport,
    type ArticleStatus
} from './aranx-api';
import { apiConfig, readConfig, readTaxonomy } from './config';
import {
    bodyImageSources,
    toPortableText,
    type ImageSize
} from './portable-text';
import {
    articles,
    readCategoryTerms,
    readFeedState,
    writeCategoryTerms,
    withActivity,
    writeFeedState,
    type ArticleClaim,
    type ArticleRecord,
    type LockedLink,
    type PublishRequest,
    type VersionedArticle,
    type ReportedState
} from './store';
import { scheduleTask, type RequestedStatus, type Task } from './tasks';

/**
 * Integration contract: docs/.mintlify/skills/aranx-api-integration/SKILL.md
 * in the Aranx repository. Each function below stays within the sandbox
 * budget of 10 subrequests. The comments count the worst case.
 */

type ContentItem = NonNullable<
    Awaited<ReturnType<NonNullable<PluginContext['content']>['get']>>
>;
type CollectionSchema = NonNullable<
    Awaited<ReturnType<NonNullable<PluginContext['schema']>['getCollection']>>
>;

/** A feed page costs 4 calls plus one per article to import, and 2 to finish. */
const FEED_PAGE_SIZE = 3;
/** New terms per article import. Later imports create the rest. */
const MAX_NEW_TERMS = 2;

function errorCode(error: unknown): string | null {
    return typeof error === 'object' &&
        error !== null &&
        'code' in error &&
        typeof error.code === 'string'
        ? error.code
        : null;
}

interface FieldMap {
    title: string;
    body: string;
    excerpt: string | null;
    image: string | null;
    seo: boolean;
}

/** Fits the article to the collection's own fields. */
export function mapFields(schema: CollectionSchema): FieldMap {
    const fields = schema.fields;
    const byType = (type: string) =>
        fields.filter((field) => field.type === type);
    const named = (slugs: string[], types: string[]) =>
        slugs
            .map((slug) =>
                fields.find(
                    (field) => field.slug === slug && types.includes(field.type)
                )
            )
            .find(Boolean)?.slug ?? null;

    const title = schema.titleField ?? named(['title', 'name'], ['string']);
    const body =
        named(['content', 'body'], ['portableText']) ??
        byType('portableText')[0]?.slug;
    if (!title || !body) {
        throw new Error(
            `Collection "${schema.slug}" needs a string title field and a Portable Text field`
        );
    }
    return {
        title,
        body,
        excerpt: named(
            ['excerpt', 'summary', 'description'],
            ['text', 'string']
        ),
        image:
            named(
                ['featured_image', 'featuredImage', 'image', 'cover'],
                ['image']
            ) ??
            byType('image')[0]?.slug ??
            null,
        seo: schema.hasSeo
    };
}

/** The featured image is the item of `images` whose URL is not in the body. */
export function featuredImageOf(article: AranxArticle): AranxImage | null {
    const inBody = bodyImageSources(article.content);
    return article.images.find((image) => !inBody.has(image.url)) ?? null;
}

const IMAGE_TYPES: Record<string, string> = {
    webp: 'image/webp',
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    gif: 'image/gif',
    avif: 'image/avif'
};

function imageDimensions(image: AranxImage) {
    return image.width && image.height
        ? { width: image.width, height: image.height }
        : {};
}

/**
 * Copies the image to the EmDash media library (2 calls). Falls back to the
 * Aranx CDN URL, which is public and permanent.
 */
async function featuredImageValue(
    ctx: PluginContext,
    image: AranxImage,
    canUpload: boolean
): Promise<Record<string, unknown>> {
    const alt = image.alt ? { alt: image.alt } : {};
    const external = {
        id: '',
        src: image.url,
        ...alt,
        ...imageDimensions(image)
    };
    if (!canUpload || !ctx.media?.upload || !ctx.http) return external;
    try {
        const response = await ctx.http.fetch(image.url);
        if (!response.ok) return external;
        const filename = decodeURIComponent(
            new URL(image.url).pathname.split('/').pop() || 'image'
        );
        const extension = filename.split('.').pop()?.toLowerCase() ?? '';
        const mimeType =
            response.headers.get('content-type')?.split(';')[0].trim() ||
            IMAGE_TYPES[extension] ||
            '';
        if (!mimeType.startsWith('image/')) return external;
        const uploaded = await ctx.media.upload(
            filename,
            mimeType,
            await response.arrayBuffer()
        );
        return {
            id: uploaded.mediaId,
            provider: 'local',
            mimeType,
            filename,
            meta: { storageKey: uploaded.storageKey },
            ...alt,
            ...imageDimensions(image)
        };
    } catch {
        return external;
    }
}

/**
 * SHA-256 of the article fields that the entry write uses. Aranx also
 * changes `updated_at` for fields the entry does not hold, such as the
 * status this plugin reports.
 */
export async function hashArticle(article: AranxArticle): Promise<string> {
    const fields = JSON.stringify([
        article.title,
        article.metaDescription,
        article.content,
        article.images
    ]);
    const digest = await crypto.subtle.digest(
        'SHA-256',
        new TextEncoder().encode(fields)
    );
    return Array.from(new Uint8Array(digest), (byte) =>
        byte.toString(16).padStart(2, '0')
    ).join('');
}

function sameIds(a: string[], b: string[]): boolean {
    return a.length === b.length && a.every((id, index) => id === b[index]);
}

/**
 * EmDash stops waiting for the cron hook after its timeout (25 s, see
 * plugin.ts) and logs it as failed, but the hook keeps running until the
 * host's cron event ends. A claim older than this belongs to a run that
 * EmDash gave up on.
 */
export const CLAIM_STALE_MS = 60_000;
/** Give a stalled write time to return its version before taking the lock. */
const LOCK_STALE_MS = 5 * 60_000;
/** The newest entries that the recovery search reads. Each one has its body. */
const RECOVERY_SCAN = 10;
/** The host stamps `createdAt` with its own clock, not the plugin clock. */
const CLOCK_SLACK_MS = 60_000;

/**
 * The task fails on purpose: another run holds the article, or this run
 * cleared the claim of a run that died. EmDash retries the task after 1
 * minute with the same data, so the requested status is kept.
 */
export class ImportRetryError extends Error {
    readonly code = 'IMPORT_RETRY';
    constructor(message: string) {
        super(message);
        this.name = 'ImportRetryError';
    }
}

export function isStaleClaim(
    claim: { at: string },
    now = Date.now(),
    lease = CLAIM_STALE_MS
): boolean {
    const at = Date.parse(claim.at);
    return !Number.isFinite(at) || now - at >= lease;
}

type ArticleStore = ReturnType<typeof articles>;

type Slot =
    | { kind: 'claimed'; revision: string }
    | ({ kind: 'linked'; singleCall: boolean } & LockedLink)
    | { kind: 'claim'; claim: ArticleClaim; revision: string };

function hasLiveLock(row: VersionedArticle): boolean {
    return !!row.lock && !isStaleClaim(row.lock, Date.now(), LOCK_STALE_MS);
}

function busy(articleId: string): ImportRetryError {
    return new ImportRetryError(`Another run holds article ${articleId}`);
}

async function lockRow(
    store: ArticleStore,
    articleId: string,
    row: VersionedArticle
): Promise<LockedLink & { guard: string }> {
    if (hasLiveLock(row)) throw busy(articleId);
    if (!row.record) throw busy(articleId);
    const at = new Date().toISOString();
    const guard = await store.claim(articleId, row.record, row.revision);
    if (guard === null) throw busy(articleId);
    return { at, record: row.record, guard };
}

// Claim the recovery before looking for a draft. Keep the original time
// for the search, even if a recovery itself needs to be retried.
async function claimRecovery(
    store: ArticleStore,
    articleId: string,
    claim: ArticleClaim,
    revision: string,
    deleting = false
): Promise<string> {
    if (!isStaleClaim(claim.recovery ?? claim)) throw busy(articleId);
    const guard = await store.claim(
        articleId,
        {
            ...claim,
            recovery: {
                at: new Date().toISOString(),
                creatorRevision: deleting
                    ? null
                    : (claim.recovery?.creatorRevision ?? revision)
            }
        },
        revision
    );
    if (guard === null) throw busy(articleId);
    return guard;
}

function sameEntry(a: ArticleRecord, b: Pick<ArticleRecord, 'entryId' | 'collection'>) {
    return a.entryId === b.entryId && a.collection === b.collection;
}

function latestRequest(current?: PublishRequest, incoming?: PublishRequest) {
    return incoming && (!current || incoming.at >= current.at) ? incoming : current;
}

function pendingStatus(
    request: PublishRequest | undefined,
    legacy: RequestedStatus | null = null
): RequestedStatus | null {
    if (!request) return legacy;
    return request.handled ? null : request.status;
}

const MISSING_ENTRY = Symbol('missing entry');

// Never release a successor's lock. Even a failed PATCH must save a
// successful publish, and a no-op or missing entry must release the lock.
async function withLink<T>(
    store: ArticleStore,
    articleId: string,
    link: LockedLink,
    run: (record: ArticleRecord) => Promise<T>
): Promise<T> {
    if (!store.conditional) {
        const { aranxUpdatedAt, request } = link.record;
        const result = await run(link.record);
        if (link.record.aranxUpdatedAt !== aranxUpdatedAt || link.record.request !== request)
            await store.link(articleId, link.record, link.guard);
        return result;
    }
    let result: T | undefined;
    try {
        result = await run(link.record);
        return result;
    } finally {
        if (!(await store.link(articleId, link.record, link.guard))) {
            // afterDelete removed the link. Retrying would recreate the entry.
            if (result !== MISSING_ENTRY) throw busy(articleId);
            const current = (await store.getVersioned(articleId))?.record;
            if (current && sameEntry(current, link.record)) throw busy(articleId);
        }
    }
}

// Without conditional storage there is no lock to release. PATCH can take
// seconds, so only merge this run's changes into a fresh matching link.
async function withReport(
    store: ArticleStore,
    articleId: string,
    link: LockedLink,
    run: (record: ArticleRecord) => Promise<void>
): Promise<void> {
    if (store.conditional) return withLink(store, articleId, link, run);
    const { record } = link;
    const before = { ...record };
    await run(record);
    const activityChanged = record.activity !== before.activity;
    const newConflict = !before.conflict && record.conflict;
    const handled = record.request !== before.request;
    if (!activityChanged && !newConflict && !handled) return;
    const latest = (await store.getVersioned(articleId))?.record;
    if (!latest || !sameEntry(latest, record)) return;
    const sameRequest = latest.request?.at === before.request?.at &&
        latest.request?.status === before.request?.status;
    const flag = newConflict && latest.entryVersion === record.entryVersion;
    if (!activityChanged && !flag && !(handled && sameRequest)) return;
    if (handled && sameRequest) latest.request = record.request;
    if (flag) latest.conflict = true;
    if (record.reported !== before.reported) latest.reported = record.reported;
    if (activityChanged) {
        latest.activity = record.activity;
        latest.activityAt = record.activityAt;
    }
    await store.link(articleId, latest, link.guard);
}

/**
 * The common create and update paths take one call. A wrong hint or an
 * expired lock takes up to three. With KV credentials, always read first
 * to cap this step at two. Never guess "new" without conditional storage.
 */
async function openSlot(
    store: ArticleStore,
    articleId: string,
    claim: ArticleClaim,
    linked: boolean,
    oneConfigCall: boolean
): Promise<Slot> {
    const tryCreate = !linked && oneConfigCall && store.conditional;
    if (tryCreate) {
        const revision = await store.claim(articleId, claim);
        if (revision !== null) return { kind: 'claimed', revision };
    } else if (linked && oneConfigCall && store.atomic) {
        const link = await store.lock(articleId);
        if (link) return { kind: 'linked', ...link, singleCall: true };
    }
    const row = await store.getVersioned(articleId);
    if (row?.record) {
        const link = await lockRow(store, articleId, row);
        return { kind: 'linked', ...link, singleCall: false };
    }
    if (row?.claim) {
        const revision = await claimRecovery(store, articleId, row.claim, row.revision);
        return { kind: 'claim', claim: row.claim, revision };
    }
    if (tryCreate) {
        if (row) await store.release(articleId, row.revision);
    } else {
        const revision = await store.claim(articleId, claim, row?.revision ?? null);
        if (revision !== null) return { kind: 'claimed', revision };
    }
    throw busy(articleId);
}

async function readFields(
    ctx: PluginContext,
    collection: string
): Promise<FieldMap> {
    if (!ctx.schema)
        throw new Error('The schema:read capability is not granted');
    const schema = await ctx.schema.getCollection(collection);
    if (!schema) throw new Error(`Collection "${collection}" does not exist`);
    return mapFields(schema);
}

/**
 * The entry that the claiming run created: the newest draft with the
 * claimed title, created after the claim. The search reads drafts only. A
 * new entry is a draft, and scheduled posts can have a `createdAt` in the
 * future: Clem Around The Corner has 156 of them, so the 10 newest entries
 * of all statuses never held the new one (2026-12-09). 1 call.
 */
async function findClaimedEntry(
    ctx: PluginContext,
    claim: ArticleClaim,
    fields: FieldMap
): Promise<ContentItem | null> {
    if (!ctx.content) return null;
    const page = await ctx.content.list(claim.collection, {
        limit: RECOVERY_SCAN,
        where: { status: 'draft' },
        orderBy: { createdAt: 'desc' }
    });
    const after = Date.parse(claim.at) - CLOCK_SLACK_MS;
    return (
        page.items.find(
            (item) =>
                item.data[fields.title] === claim.title &&
                Date.parse(item.createdAt) >= after
        ) ?? null
    );
}

function ignoreNotFound(error: unknown): void {
    if (errorCode(error) !== 'NOT_FOUND') throw error;
}

/** The article is in the Aranx trash or deleted. Worst case: 6 calls. */
async function removeArticle(
    ctx: PluginContext,
    store: ArticleStore,
    articleId: string
): Promise<void> {
    const writer = ctx.content;
    const row = await store.getVersioned(articleId); // 1
    if (!row || !writer?.delete) return;
    if (row.record) {
        const link = await lockRow(store, articleId, row);
        await writer
            .delete(link.record.collection, link.record.entryId)
            .catch(ignoreNotFound);
        if (!(await store.release(articleId, link.guard))) throw busy(articleId);
        return;
    }
    let revision = row.revision;
    if (row.claim) {
        revision = await claimRecovery(store, articleId, row.claim, revision, true);
        const fields = await readFields(ctx, row.claim.collection); // 3
        const orphan = await findClaimedEntry(ctx, row.claim, fields); // 4
        if (orphan)
            await writer
                .delete(row.claim.collection, orphan.id)
                .catch(ignoreNotFound); // 5
    }
    if (!(await store.release(articleId, revision))) throw busy(articleId);
}

/**
 * A run claimed the article and ended before it wrote the link record.
 * EmDash logged that run as failed, but it may have created the entry. Link
 * that entry instead of creating a second one. Without one, clear the claim
 * and fail, so the retry creates the entry. Worst case: 4 calls.
 */
async function recoverClaim(
    ctx: PluginContext,
    store: ArticleStore,
    article: AranxArticle,
    contentHash: string,
    slot: Extract<Slot, { kind: 'claim' }>,
    taxonomy: string,
    incoming?: PublishRequest
): Promise<void> {
    const { claim, revision } = slot;
    const request = latestRequest(claim.request, incoming);
    const requestedStatus = pendingStatus(request);
    const fields = await readFields(ctx, claim.collection); // 1
    const orphan = await findClaimedEntry(ctx, claim, fields); // 2
    if (!orphan) {
        await store.release(article.id, revision); // 3
        throw new ImportRetryError(
            `The run that claimed article ${article.id} at ${claim.at} created no entry. The retry creates it.`
        );
    }

    // Only the original, untouched draft can stand in for the lost create result.
    const current = contentHash === claim.contentHash;
    const image = fields.image ? orphan.data[fields.image] : null;
    const featuredImage =
        typeof image === 'object' && image !== null && !Array.isArray(image)
            ? (image as Record<string, unknown>)
            : null;
    const categoryIds = article.categories.map((category) => category.id);
    const linked = await store.link(
        article.id,
        withActivity(
            {
                entryId: orphan.id,
                request,
                // The plugin cannot prove that a same-title draft is the one
                // it created, so a recovered link gets no write permission,
                // like a link from before 0.2.5.
                entryVersion: null,
                collection: claim.collection,
                aranxUpdatedAt: current ? article.updatedAt : claim.updatedAt,
                categoryIds,
                featuredUrl: featuredImage ? claim.featuredUrl : null,
                featuredImage,
                reported: null,
                contentHash: claim.contentHash || null,
                adopted: false,
                conflict: false,
                title: claim.title,
                activity: null,
                activityAt: null
            },
            { direction: 'in', kind: 'imported', status: null, error: null }
        ),
        revision
    ); // 3
    if (!linked) {
        throw new ImportRetryError(
            `Another run changed the record of article ${article.id}`
        );
    }
    await scheduleTask(
        ctx,
        categoryIds.length > 0
            ? {
                  kind: 'terms',
                  articleId: article.id,
                  entryId: orphan.id,
                  collection: claim.collection,
                  categories: article.categories,
                  updatedAt: article.updatedAt,
                  taxonomy,
                  requestedStatus
              }
            : {
                  kind: 'publish',
                  articleId: article.id,
                  entryId: orphan.id,
                  collection: claim.collection,
                  requestedStatus
              }
    ); // 4
    if (!current) {
        throw new ImportRetryError(
            `Linked entry ${orphan.id} to article ${article.id}. The retry checks the newer Aranx content.`
        );
    }
    console.warn('Linked the entry of an Aranx import that failed', {
        articleId: article.id,
        entryId: orphan.id
    });
}

/**
 * A late creator lost its conditional link write. Retry with its original
 * proof until recovery and any report have released the row. At most 3 calls.
 */
export async function runReconcileTask(
    ctx: PluginContext,
    task: Extract<Task, { kind: 'reconcile' }>
): Promise<void> {
    const { articleId, collection, entryId } = task;
    const store = articles(ctx);
    const row = await store.getVersioned(articleId);
    const recovery = row?.claim?.recovery;
    if (recovery?.creatorRevision === task.creatorRevision) {
        if (isStaleClaim(recovery)) {
            // Restart an interrupted search before deciding whether to trash.
            await scheduleTask(ctx, {
                kind: 'article', articleId, requestedStatus: task.requestedStatus,
                requestedAt: task.requestedAt
            });
        }
        throw busy(articleId);
    }
    const record = row?.record;
    if (!record || !sameEntry(record, task)) {
        if (!ctx.content?.delete)
            throw new Error('The content:write capability is not granted');
        await ctx.content.delete(collection, entryId).catch(ignoreNotFound);
        return;
    }
    if (
        record.entryVersion !== null ||
        task.entryVersion === null ||
        record.contentHash !== task.contentHash
    ) return;
    if (hasLiveLock(row)) throw busy(articleId);

    // A publish blocked by the missing version can now try the normal
    // entry and schedule checks. A newer draft request still takes priority.
    const request = record.request ?? (
        task.requestedStatus && task.requestedAt !== undefined
            ? { status: task.requestedStatus, at: task.requestedAt }
            : undefined
    );
    if (record.conflict && request?.status === 'published') request.handled = false;
    const requestedStatus = pendingStatus(request);
    if (requestedStatus) {
        await scheduleTask(ctx, {
            kind: 'publish', articleId, collection, entryId, requestedStatus
        });
    }
    const saved = await store.link(articleId, {
        ...record, entryVersion: task.entryVersion, request, conflict: false
    }, row.revision);
    if (!saved) throw busy(articleId);
}

// Only explicit conversion links and recovered creates can establish a
// baseline without a write. Version 1 has never been saved since creation.
function initialVersion(item: ContentItem | undefined): number | null {
    return item?.version === 1 && !item.draftRevisionId ? 1 : null;
}

function matchesWrite(
    record: ArticleRecord,
    item: ContentItem
): item is ContentItem & { version: number } {
    return (
        record.entryId === item.id &&
        record.entryVersion !== null &&
        record.entryVersion === item.version
    );
}

/** Sent as `publish_error`, so the Aranx article page says why nothing changed. */
export const CONFLICT_ERROR =
    'Aranx did not update or publish this entry: it may have been edited or scheduled in EmDash since Aranx last wrote it. Aranx kept the EmDash version.';

type Skip =
    /**
     * An Aranx change the entry did not take. The record stores the Aranx
     * version as seen, so a later `updated_at` bump with the same content
     * (such as the conflict report itself) does not repeat the skip and
     * report. The report runs as its own task: the article task has no
     * subrequests left. 1 call.
     */
    | { action: 'update'; aranxUpdatedAt: string; contentHash: string }
    /**
     * A publish the entry did not take. Aranx hears about it only when it
     * asked for the publish. Up to 6 calls.
     */
    | { action: 'publish'; requested: boolean };

async function skipConflict(
    ctx: PluginContext,
    articleId: string,
    record: ArticleRecord,
    item: ContentItem,
    skip: Skip
): Promise<void> {
    const log = skip.action === 'update' ? console : ctx.log;
    log.warn(`Skipped Aranx ${skip.action} to keep the EmDash entry`, {
        articleId,
        entryId: record.entryId,
        expectedVersion: record.entryVersion,
        currentVersion: item.version
    });
    // The conflict flag means the entry does not hold the Aranx content. A
    // publish blocked only by a schedule leaves the applied content, so a
    // retry after the editor cancels the schedule can still publish it.
    const kept = {
        ...record,
        conflict:
            skip.action === 'update' ||
            record.conflict ||
            !matchesWrite(record, item)
    };
    if (skip.action === 'publish' && skip.requested) {
        record.conflict = kept.conflict;
        await reportEntry(ctx, articleId, item, record, CONFLICT_ERROR);
        return;
    }
    if (skip.action === 'update') {
        // Queue first: a failed queue retries the task before the record
        // marks this Aranx version as seen.
        await scheduleTask(ctx, {
            kind: 'report',
            articleId,
            gone: false,
            conflictEntryId: record.entryId
        });
        kept.aranxUpdatedAt = skip.aranxUpdatedAt;
        kept.contentHash = skip.contentHash;
    }
    Object.assign(record, withActivity(kept, {
        direction: 'in', kind: 'conflict', status: null, error: null
    }));
}

/**
 * Step 1. Saves the article as an EmDash entry. New entries are drafts.
 *
 * A retry, a second task for the same article, or a run that EmDash gave up
 * on must not create a second entry. So the run claims the `articles` row
 * before it creates the entry (a conditional write that succeeds only when
 * the row is absent), and replaces the claim with the link record only if
 * the claim is unchanged. A run that finds a live claim fails and EmDash
 * retries it. A run that finds a stale claim links the entry that the dead
 * run created. At most 10 calls: config, fetch, slot, schema, two image
 * calls, version check, write, store, schedule. A create skips the version
 * check. A lost claim queues reconciliation instead of the next step.
 * A second config or slot call leaves no room for the two image calls.
 */
export async function runArticleTask(
    ctx: PluginContext,
    articleId: string,
    requestedStatus: RequestedStatus | null,
    linked = false,
    requestedAt = Date.now()
): Promise<void> {
    const incoming = requestedStatus ? { status: requestedStatus, at: requestedAt } : undefined;
    const config = await readConfig(ctx); // 1
    const article = await getArticle(ctx, apiConfig(config), articleId); // 2
    const store = articles(ctx);
    if (!article) {
        if (!ctx.content?.delete)
            throw new Error('The content:write capability is not granted');
        await removeArticle(ctx, store, articleId); // up to 9
        return;
    }

    if (article.id !== articleId)
        throw new Error('Aranx returned a different article');
    const featured = featuredImageOf(article);
    const contentHash = await hashArticle(article);
    const oneConfigCall = config.storage === 'settings' && !!config.webhookSecret;
    const slot = await openSlot(
        store,
        articleId,
        {
            at: new Date().toISOString(),
            request: incoming,
            collection: config.collection,
            title: article.title,
            updatedAt: article.updatedAt,
            contentHash,
            featuredUrl: featured?.url ?? null
        },
        linked,
        oneConfigCall
    ); // 3 to 5
    if (slot.kind === 'claim') {
        await recoverClaim(
            ctx,
            store,
            article,
            contentHash,
            slot,
            config.taxonomy,
            incoming
        ); // up to 9
        return;
    }
    const save = () =>
        saveArticle(ctx, article, incoming, slot, {
            taxonomy: config.taxonomy,
            contentHash,
            featured,
            collection: config.collection,
            uploadFits:
                oneConfigCall && (slot.kind === 'linked' ? slot.singleCall : !linked)
        });
    const next =
        slot.kind === 'linked'
            ? await withLink(store, articleId, slot, save)
            : await save();
    if (!next || next === MISSING_ENTRY) return;
    if (
        slot.kind === 'claimed' &&
        !(await store.link(articleId, next.record, slot.revision))
    ) {
        const { collection, entryId, entryVersion, request } = next.record;
        await scheduleTask(ctx, {
            kind: 'reconcile', articleId, creatorRevision: slot.revision,
            collection, entryId, entryVersion, contentHash,
            requestedStatus: pendingStatus(request),
            requestedAt: request?.at
        });
        return;
    }
    await scheduleTask(ctx, next.task);
}

async function saveArticle(
    ctx: PluginContext,
    article: AranxArticle,
    incoming: PublishRequest | undefined,
    slot: Exclude<Slot, { kind: 'claim' }>,
    options: {
        taxonomy: string;
        contentHash: string;
        featured: AranxImage | null;
        collection: string;
        uploadFits: boolean;
    }
): Promise<{ record: ArticleRecord; task: Task } | typeof MISSING_ENTRY | undefined> {
    const { contentHash, featured, uploadFits } = options;
    const record = slot.kind === 'linked' ? slot.record : null;
    const request = latestRequest(record?.request, incoming);
    const requestedStatus = pendingStatus(request);
    const articleId = article.id;
    const writer = ctx.content;
    if (!writer?.create || !writer.update)
        throw new Error('The content:write capability is not granted');
    const categoryIds = article.categories.map((category) => category.id);
    if (
        record &&
        (record.aranxUpdatedAt === article.updatedAt ||
            Date.parse(record.aranxUpdatedAt) > Date.parse(article.updatedAt))
    ) {
        // The fetch predates the lock. A newer import may have finished
        // since then. Keep a repeated publish request without reverting it.
        if (incoming && request === incoming) {
            record.request = request;
            await scheduleTask(ctx, {
                kind: 'publish',
                articleId,
                entryId: record.entryId,
                collection: record.collection,
                requestedStatus
            });
        }
        return;
    }

    if (
        record &&
        (record.contentHash === contentHash ||
            (record.adopted && !record.contentHash))
    ) {
        // Only fields that the entry does not hold changed, for example the
        // status that this plugin reported. An adopted entry keeps its own
        // content until the article changes in Aranx.
        // Queue first: a failed save repeats the import, and a saved record
        // without its task would skip it.
        if (!record.adopted && !sameIds(categoryIds, record.categoryIds)) {
            await scheduleTask(ctx, {
                kind: 'terms',
                articleId,
                entryId: record.entryId,
                collection: record.collection,
                categories: article.categories,
                taxonomy: options.taxonomy,
                updatedAt: article.updatedAt,
                requestedStatus,
                termsOnly: true
            }); // up to 6
        } else if (requestedStatus) {
            await scheduleTask(ctx, {
                kind: 'publish',
                articleId,
                entryId: record.entryId,
                collection: record.collection,
                requestedStatus
            }); // up to 6
        }
        const baseline =
            record.adopted && writer.getVersioned
                ? await writer.getVersioned(record.collection, record.entryId)
                : null; // up to 7
        Object.assign(record, {
            request,
            aranxUpdatedAt: article.updatedAt,
            contentHash,
            categoryIds,
            title: article.title,
            ...(record.adopted && {
                entryVersion: initialVersion(baseline?.item),
                featuredUrl: featured?.url ?? null,
                adopted: false
            })
        });
        return;
    }

    const collection = record?.collection ?? options.collection;
    const fields = await readFields(ctx, collection).catch(async (error) => {
        if (slot.kind === 'claimed')
            await articles(ctx).release(articleId, slot.revision).catch(() => false);
        throw error;
    });
    let featuredImage = record?.featuredImage ?? null;
    if (fields.image && featured && featured.url !== record?.featuredUrl) {
        featuredImage = await featuredImageValue(
            ctx, featured, uploadFits && (!record || record.entryVersion !== null)
        );
    }

    const imageSizes = new Map<string, ImageSize>(
        article.images.map((image) => [image.url, image])
    );
    const data: Record<string, unknown> = {
        [fields.title]: article.title,
        [fields.body]: toPortableText(article.content, imageSizes)
    };
    if (fields.excerpt) data[fields.excerpt] = article.metaDescription ?? '';
    if (fields.image && featuredImage && featured)
        data[fields.image] = featuredImage;
    // EmDash 1.4 accepts `seo` on create only. The sandbox update path
    // rejects it as an unknown field, so updates keep the first SEO values.
    if (fields.seo && !record) {
        data.seo = {
            title: article.metaTitle,
            description: article.metaDescription,
            image: featured?.url ?? null
        };
    }

    let entryId: string;
    let entryVersion: number | null;
    if (record) {
        // The sandbox update has no _rev precondition. Do the check after
        // image I/O, immediately before the write, to minimize the race.
        if (!writer.getVersioned)
            throw new Error('The content:publish capability is not granted');
        const current = await writer.getVersioned(collection, record.entryId); // 7
        if (!current) return MISSING_ENTRY;
        // A suspended version read may have outlived this run's lease.
        if (slot.kind === 'linked' && isStaleClaim(slot)) throw busy(articleId);
        // Scheduling does not advance the version. EmDash would publish
        // the Aranx write at the editor's scheduled time.
        if (
            !matchesWrite(record, current.item) ||
            current.item.scheduledAt != null
        ) {
            await skipConflict(ctx, articleId, record, current.item, {
                action: 'update',
                aranxUpdatedAt: article.updatedAt,
                contentHash
            }); // 8
            if (request) record.request = { ...request, handled: true };
            return;
        }
        try {
            entryId = (await writer.update(collection, record.entryId, data))
                .id; // 8
            // Cloudflare 1.6 contentUpdate drops the version and revision
            // IDs. updateDraftAware increments version once. Never adopt a
            // later read here: it could already include an editor's save.
            entryVersion = current.item.version + 1;
        } catch (error) {
            // An editor moved the entry to the trash. Keep it there.
            if (errorCode(error) === 'NOT_FOUND') return MISSING_ENTRY;
            throw error;
        }
    } else {
        const created = await writer.create(collection, data); // 7
        entryId = created.id;
        // EmDash inserts version 1. A higher readback includes another save.
        entryVersion = initialVersion(created);
    }

    const next = withActivity(
        {
            entryId,
            entryVersion,
            request,
            collection,
            aranxUpdatedAt: article.updatedAt,
            categoryIds,
            featuredUrl: featured?.url ?? null,
            featuredImage: featured ? featuredImage : null,
            reported: record?.reported ?? null,
            contentHash,
            adopted: false,
            conflict: false,
            title: article.title,
            activity: null,
            activityAt: null
        },
        {
            direction: 'in',
            kind: record ? 'updated' : 'imported',
            status: null,
            error: null
        }
    );
    const categoriesChanged = !sameIds(categoryIds, record?.categoryIds ?? []);
    if (record) Object.assign(record, next);
    const target = { articleId, entryId, collection, requestedStatus };
    return {
        record: next,
        task: categoriesChanged
            ? {
                  ...target, kind: 'terms', categories: article.categories,
                  taxonomy: options.taxonomy, updatedAt: article.updatedAt
              }
            : { ...target, kind: 'publish' }
    };
}

/**
 * Step 2. Assigns EmDash terms for the Aranx categories and removes terms
 * that came from Aranx but are no longer assigned. Terms that an editor
 * added stay. Worst case: 10 calls.
 */
export async function runTermsTask(
    ctx: PluginContext,
    task: Extract<Task, { kind: 'terms' }>
): Promise<void> {
    const row = await articles(ctx).getVersioned(task.articleId); // 1
    const record = row?.record;
    if (!record || !sameEntry(record, task)) return;
    if (hasLiveLock(row)) throw busy(task.articleId);
    if (!sameIds(record.categoryIds, task.categories.map(({ id }) => id))) return;
    const requestedStatus = pendingStatus(record.request, task.requestedStatus);
    // A pre-upgrade task needs a settings read. Give a two-term create its
    // own tick under the new name so both membership writes still fit.
    const taxonomy = task.taxonomy ?? await readTaxonomy(ctx);
    if (!task.taxonomy && task.categories.length > 1) {
        await scheduleTask(ctx, {
            ...task, taxonomy, updatedAt: record.aranxUpdatedAt || new Date().toISOString()
        });
        return;
    }
    const taxonomies = ctx.taxonomies;
    try {
        if (
            !taxonomies?.createTerm ||
            !taxonomies.addEntryTerms ||
            !taxonomies.removeEntryTerms
        ) {
            throw new Error('The taxonomies:write capability is not granted');
        }
        const map = await readCategoryTerms(ctx); // 2
        const missing = task.categories.filter((category) => !map[category.id]);
        let changed = false;
        if (missing.length > 0) {
            const terms = await taxonomies.getTerms(taxonomy); // 3
            const bySlug = new Map(terms.map((term) => [term.slug, term.id]));
            let created = 0;
            for (const category of missing) {
                const existing = category.slug
                    ? bySlug.get(category.slug)
                    : undefined;
                if (existing) {
                    map[category.id] = existing;
                } else if (created < MAX_NEW_TERMS) {
                    const term = await taxonomies.createTerm(taxonomy, {
                        label: category.name,
                        ...(category.slug ? { slug: category.slug } : {})
                    }); // 4, 5
                    map[category.id] = term.id;
                    created++;
                } else {
                    continue;
                }
                changed = true;
            }
            if (changed) await writeCategoryTerms(ctx, map); // 6
        }

        const wanted = new Set(
            task.categories.flatMap(
                (category: AranxCategory) => map[category.id] ?? []
            )
        );
        const managed = new Set(Object.values(map));
        const current = await taxonomies.getEntryTerms(
            task.collection,
            task.entryId,
            { taxonomy }
        ); // 7
        const currentIds = new Set(current.map((term) => term.id));
        const add = [...wanted].filter((id) => !currentIds.has(id));
        const remove = [...currentIds].filter(
            (id) => managed.has(id) && !wanted.has(id)
        );
        if (add.length > 0)
            await taxonomies.addEntryTerms(
                task.collection,
                task.entryId,
                taxonomy,
                add
            ); // 8
        if (remove.length > 0) {
            await taxonomies.removeEntryTerms(
                task.collection,
                task.entryId,
                taxonomy,
                remove
            ); // 9
        }
    } catch {
        // Categories are optional. A site without the taxonomy still gets the post.
        console.warn('Could not assign Aranx categories', {
            articleId: task.articleId
        });
    }
    if (task.termsOnly && !requestedStatus) return;
    await scheduleTask(ctx, {
        kind: 'publish',
        articleId: task.articleId,
        entryId: task.entryId,
        collection: task.collection,
        requestedStatus
    }); // 10
}

/**
 * Step 3. Publishes when Aranx asks, or when the entry is live and has new
 * changes. A `draft` request never takes a live entry down. Then reports the
 * state. At most 10 calls: read, lock, version check, publish, persist
 * version or log refusal, config (up to two), public URL, PATCH, unlock.
 */
export async function runPublishTask(
    ctx: PluginContext,
    task: Extract<Task, { kind: 'publish' }>
): Promise<void> {
    const store = articles(ctx);
    const row = await store.getVersioned(task.articleId);
    if (!row?.record) return;
    const link = await lockRow(store, task.articleId, row);
    await withReport(store, task.articleId, link, async (record) => {
        if (!sameEntry(record, task)) return;
        // A feed step can replace a queued publish, or an old step can run
        // after a newer draft. Only pre-upgrade links rely on task data.
        const { request } = record;
        const requestedStatus = pendingStatus(request, task.requestedStatus);
        await publishEntry(ctx, { ...task, requestedStatus }, link);
        if (request && requestedStatus) record.request = { ...request, handled: true };
    });
}

async function publishEntry(
    ctx: PluginContext,
    task: Extract<Task, { kind: 'publish' }>,
    link: LockedLink & { guard: string }
): Promise<void> {
    const { record } = link;
    const publisher = ctx.content;
    if (!publisher?.getVersioned || !publisher.publish)
        throw new Error('The content:publish capability is not granted');
    const versioned = await publisher.getVersioned(task.collection, task.entryId);
    if (!versioned) {
        await reportEntry(ctx, task.articleId, null, record);
        return;
    }
    if (isStaleClaim(link)) throw busy(task.articleId);
    let item = versioned.item;
    const live = item.status === 'published';
    const hasChanges =
        !live ||
        (item.draftRevisionId != null &&
            item.draftRevisionId !== item.liveRevisionId);
    const shouldPublish =
        (task.requestedStatus === 'published' || live) && hasChanges;
    // A request from Aranx clears an earlier refusal. A feed import keeps a
    // policy refusal, but this task runs after a write that resolved any
    // conflict, so it clears the conflict reason.
    let publishError: string | null | undefined =
        task.requestedStatus ||
        (!record.conflict && record.reported?.publishError === CONFLICT_ERROR)
            ? null
            : undefined;
    // Keep the EmDash version when an editor saved or scheduled the entry
    // (scheduling does not advance the version), and keep telling Aranx
    // about an earlier skip until the plugin writes the entry again.
    const keep = () =>
        skipConflict(ctx, task.articleId, record, item, {
            action: 'publish',
            requested: task.requestedStatus !== null
        }); // 4 to 8
    // While a conflict lasts the entry holds the editor's content, not the
    // Aranx version, so nothing publishes it on Aranx's behalf.
    if (record.conflict && (shouldPublish || task.requestedStatus !== null)) {
        await keep();
        return;
    }
    if (shouldPublish) {
        if (!matchesWrite(record, item) || item.scheduledAt != null) {
            await keep();
            return;
        }
        const publishedVersion = item.version + 1;
        try {
            item = (
                await publisher.publish(task.collection, task.entryId, {
                    _rev: versioned._rev
                })
            ).item; // 4
        } catch (error) {
            // A site plugin refused the publish through `content:beforePublish`,
            // for example because the entry has no category. A retry gets the
            // same answer, so report the unchanged entry and the reason, and
            // end the task.
            if (errorCode(error) !== 'PUBLISH_REJECTED') throw error;
            const reason = error instanceof Error ? error.message : String(error);
            ctx.log.warn('The site refused to publish the Aranx article', {
                articleId: task.articleId,
                reason
            }); // 5
            publishError = toPublishError(reason);
        }
        if (typeof publishError !== 'string') {
            // Publish advances the version even when the report is unchanged.
            // Its readback can already include another save. Trust one step only.
            record.entryVersion = publishedVersion;
            // Keep the lock, but persist the version before a slow or failed PATCH.
            const store = articles(ctx);
            if (store.conditional) {
                const guard = await store.claim(task.articleId, record, link.guard);
                if (guard === null) throw busy(task.articleId);
                link.guard = guard;
            } else {
                await store.link(task.articleId, record, link.guard);
            }
        }
    }
    await reportEntry(ctx, task.articleId, item, record, publishError); // up to 9
}

/** Reports the entry state after an editor changes it. Worst case: 8 calls. */
export async function runReportTask(
    ctx: PluginContext,
    task: Extract<Task, { kind: 'report' }>
): Promise<void> {
    const store = articles(ctx);
    const row = await store.getVersioned(task.articleId);
    if (!row?.record) {
        if (task.gone && !row) await reportEntry(ctx, task.articleId, null);
        return;
    }
    if (task.gone) return; // A new link replaced the deleted entry.
    const link = await lockRow(store, task.articleId, row);
    await withReport(store, task.articleId, link, async (record) => {
        if (
            task.conflictEntryId &&
            (!record.conflict || record.entryId !== task.conflictEntryId)
        )
            return;
        const item =
            (await ctx.content?.get(record.collection, record.entryId)) ?? null;
        await reportEntry(ctx, task.articleId, item, record);
    });
}

const MAX_PUBLISH_ERROR_LENGTH = 1000;
const FALLBACK_PUBLISH_ERROR = 'The site refused to publish this entry.';

/** Fits a refusal reason to the Aranx `publish_error` limit of 1 to 1000 characters. */
export function toPublishError(reason: string): string {
    const trimmed = reason.trim().slice(0, MAX_PUBLISH_ERROR_LENGTH).trim();
    return trimmed || FALLBACK_PUBLISH_ERROR;
}

function toIso(value: string | null | undefined): string | undefined {
    if (!value) return undefined;
    const time = Date.parse(value);
    return Number.isNaN(time) ? undefined : new Date(time).toISOString();
}

/** Maps an EmDash entry state to the Aranx article status. */
export function buildReport(
    ctx: PluginContext,
    item: ContentItem | null,
    publicUrl: string | null,
    previous: ReportedState | null
): { report: ArticleReport; state: ReportedState } {
    const url =
        publicUrl && publicUrl.startsWith('/') ? ctx.url(publicUrl) : publicUrl;
    let status: ArticleStatus = 'unpublished';
    if (item?.status === 'published') status = 'published';
    else if (item?.status === 'scheduled') status = 'scheduled';
    else if (item?.status === 'draft') status = 'draft';

    const report: ArticleReport = { status };
    const scheduledAt =
        status === 'scheduled' ? (toIso(item?.scheduledAt) ?? null) : null;
    if (status === 'published') {
        if (url) report.url = url;
        const publishedAt = toIso(item?.publishedAt);
        if (previous?.status !== 'published' && publishedAt)
            report.published_at = publishedAt;
    } else if (previous?.url) {
        report.url = null;
    }
    if (status === 'scheduled') {
        if (scheduledAt) report.scheduled_at = scheduledAt;
        else report.status = 'draft';
    }
    return {
        report,
        state: {
            status: report.status,
            url:
                report.url === undefined ? (previous?.url ?? null) : report.url,
            scheduledAt,
            publishError: null
        }
    };
}

/**
 * Sends `PATCH /articles/{id}` when the state differs from the last report,
 * and after every refusal. `rejection` is the refusal reason of a publish
 * task, `null` to clear an earlier one, or `undefined` to keep it. Worst
 * case: 4 calls. The caller saves the result while releasing the lock.
 */
async function reportEntry(
    ctx: PluginContext,
    articleId: string,
    item: ContentItem | null,
    record?: ArticleRecord,
    rejection?: string | null
): Promise<void> {
    const config = await readConfig(ctx); // 1 or 2
    // An ordinary report while a conflict lasts would clear the reason in
    // Aranx, which clears it itself on a published or scheduled status.
    if (rejection === undefined && record?.conflict) rejection = CONFLICT_ERROR;
    const publicUrl =
        item?.status === 'published' && record && ctx.content?.getPublicUrl
            ? await ctx.content.getPublicUrl(record.collection, record.entryId) // 3
            : null;
    const { report, state } = buildReport(
        ctx,
        item,
        publicUrl,
        record?.reported ?? null
    );
    const previous = record?.reported;
    const previousError = previous?.publishError ?? null;
    // Aranx clears the error itself on a `published` or `scheduled` report.
    const clearedByStatus =
        report.status === 'published' || report.status === 'scheduled';
    state.publishError =
        typeof rejection === 'string'
            ? rejection
            : rejection === null || clearedByStatus
              ? null
              : previousError;
    // A refusal is always sent with its reason. Aranx may have cleared the
    // error since the last report, so the stored reason proves nothing.
    const refused = typeof rejection === 'string';
    if (
        refused ||
        (state.publishError !== previousError &&
            (state.publishError !== null || !clearedByStatus))
    ) {
        report.publish_error = state.publishError;
    }
    if (
        !refused &&
        previous &&
        previous.status === state.status &&
        previous.url === state.url &&
        previous.scheduledAt === state.scheduledAt &&
        previousError === state.publishError
    ) {
        return;
    }
    try {
        await reportArticle(ctx, apiConfig(config), articleId, report); // 4
    } catch (error) {
        // 404: the article is in the Aranx trash. The next event removes the copy.
        if (error instanceof AranxApiError && error.status === 404) return;
        throw error;
    }
    if (!record) return;
    Object.assign(record, withActivity({ ...record, reported: state }, {
        direction: 'out',
        kind: rejection === CONFLICT_ERROR
            ? 'conflict'
            : refused ? 'refused' : 'reported',
        status: state.status,
        error: refused ? state.publishError : null
    }));
}

/** Aranx refused the API key: revoked, or replaced by another connection. */
export function isAuthError(status: number): boolean {
    return status === 401 || status === 403;
}

export interface FeedResult {
    scheduled: number;
    hasMore: boolean;
}

/**
 * Reads one page of the change feed and queues an import for each new,
 * changed, or trashed article. Stores the cursor after the page, so a crash
 * repeats a page and never skips one. Worst case: 9 calls.
 */
/** A new article from before the conversion. It was never on the site. */
function createdBefore(item: FeedItem, importAfter: string | null): boolean {
    if (!importAfter || !item.createdAt) return false;
    return Date.parse(item.createdAt) < Date.parse(importAfter);
}

export async function runFeedTask(ctx: PluginContext): Promise<FeedResult> {
    const config = await readConfig(ctx); // 1
    if (!config.apiKey) return { scheduled: 0, hasMore: false };
    const state = await readFeedState(ctx); // 2
    let page: FeedPage;
    try {
        page = await getFeedPage(
            ctx,
            apiConfig(config),
            state.cursor,
            FEED_PAGE_SIZE
        ); // 3
    } catch (error) {
        // The admin page shows the error. Aranx refuses a revoked key the
        // same way on every retry, so that one ends the run.
        const status = error instanceof AranxApiError ? error.status : 0;
        await writeFeedState(ctx, {
            ...state,
            error: {
                message: error instanceof Error ? error.message : String(error),
                status,
                at: new Date().toISOString()
            }
        }); // 4
        if (isAuthError(status)) return { scheduled: 0, hasMore: false };
        throw error;
    }
    const stored = await articles(ctx).getMany(
        page.items.map((item) => item.id)
    ); // 4

    let scheduled = 0;
    for (const item of page.items) {
        const record = stored.get(item.id);
        const needsImport = item.deleted
            ? Boolean(record)
            : record
              ? Date.parse(record.aranxUpdatedAt) < Date.parse(item.updatedAt)
              : !createdBefore(item, state.importAfter);
        if (!needsImport) continue;
        // The feed never publishes: no requested status.
        await scheduleTask(ctx, {
            kind: 'article',
            articleId: item.id,
            requestedStatus: null,
            ...(record && { linked: true })
        }); // 5 to 7
        scheduled++;
    }

    await writeFeedState(ctx, {
        ...state,
        cursor: page.nextCursor ?? state.cursor,
        lastRunAt: new Date().toISOString(),
        error: null
    }); // 8
    // Without a new position, the next request would repeat this page.
    const hasMore = page.hasMore && Boolean(page.nextCursor);
    if (hasMore) await scheduleTask(ctx, { kind: 'feed' }); // 9
    return { scheduled, hasMore };
}
