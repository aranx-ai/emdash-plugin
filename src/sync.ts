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
    MAX_ENTRY_WRITES,
    readCategoryTerms,
    readFeedState,
    writeCategoryTerms,
    withActivity,
    writeFeedState,
    type ArticleClaim,
    type ArticleRecord,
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

export function isStaleClaim(claim: ArticleClaim, now = Date.now()): boolean {
    const at = Date.parse(claim.at);
    return !Number.isFinite(at) || now - at >= CLAIM_STALE_MS;
}

type ArticleStore = ReturnType<typeof articles>;

type Slot =
    /** This run wrote the claim. Only this run creates the entry. */
    | { kind: 'claimed'; revision: string }
    /** `revision` guards a write based on `record`, such as a skip. */
    | { kind: 'linked'; record: ArticleRecord; revision: string }
    /** Another run wrote the claim and has not linked an entry yet. */
    | { kind: 'claim'; claim: ArticleClaim; revision: string };

/**
 * Reads the article row, and claims it when it is empty. A run that
 * expects a link reads first. Other runs try the claim first, because a new
 * article needs it. 1 call, or 2 when the guess is wrong.
 */
async function openSlot(
    store: ArticleStore,
    articleId: string,
    claim: ArticleClaim,
    readFirst: boolean
): Promise<Slot> {
    if (!readFirst) {
        const revision = await store.claim(articleId, claim);
        if (revision !== null) return { kind: 'claimed', revision };
    }
    const row = await store.getVersioned(articleId);
    if (row?.record)
        return { kind: 'linked', record: row.record, revision: row.revision };
    if (row?.claim)
        return { kind: 'claim', claim: row.claim, revision: row.revision };
    if (row && !readFirst) {
        // Clear a malformed row. Retrying leaves the full budget for create.
        await store.release(articleId, row.revision);
    } else if (readFirst) {
        // No row, or a row that is neither a link nor a claim.
        const revision = await store.claim(
            articleId,
            claim,
            row?.revision ?? null
        );
        if (revision !== null) return { kind: 'claimed', revision };
    }
    throw new ImportRetryError(
        `Another run changed the record of article ${articleId}`
    );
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

/** The article is in the Aranx trash or deleted. Worst case: 5 calls. */
async function removeArticle(
    ctx: PluginContext,
    store: ArticleStore,
    articleId: string
): Promise<void> {
    const writer = ctx.content;
    const row = await store.getVersioned(articleId); // 1
    if (!row || !writer?.delete) return;
    if (row.record) {
        // Move the copy to the EmDash trash.
        await writer
            .delete(row.record.collection, row.record.entryId)
            .catch(ignoreNotFound); // 2
        await store.delete(articleId); // 3
        return;
    }
    if (row.claim && isStaleClaim(row.claim)) {
        const fields = await readFields(ctx, row.claim.collection); // 2
        const orphan = await findClaimedEntry(ctx, row.claim, fields); // 3
        if (orphan)
            await writer
                .delete(row.claim.collection, orphan.id)
                .catch(ignoreNotFound); // 4
    }
    // A live run that holds the claim trashes its entry when its link
    // write fails.
    await store.release(articleId, row.revision); // 5
}

/**
 * A run claimed the article and ended before it wrote the link record.
 * EmDash logged that run as failed, but it may have created the entry. Link
 * that entry instead of creating a second one. Without one, clear the claim
 * and fail, so the retry creates the entry. Worst case: 5 calls.
 */
async function recoverClaim(
    ctx: PluginContext,
    store: ArticleStore,
    article: AranxArticle,
    contentHash: string,
    slot: Extract<Slot, { kind: 'claim' }>,
    requestedStatus: RequestedStatus | null
): Promise<void> {
    const { claim, revision } = slot;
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
                activityAt: null,
                writes: []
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
    ctx.log.warn('Linked the entry of an Aranx import that failed', {
        articleId: article.id,
        entryId: orphan.id,
        claimedAt: claim.at
    }); // 5
    if (!current) {
        throw new ImportRetryError(
            `Linked entry ${orphan.id} to article ${article.id}. The retry checks the newer Aranx content.`
        );
    }
}

/**
 * This run created an entry, but its claim changed before the link write:
 * a later run took the article over. Keep the entry if that run linked it.
 * A recovering run cannot prove that the entry is its own and links it
 * without a version. This run created it, so it restores the version of
 * its create when the link still holds the same content. Otherwise move
 * the entry to the trash. 1 or 2 calls.
 */
async function dropLostEntry(
    ctx: PluginContext,
    store: ArticleStore,
    articleId: string,
    created: ArticleRecord
): Promise<void> {
    const row = await store.getVersioned(articleId); // 1
    const linked = row?.record;
    if (linked?.entryId === created.entryId) {
        if (
            linked.entryVersion === null &&
            created.entryVersion !== null &&
            linked.collection === created.collection &&
            linked.contentHash === created.contentHash
        ) {
            await store.link(
                articleId,
                {
                    ...linked,
                    entryVersion: created.entryVersion,
                    writes: created.writes
                },
                row!.revision
            ); // 2
        }
        return;
    }
    await ctx.content
        ?.delete?.(created.collection, created.entryId)
        .catch(ignoreNotFound); // 2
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
     * subrequests left. 2 calls.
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
    /** The row revision that `record` was read at. */
    revision: string,
    item: ContentItem,
    skip: Skip
): Promise<void> {
    ctx.log.warn(`Skipped Aranx ${skip.action} to keep the EmDash entry`, {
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
        await reportEntry(ctx, articleId, item, kept, CONFLICT_ERROR);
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
    }
    // A conditional write: another task may have written a newer entry
    // version since `record` was read, and this snapshot must not restore
    // the older one.
    const saved = await articles(ctx).link(
        articleId,
        withActivity(
            skip.action === 'update'
                ? {
                      ...kept,
                      aranxUpdatedAt: skip.aranxUpdatedAt,
                      contentHash: skip.contentHash
                  }
                : kept,
            { direction: 'in', kind: 'conflict', status: null, error: null }
        ),
        revision
    );
    // The retry compares against the newer link. A skipped publish needs no
    // retry: the task that wrote the newer link queued its own publish.
    if (!saved && skip.action === 'update')
        throw new ImportRetryError(
            `Another run changed the record of article ${articleId}`
        );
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
 * check and a lost claim uses two cleanup calls instead of scheduling.
 * A second config or slot call leaves no room for the two image calls.
 */
export async function runArticleTask(
    ctx: PluginContext,
    articleId: string,
    requestedStatus: RequestedStatus | null,
    linked = false
): Promise<void> {
    const config = await readConfig(ctx); // 1
    const article = await getArticle(ctx, apiConfig(config), articleId); // 2
    const store = articles(ctx);
    const writer = ctx.content;
    if (!writer?.create || !writer.update || !writer.delete) {
        throw new Error('The content:write capability is not granted');
    }

    if (!article) {
        await removeArticle(ctx, store, articleId); // 3 to 7
        return;
    }

    const featured = featuredImageOf(article);
    const contentHash = await hashArticle(article);
    const slot = await openSlot(
        store,
        articleId,
        {
            at: new Date().toISOString(),
            collection: config.collection,
            title: article.title,
            updatedAt: article.updatedAt,
            contentHash,
            featuredUrl: featured?.url ?? null
        },
        linked
    ); // 3
    if (slot.kind === 'claim') {
        if (!isStaleClaim(slot.claim)) {
            throw new ImportRetryError(
                `Another run is importing article ${articleId} since ${slot.claim.at}`
            );
        }
        await recoverClaim(
            ctx,
            store,
            article,
            contentHash,
            slot,
            requestedStatus
        ); // 4 to 8
        return;
    }
    const record = slot.kind === 'linked' ? slot.record : null;

    const categoryIds = article.categories.map((category) => category.id);
    if (record && record.aranxUpdatedAt === article.updatedAt) {
        // Nothing changed. A repeated `article.published` may still ask to publish.
        if (requestedStatus) {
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
                requestedStatus,
                termsOnly: true
            }); // 4
        } else if (requestedStatus) {
            await scheduleTask(ctx, {
                kind: 'publish',
                articleId,
                entryId: record.entryId,
                collection: record.collection,
                requestedStatus
            }); // 4
        }
        const baseline =
            record.adopted && writer.getVersioned
                ? await writer.getVersioned(record.collection, record.entryId)
                : null; // 5
        // Conditional: a publish may have saved a newer entry version since
        // this run read the link. The retry starts from the newer link.
        const saved = await store.link(
            articleId,
            {
                ...record,
                aranxUpdatedAt: article.updatedAt,
                contentHash,
                categoryIds,
                title: article.title,
                ...(record.adopted && {
                    entryVersion: initialVersion(baseline?.item),
                    featuredUrl: featured?.url ?? null,
                    adopted: false
                })
            },
            slot.kind === 'linked' ? slot.revision : ''
        ); // 5 or 6
        if (!saved)
            throw new ImportRetryError(
                `Another run changed the record of article ${articleId}`
            );
        return;
    }

    const collection = record?.collection ?? config.collection;
    let fields: FieldMap;
    let featuredImage = record?.featuredImage ?? null;
    try {
        fields = await readFields(ctx, collection); // 4
        if (fields.image && featured && featured.url !== record?.featuredUrl) {
            // KV credentials and a wrong link hint each cost one extra call.
            const canUpload =
                config.storage === 'settings' &&
                !!config.webhookSecret &&
                linked === !!record &&
                (!record || record.entryVersion !== null);
            featuredImage = await featuredImageValue(ctx, featured, canUpload); // 5, 6
        }
    } catch (error) {
        // No entry exists yet, so the retry may create it without waiting
        // for the claim to go stale.
        if (slot.kind === 'claimed')
            await store.release(articleId, slot.revision).catch(() => false);
        throw error;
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
        if (!current) return;
        // Scheduling does not advance the version. EmDash would publish
        // the Aranx write at the editor's scheduled time.
        if (
            !matchesWrite(record, current.item) ||
            current.item.scheduledAt != null
        ) {
            await skipConflict(ctx, articleId, record, slot.revision, current.item, {
                action: 'update',
                aranxUpdatedAt: article.updatedAt,
                contentHash
            }); // 8, 9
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
            if (errorCode(error) === 'NOT_FOUND') return;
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
            activityAt: null,
            writes: record?.writes ?? []
        },
        {
            direction: 'in',
            kind: record ? 'updated' : 'imported',
            status: null,
            error: null
        }
    );
    if (slot.kind === 'claimed') {
        if (!(await store.link(articleId, next, slot.revision))) {
            await dropLostEntry(ctx, store, articleId, next); // 9, 10
            return;
        }
    } else if (
        slot.kind === 'linked' &&
        !(await store.link(articleId, next, slot.revision))
    ) {
        // Another task wrote the link after this run read it, for example a
        // second import of the same article or a publish. If it advanced the
        // entry once from the same version, both writes reached the entry,
        // so the entry is one version further. Anything else retries, and
        // the retry checks the newer link.
        const row = await store.getVersioned(articleId); // 9
        const latest = row?.record;
        if (
            !row ||
            !latest ||
            latest.collection !== collection ||
            latest.entryId !== entryId ||
            entryVersion === null ||
            latest.entryVersion !== entryVersion ||
            !(await store.link(
                articleId,
                {
                    ...next,
                    entryVersion: entryVersion + 1,
                    reported: latest.reported,
                    // Only the first write is ours. Link order can differ
                    // from the order of the entry writes.
                    writes: [next.writes[0]!, ...latest.writes]
                        .sort((a, b) => b.at.localeCompare(a.at))
                        .slice(0, MAX_ENTRY_WRITES)
                },
                row.revision
            )) // 10
        )
            throw new ImportRetryError(
                `Another run changed the record of article ${articleId}`
            );
    } // 8 or 9

    const categoriesChanged = !sameIds(categoryIds, record?.categoryIds ?? []);
    await scheduleTask(
        ctx,
        categoriesChanged
            ? {
                  kind: 'terms',
                  articleId,
                  entryId,
                  collection,
                  categories: article.categories,
                  requestedStatus
              }
            : {
                  kind: 'publish',
                  articleId,
                  entryId,
                  collection,
                  requestedStatus
              }
    ); // 9 or 10
}

/**
 * Step 2. Assigns EmDash terms for the Aranx categories and removes terms
 * that came from Aranx but are no longer assigned. Terms that an editor
 * added stay. Worst case: 9 calls.
 */
export async function runTermsTask(
    ctx: PluginContext,
    task: Extract<Task, { kind: 'terms' }>
): Promise<void> {
    const taxonomies = ctx.taxonomies;
    try {
        if (
            !taxonomies?.createTerm ||
            !taxonomies.addEntryTerms ||
            !taxonomies.removeEntryTerms
        ) {
            throw new Error('The taxonomies:write capability is not granted');
        }
        const taxonomy = await readTaxonomy(ctx); // 1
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
    } catch (error) {
        // Categories are optional. A site without the taxonomy still gets the post.
        ctx.log.warn('Could not assign Aranx categories', {
            articleId: task.articleId,
            error: error instanceof Error ? error.message : String(error)
        });
    }
    if (task.termsOnly && !task.requestedStatus) return;
    await scheduleTask(ctx, {
        kind: 'publish',
        articleId: task.articleId,
        entryId: task.entryId,
        collection: task.collection,
        requestedStatus: task.requestedStatus
    }); // 10
}

/**
 * Step 3. Publishes when Aranx asks, or when the entry is live and has new
 * changes. A `draft` request never takes a live entry down. Then reports the
 * state. Worst case: 10 calls.
 */
export async function runPublishTask(
    ctx: PluginContext,
    task: Extract<Task, { kind: 'publish' }>
): Promise<void> {
    const publisher = ctx.content;
    if (!publisher?.getVersioned || !publisher.publish) {
        throw new Error('The content:publish capability is not granted');
    }
    const versioned = await publisher.getVersioned(
        task.collection,
        task.entryId
    ); // 1
    if (!versioned) {
        await reportEntry(ctx, task.articleId, null);
        return;
    }
    const store = articles(ctx);
    const row = await store.getVersioned(task.articleId); // 2
    const record = row?.record;
    if (
        !row ||
        !record ||
        record.entryId !== task.entryId ||
        record.collection !== task.collection
    ) return;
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
        skipConflict(ctx, task.articleId, record, row.revision, item, {
            action: 'publish',
            requested: task.requestedStatus !== null
        }); // 3 to 8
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
            ).item; // 3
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
            }); // 4
            publishError = toPublishError(reason);
        }
        if (typeof publishError !== 'string') {
            // Publish advances the version even when the report is unchanged.
            // Its readback can already include another save. Trust one step only.
            record.entryVersion = publishedVersion;
            await store.put(task.articleId, record); // 4
        }
    }
    await reportEntry(ctx, task.articleId, item, record, publishError); // 5 to 10
}

