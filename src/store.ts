import type { PluginContext } from 'emdash/plugin';
import type { RequestedStatus } from './tasks';

/**
 * Plugin state. The `articles` storage collection links each Aranx article
 * ID to its EmDash entry. KV holds the change feed position, the category
 * map, the website ID, the state of the connection to Aranx, and, on a site
 * without `EMDASH_ENCRYPTION_KEY`, the API key and webhook secret.
 */

export interface ReportedState {
    status: string;
    url: string | null;
    scheduledAt: string | null;
    /** The `publish_error` that Aranx holds. Older records lack it. */
    publishError: string | null;
}

/**
 * The last sync step for an article, for the activity list on the admin
 * page. `in`: the plugin imported or skipped an Aranx change.
 * `out`: the plugin reported the entry state to Aranx.
 */
export interface Activity {
    direction: 'in' | 'out';
    kind: 'imported' | 'updated' | 'conflict' | 'reported' | 'refused';
    /** The status sent to Aranx, for `reported` and `refused`. */
    status: string | null;
    /** The refusal reason, for `refused`. */
    error: string | null;
}

export interface PublishRequest {
    at: number;
    status: RequestedStatus;
    /** Keep the choice after handling it so an older retry cannot undo it. */
    handled?: boolean;
}

function readRequest(value: unknown): PublishRequest | undefined {
    if (!isRecord(value) || typeof value.at !== 'number' ||
        (value.status !== 'published' && value.status !== 'draft')) return;
    return { at: value.at, status: value.status, handled: value.handled === true };
}

export interface ArticleRecord {
    request?: PublishRequest;
    entryId: string;
    collection: string;
    aranxUpdatedAt: string;
    /** EmDash version after our last write. Missing on pre-0.2.5 links. */
    entryVersion: number | null;
    /** Aranx IDs of the categories assigned at the last sync. */
    categoryIds: string[];
    featuredUrl: string | null;
    featuredImage: Record<string, unknown> | null;
    reported: ReportedState | null;
    /** SHA-256 of the Aranx fields written to the entry. Older records lack it. */
    contentHash: string | null;
    /**
     * The entry existed before the plugin, for example a post migrated from
     * WordPress, and a conversion script linked it. The first import records
     * the content hash and leaves the entry as it is.
     */
    adopted: boolean;
    /**
     * The plugin skipped an Aranx change to keep the EmDash version. Aranx
     * keeps hearing about it until the plugin writes the entry again.
     */
    conflict: boolean;
    /** The Aranx title at the last import. Older records lack it. */
    title: string | null;
    activity: Activity | null;
    /** ISO time of `activity`. Indexed, so the admin page sorts by it. */
    activityAt: string | null;
}

export interface FeedState {
    cursor: string | null;
    lastRunAt: string | null;
    /**
     * Set by a conversion script, never by the plugin. The feed does not
     * import a new article created before this time: it predates the
     * plugin and was never on the site.
     */
    importAfter: string | null;
    /** The error of the last feed run, cleared by the next good run. */
    error: FeedError | null;
}

export interface FeedError {
    message: string;
    /** HTTP status from Aranx, 0 without an answer. */
    status: number;
    at: string;
}

/** The last signed webhook from Aranx. */
export interface WebhookEvent {
    event: string;
    at: string;
}

const FEED_KEY = 'feed';
const CATEGORY_TERMS_KEY = 'categoryTerms';
const WEBSITE_ID_KEY = 'websiteId';
const CONNECT_KEY = 'connect';
const CREDENTIALS_KEY = 'credentials';
const LAST_WEBHOOK_KEY = 'lastWebhook';

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringOrNull(value: unknown): string | null {
    return typeof value === 'string' ? value : null;
}

const ACTIVITY_KINDS = new Set([
    'imported',
    'updated',
    'conflict',
    'reported',
    'refused'
]);

function toActivity(value: unknown): Activity | null {
    if (
        !isRecord(value) ||
        (value.direction !== 'in' && value.direction !== 'out') ||
        typeof value.kind !== 'string' ||
        !ACTIVITY_KINDS.has(value.kind)
    )
        return null;
    return {
        direction: value.direction,
        kind: value.kind as Activity['kind'],
        status: stringOrNull(value.status),
        error: stringOrNull(value.error)
    };
}

function toReported(value: unknown): ReportedState | null {
    if (!isRecord(value) || typeof value.status !== 'string') return null;
    return {
        status: value.status,
        url: stringOrNull(value.url),
        scheduledAt: stringOrNull(value.scheduledAt),
        publishError: stringOrNull(value.publishError)
    };
}

