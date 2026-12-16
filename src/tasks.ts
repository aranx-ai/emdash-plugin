import type { CronEvent, PluginContext } from 'emdash/plugin';
import type { AranxCategory } from './aranx-api';

/**
 * The sandbox allows about 10 subrequests per call, and every `ctx.*` call
 * and `ctx.http.fetch` counts. One article import needs more, so it runs as
 * a chain of one-shot cron tasks:
 *
 *   article  fetch the article, upload the featured image, save the entry
 *   terms    assign categories (only when they changed)
 *   publish  publish when Aranx asks or the entry is live, then report
 *
 * `reconcile` checks a late create after another run took its claim.
 * `report` sends the entry state to Aranx after an editor changes it.
 * `feed` reads the change feed every 15 minutes. `feed_next` continues a
 * backfill on the next tick. EmDash retries a failed one-shot task 5 times
 * with backoff.
 *
 * An event that arrives while the task of the same name runs is lost when
 * that task finishes. The feed task finds the change within 15 minutes.
 *
 * One article can have up to three pending `article` tasks: `article_<id>`
 * from the feed and `article.updated`, and `article_<id>_draft` or
 * `_published` from `article.published`. EmDash replaces the data of a
 * pending task with the same name and cannot read it back, so the names stay
 * apart: a feed import must not replace a publish request. The tasks can run
 * at the same time. The claim or lock in the `articles` row lets only
 * one task create, update or publish the entry at a time. Later steps
 * read the latest explicit request from the link, even when a feed
 * import replaces the queued publish step.
 */

export type RequestedStatus = 'published' | 'draft';

export const FEED_TASK = 'feed';
export const FEED_NEXT_TASK = 'feed_next';
export const FEED_SCHEDULE = '*/15 * * * *';

export type Task =
    | {
          kind: 'article';
          articleId: string;
          requestedStatus: RequestedStatus | null;
          /** Signed webhook time. Retries keep the original request order. */
          requestedAt?: number;
          /**
           * The scheduler expects a link, so try to lock and read it in
           * one call. Otherwise try to claim a new article first. A wrong
           * guess costs up to two calls. Tasks before 0.2.1 lack this hint.
           */
          linked?: boolean;
      }
    | {
          kind: 'reconcile';
          articleId: string;
          creatorRevision: string;
          collection: string;
          entryId: string;
          entryVersion: number | null;
          contentHash: string;
          requestedStatus: RequestedStatus | null;
          requestedAt?: number;
      }
    | {
          kind: 'terms';
          articleId: string;
          entryId: string;
          collection: string;
          categories: AranxCategory[];
          /** Older tasks read the taxonomy from settings. */
          taxonomy?: string;
          updatedAt?: string;
          requestedStatus: RequestedStatus | null;
          /**
           * The entry content did not change. Without a request from Aranx,
           * the task does not publish, so an editor's pending draft stays.
           */
          termsOnly?: boolean;
      }
    | {
          kind: 'publish';
          articleId: string;
          entryId: string;
          collection: string;
          requestedStatus: RequestedStatus | null;
      }
    | {
          kind: 'report';
          articleId: string;
          gone: boolean;
          /**
           * Set when the plugin skipped an Aranx change to keep this entry's
           * EmDash version. The report is dropped if the link moved to
           * another entry or the conflict ended.
           */
          conflictEntryId?: string;
      }
    | { kind: 'feed' }
    /** Trades the one-time code of an Aranx "Reconnect" for new keys. */
    | { kind: 'rotate'; code: string }
    /** Repeats a confirm call to Aranx that failed. */
    | { kind: 'confirm' };

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requested(value: unknown): RequestedStatus | null {
    return value === 'published' || value === 'draft' ? value : null;
}

function categories(value: unknown): AranxCategory[] {
    if (!Array.isArray(value)) return [];
    return value.flatMap((item) =>
        isRecord(item) &&
        typeof item.id === 'string' &&
        typeof item.name === 'string'
            ? [
                  {
                      id: item.id,
                      name: item.name,
                      slug: typeof item.slug === 'string' ? item.slug : ''
                  }
              ]
            : []
    );
}

/**
 * Task names allow letters, digits, `-`, and `_`, up to 128 characters. The
 * article ID in a name only keeps one pending task per article and step. The
 * task data carries the real ID.
 */
function namePart(articleId: string): string {
    return articleId.replace(/[^A-Za-z0-9-]/g, '-').slice(0, 96);
}