/** Reports the entry state after an editor changes it. Worst case: 8 calls. */
export async function runReportTask(
    ctx: PluginContext,
    task: Extract<Task, { kind: 'report' }>
): Promise<void> {
    if (task.gone) {
        await reportEntry(ctx, task.articleId, null);
        return;
    }
    const record = await articles(ctx).get(task.articleId); // 1
    if (!record) return;
    // A delayed conflict report must not reach a replacement entry or
    // repeat a conflict that a later write resolved.
    if (
        task.conflictEntryId &&
        (!record.conflict || record.entryId !== task.conflictEntryId)
    )
        return;
    const item =
        (await ctx.content?.get(record.collection, record.entryId)) ?? null; // 2
    await reportEntry(ctx, task.articleId, item, record);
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
 * case: 7 calls.
 */
async function reportEntry(
    ctx: PluginContext,
    articleId: string,
    item: ContentItem | null,
    knownRecord?: ArticleRecord,
    rejection?: string | null
): Promise<void> {
    const store = articles(ctx);
    const config = await readConfig(ctx); // 1
    const record = knownRecord ?? (await store.get(articleId)); // 2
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
    // The PATCH can take seconds. Another task may have written a new entry
    // version meanwhile, so merge the report into the current row instead of
    // writing back the copy read before the PATCH. A lost race throws, and
    // the retry reports again.
    const row = await store.getVersioned(articleId); // 5
    const latest = row?.record;
    if (!latest || latest.entryId !== record.entryId) return;
    const saved = await store.link(
        articleId,
        withActivity(
            {
                ...latest,
                reported: state,
                // A skipped publish reports with a flagged copy. Keep the
                // flag if the link still points at the same entry version.
                conflict:
                    latest.conflict ||
                    (record.conflict &&
                        latest.entryVersion === record.entryVersion)
            },
            {
                direction: 'out',
                kind:
                    rejection === CONFLICT_ERROR
                        ? 'conflict'
                        : refused
                          ? 'refused'
                          : 'reported',
                status: state.status,
                error: refused ? state.publishError : null
            }
        ),
        row.revision
    ); // 6
    if (!saved)
        throw new Error(
            `The record of article ${articleId} changed during the report`
        );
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