export function toArticleRecord(value: unknown): ArticleRecord | null {
    if (!isRecord(value)) return null;
    if (
        typeof value.entryId !== 'string' ||
        typeof value.collection !== 'string'
    )
        return null;
    return {
        request: readRequest(value.request),
        entryId: value.entryId,
        collection: value.collection,
        entryVersion:
            typeof value.entryVersion === 'number' &&
            Number.isSafeInteger(value.entryVersion) &&
            value.entryVersion > 0
                ? value.entryVersion
                : null,
        aranxUpdatedAt: stringOrNull(value.aranxUpdatedAt) ?? '',
        categoryIds: Array.isArray(value.categoryIds)
            ? value.categoryIds.filter(
                  (id): id is string => typeof id === 'string'
              )
            : [],
        featuredUrl: stringOrNull(value.featuredUrl),
        featuredImage: isRecord(value.featuredImage)
            ? value.featuredImage
            : null,
        reported: toReported(value.reported),
        contentHash: stringOrNull(value.contentHash),
        adopted: value.adopted === true,
        conflict: value.conflict === true,
        title: stringOrNull(value.title),
        activity: toActivity(value.activity),
        activityAt: stringOrNull(value.activityAt)
    };
}

/**
 * Written to the `articles` row before the entry is created, so that only
 * one run creates the entry. The link record replaces it. A claim that
 * outlives its run means the run may have created an entry without the
 * link. The next run looks for that entry before it creates one.
 */
export interface ArticleClaim {
    request?: PublishRequest;
    /** The recovery search starts at the original claim time. */
    at: string;
    recovery?: { at: string; creatorRevision: string | null };
    collection: string;
    /** The title that the entry gets. The recovery search matches it. */
    title: string;
    /** The Aranx version that the claiming run writes. */
    updatedAt: string;
    contentHash: string;
    featuredUrl: string | null;
}

export function toArticleClaim(value: unknown): ArticleClaim | null {
    if (!isRecord(value) || !isRecord(value.claim)) return null;
    const claim = value.claim;
    if (
        typeof claim.at !== 'string' ||
        typeof claim.collection !== 'string' ||
        typeof claim.title !== 'string'
    )
        return null;
    return {
        request: readRequest(claim.request),
        at: claim.at,
        ...(isRecord(claim.recovery) && typeof claim.recovery.at === 'string' && {
            recovery: {
                at: claim.recovery.at,
                creatorRevision: stringOrNull(claim.recovery.creatorRevision)
            }
        }),
        collection: claim.collection,
        title: claim.title,
        updatedAt: stringOrNull(claim.updatedAt) ?? '',
        contentHash: stringOrNull(claim.contentHash) ?? '',
        featuredUrl: stringOrNull(claim.featuredUrl)
    };
}

// updateIf returns the locked data without its new storage revision.
// A lock taken that way must check its own unique ID on release.
export type LinkGuard = string | { lockId: string };

export interface LockedLink {
    at: string;
    record: ArticleRecord;
    guard: LinkGuard;
}

/** The row of one article with the revision that a conditional write needs. */
export interface VersionedArticle {
    lock: { at: string } | null;
    record: ArticleRecord | null;
    claim: ArticleClaim | null;
    revision: string;
}

/** The record with its new activity, stamped now. */
export function withActivity(
    record: ArticleRecord,
    activity: Activity
): ArticleRecord {
    return { ...record, activity, activityAt: new Date().toISOString() };
}