/** Task names keep one pending task per article, step, and requested status. */
function taskName(task: Task): string {
    switch (task.kind) {
        case 'article':
            return task.requestedStatus
                ? `article_${namePart(task.articleId)}_${task.requestedStatus}`
                : `article_${namePart(task.articleId)}`;
        case 'reconcile':
            // Each lost create owns a different draft and needs its own cleanup.
            return `reconcile_${namePart(task.creatorRevision)}`;
        case 'report':
            // A content hook would replace a pending conflict report of the
            // same name and drop its reason.
            return task.conflictEntryId
                ? `report_${namePart(task.articleId)}_conflict`
                : `report_${namePart(task.articleId)}`;
        case 'terms':
            // A late schedule for A must not replace the queued categories for B.
            return task.updatedAt
                ? `terms_${namePart(task.articleId)}_${Date.parse(task.updatedAt).toString(36)}`
                : `terms_${namePart(task.articleId)}`;
        case 'publish':
            return `${task.kind}_${namePart(task.articleId)}`;
        case 'rotate':
        case 'confirm':
            // A new name per run, as for `feed`: a retry that the task
            // queues during its own run must survive.
            return `${task.kind}_${Date.now().toString(36)}`;
        case 'feed':
            // A one-shot task is deleted after it runs, together with any
            // update to the same name made during the run. The feed task
            // schedules its successor while it runs, so each name is new.
            return `${FEED_NEXT_TASK}_${Date.now().toString(36)}`;
    }
}

/** Runs the task on the next cron tick. */
export function scheduleTask(ctx: PluginContext, task: Task): Promise<void> {
    if (!ctx.cron) throw new Error('Cron scheduling is unavailable');
    const { kind: _kind, ...data } = task;
    return ctx.cron.schedule(taskName(task), {
        schedule: new Date().toISOString(),
        data: { kind: task.kind, ...data }
    });
}

export function parseTask(event: CronEvent): Task | null {
    if (
        event.name === FEED_TASK ||
        event.name.startsWith(`${FEED_NEXT_TASK}_`)
    ) {
        return { kind: 'feed' };
    }
    const data = event.data ?? {};
    if (data.kind === 'confirm') return { kind: 'confirm' };
    if (data.kind === 'rotate')
        return typeof data.code === 'string' && data.code
            ? { kind: 'rotate', code: data.code }
            : null;
    const articleId =
        typeof data.articleId === 'string' ? data.articleId : null;
    if (!articleId) return null;
    const entryId = typeof data.entryId === 'string' ? data.entryId : null;
    const collection =
        typeof data.collection === 'string' ? data.collection : null;
    const requestedStatus = requested(data.requestedStatus);

    switch (data.kind) {
        case 'article':
            return {
                kind: 'article',
                articleId,
                requestedStatus,
                ...(typeof data.requestedAt === 'number' && { requestedAt: data.requestedAt }),
                ...(data.linked === true && { linked: true })
            };
        case 'reconcile':
            if (
                !entryId || !collection ||
                typeof data.creatorRevision !== 'string' || !data.creatorRevision ||
                typeof data.contentHash !== 'string' || !data.contentHash ||
                (data.entryVersion !== null && data.entryVersion !== 1)
            ) return null;
            return {
                kind: 'reconcile',
                articleId,
                entryId,
                collection,
                creatorRevision: data.creatorRevision,
                contentHash: data.contentHash,
                entryVersion: data.entryVersion,
                requestedStatus,
                ...(typeof data.requestedAt === 'number' && { requestedAt: data.requestedAt })
            };
        case 'terms':
            return entryId && collection
                ? {
                      kind: 'terms',
                      articleId,
                      entryId,
                      collection,
                      categories: categories(data.categories),
                      ...(typeof data.taxonomy === 'string' && { taxonomy: data.taxonomy }),
                      ...(typeof data.updatedAt === 'string' && { updatedAt: data.updatedAt }),
                      requestedStatus,
                      ...(data.termsOnly === true && { termsOnly: true })
                  }
                : null;
        case 'publish':
            return entryId && collection
                ? {
                      kind: 'publish',
                      articleId,
                      entryId,
                      collection,
                      requestedStatus
                  }
                : null;
        case 'report':
            return {
                kind: 'report',
                articleId,
                gone: data.gone === true,
                ...(typeof data.conflictEntryId === 'string' &&
                    data.conflictEntryId && {
                        conflictEntryId: data.conflictEntryId
                    })
            };
        default:
            return null;
    }
}