export function articles(ctx: PluginContext) {
    const collection = ctx.storage.articles;
    // EmDash before 0.40 has no conditional writes. There the plugin
    // writes as versions before 0.2.1 did, without the claim.
    const conditional =
        typeof collection.compareAndSet === 'function' &&
        typeof collection.getVersioned === 'function' &&
        typeof collection.compareAndDelete === 'function';
    const atomic = conditional && typeof collection.updateIf === 'function';
    return {
        conditional,
        atomic,
        /** 1 call. */
        async getVersioned(articleId: string): Promise<VersionedArticle | null> {
            if (!conditional) {
                const value = await collection.get(articleId);
                const record = toArticleRecord(value);
                return record ? { record, claim: null, lock: null, revision: '' } : null;
            }
            const row = await collection.getVersioned(articleId);
            if (!row) return null;
            return {
                lock: isRecord(row.value) && typeof row.value.lockId === 'string'
                    ? { at: stringOrNull(row.value.lockedAt) ?? '' }
                    : null,
                record: toArticleRecord(row.value),
                claim: toArticleClaim(row.value),
                revision: row.revision
            };
        },
        /**
         * Writes the claim only when the row is absent (`null`) or still has
         * `revision`. Returns the new revision, or null when another run
         * wrote first. 1 call.
         */
        async claim(
            articleId: string,
            value: ArticleClaim | ArticleRecord,
            revision: string | null = null
        ): Promise<string | null> {
            if (!conditional) return '';
            const data = 'entryId' in value
                ? { ...value, lockId: crypto.randomUUID(), lockedAt: new Date().toISOString() }
                : { claim: value };
            const result = await collection.compareAndSet(articleId, revision, data);
            return result.applied ? result.revision : null;
        },
        /**
         * Lock and read an existing link in one call. The entryId guard
         * excludes create claims. On CAS-only hosts we need the prior read.
         */
        async lock(articleId: string): Promise<LockedLink | null> {
            const lockId = crypto.randomUUID();
            const at = new Date().toISOString();
            const result = await collection.updateIf(articleId, {
                where: { entryId: { gt: '' }, lockId: null },
                set: { lockId, lockedAt: at }
            });
            const record = result.applied ? toArticleRecord(result.data) : null;
            return record ? { at, record, guard: { lockId } } : null;
        },
        /** Save the link and release only this run's claim or lock. */
        async link(
            articleId: string,
            record: ArticleRecord,
            guard: LinkGuard
        ): Promise<boolean> {
            if (typeof guard !== 'string') {
                return (await collection.updateIf(articleId, {
                    where: { lockId: guard.lockId },
                    set: { ...record, lockId: null, lockedAt: null }
                })).applied;
            }
            if (!conditional) {
                await collection.put(articleId, record);
                return true;
            }
            return (await collection.compareAndSet(articleId, guard, record)).applied;
        },
        /** Deletes the row if no other run changed it. 1 call. */
        async release(articleId: string, revision: string): Promise<boolean> {
            if (!conditional) return collection.delete(articleId);
            return (await collection.compareAndDelete(articleId, revision))
                .applied;
        },
        async getMany(
            articleIds: string[]
        ): Promise<Map<string, ArticleRecord>> {
            const found = new Map<string, ArticleRecord>();
            if (articleIds.length === 0) return found;
            for (const [id, value] of await collection.getMany(articleIds)) {
                const record = toArticleRecord(value);
                if (record) found.set(id, record);
            }
            return found;
        },
        async findByEntry(
            entryId: string
        ): Promise<{ articleId: string; record: ArticleRecord } | null> {
            const page = await collection.query({
                where: { entryId },
                limit: 1
            });
            const item = page.items[0];
            const record = item ? toArticleRecord(item.data) : null;
            return item && record ? { articleId: item.id, record } : null;
        },
        delete(articleId: string): Promise<boolean> {
            return collection.delete(articleId);
        },
        count(): Promise<number> {
            return collection.count();
        },
        /** The records with the newest activity first. 1 call. */
        async recent(
            limit: number,
            cursor?: string
        ): Promise<{
            items: Array<{ articleId: string; record: ArticleRecord }>;
            cursor: string | null;
        }> {
            const page = await collection.query({
                orderBy: { activityAt: 'desc' },
                limit,
                ...(cursor ? { cursor } : {})
            });
            return {
                items: page.items.flatMap((item) => {
                    const record = toArticleRecord(item.data);
                    return record?.activity && record.activityAt
                        ? [{ articleId: item.id, record }]
                        : [];
                }),
                cursor: page.hasMore ? (page.cursor ?? null) : null
            };
        }
    };
}

function toFeedError(value: unknown): FeedError | null {
    if (!isRecord(value) || typeof value.message !== 'string') return null;
    return {
        message: value.message,
        status: typeof value.status === 'number' ? value.status : 0,
        at: stringOrNull(value.at) ?? ''
    };
}

export function toFeedState(value: unknown): FeedState {
    const record = isRecord(value) ? value : {};
    return {
        cursor: stringOrNull(record.cursor),
        lastRunAt: stringOrNull(record.lastRunAt),
        importAfter: stringOrNull(record.importAfter),
        error: toFeedError(record.error)
    };
}

export async function readFeedState(ctx: PluginContext): Promise<FeedState> {
    return toFeedState(await ctx.kv.get<unknown>(FEED_KEY));
}

export function writeFeedState(
    ctx: PluginContext,
    state: FeedState
): Promise<void> {
    return ctx.kv.set(FEED_KEY, state);
}

/** Aranx category ID to EmDash term ID. */
export async function readCategoryTerms(
    ctx: PluginContext
): Promise<Record<string, string>> {
    const value = await ctx.kv.get<unknown>(CATEGORY_TERMS_KEY);
    const map: Record<string, string> = {};
    if (isRecord(value)) {
        for (const [id, termId] of Object.entries(value)) {
            if (typeof termId === 'string') map[id] = termId;
        }
    }
    return map;
}

export function writeCategoryTerms(
    ctx: PluginContext,
    map: Record<string, string>
): Promise<void> {
    return ctx.kv.set(CATEGORY_TERMS_KEY, map);
}

export async function readWebsiteId(
    ctx: PluginContext
): Promise<string | null> {
    return stringOrNull(await ctx.kv.get<unknown>(WEBSITE_ID_KEY));
}

export function writeWebsiteId(
    ctx: PluginContext,
    websiteId: string
): Promise<void> {
    return ctx.kv.set(WEBSITE_ID_KEY, websiteId);
}

/**
 * The connection to Aranx made with the "Connect to Aranx" button or an
 * Aranx "Reconnect".
 *
 * - `started`: the admin opened the Aranx approval page. `state` and
 *   `verifier` wait for the callback.
 * - `pending`: the new keys are stored here, and Aranx has not confirmed
 *   them yet. Aranx still accepts the old key and signs with the old secret.
 * - `connected`: Aranx confirmed the keys.
 * - `failed`: the last attempt failed. `error` says what to do next.
 * - `disconnected`: the admin clicked "Disconnect". The keys are deleted.
 */
export interface ConnectState {
    status: 'started' | 'pending' | 'connected' | 'failed' | 'disconnected';
    /** ISO time of the last change. */
    at: string;
    state: string | null;
    verifier: string | null;
    /** The ID that the confirm call sends to Aranx. */
    confirmationId: string | null;
    /** Where the keys are: encrypted settings, or plugin KV in plain text. */
    storage: 'settings' | 'kv' | null;
    error: string | null;
}

const CONNECT_STATUSES = new Set([
    'started',
    'pending',
    'connected',
    'failed',
    'disconnected'
]);

export function toConnectState(value: unknown): ConnectState | null {
    if (!isRecord(value)) return null;
    const status = value.status;
    if (typeof status !== 'string' || !CONNECT_STATUSES.has(status))
        return null;
    return {
        status: status as ConnectState['status'],
        at: stringOrNull(value.at) ?? '',
        state: stringOrNull(value.state),
        verifier: stringOrNull(value.verifier),
        confirmationId: stringOrNull(value.confirmationId),
        storage:
            value.storage === 'settings' || value.storage === 'kv'
                ? value.storage
                : null,
        error: stringOrNull(value.error)
    };
}

export async function readConnectState(
    ctx: PluginContext
): Promise<ConnectState | null> {
    return toConnectState(await ctx.kv.get<unknown>(CONNECT_KEY));
}

export function writeConnectState(
    ctx: PluginContext,
    state: Omit<ConnectState, 'at'>
): Promise<void> {
    return ctx.kv.set(CONNECT_KEY, { ...state, at: new Date().toISOString() });
}

export interface StoredCredentials {
    apiKey: string;
    webhookSecret: string;
}

/** The keys kept in plain text, for a site without `EMDASH_ENCRYPTION_KEY`. */
export async function readPlainCredentials(
    ctx: PluginContext
): Promise<StoredCredentials | null> {
    return toPlainCredentials(await ctx.kv.get<unknown>(CREDENTIALS_KEY));
}

export function toPlainCredentials(value: unknown): StoredCredentials | null {
    if (
        !isRecord(value) ||
        typeof value.apiKey !== 'string' ||
        typeof value.webhookSecret !== 'string' ||
        !value.apiKey ||
        !value.webhookSecret
    )
        return null;
    return { apiKey: value.apiKey, webhookSecret: value.webhookSecret };
}

export function writePlainCredentials(
    ctx: PluginContext,
    credentials: StoredCredentials
): Promise<void> {
    return ctx.kv.set(CREDENTIALS_KEY, credentials);
}

export function deletePlainCredentials(ctx: PluginContext): Promise<boolean> {
    return ctx.kv.delete(CREDENTIALS_KEY);
}

export function toWebhookEvent(value: unknown): WebhookEvent | null {
    return isRecord(value) &&
        typeof value.event === 'string' &&
        typeof value.at === 'string'
        ? { event: value.event, at: value.at }
        : null;
}

export function writeLastWebhook(
    ctx: PluginContext,
    event: string
): Promise<void> {
    return ctx.kv.set(LAST_WEBHOOK_KEY, {
        event,
        at: new Date().toISOString()
    });
}

/** Everything the admin page shows from KV, read in 1 call. */
export interface PluginState {
    feed: FeedState;
    connect: ConnectState | null;
    websiteId: string | null;
    plainCredentials: StoredCredentials | null;
    lastWebhook: WebhookEvent | null;
}

export async function readPluginState(
    ctx: PluginContext
): Promise<PluginState> {
    const entries = new Map(
        (await ctx.kv.list()).map((entry) => [entry.key, entry.value] as const)
    );
    return {
        feed: toFeedState(entries.get(FEED_KEY)),
        connect: toConnectState(entries.get(CONNECT_KEY)),
        websiteId: stringOrNull(entries.get(WEBSITE_ID_KEY)),
        plainCredentials: toPlainCredentials(entries.get(CREDENTIALS_KEY)),
        lastWebhook: toWebhookEvent(entries.get(LAST_WEBHOOK_KEY))
    };
}
