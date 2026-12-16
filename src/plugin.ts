import {
    pluginRoute,
    type PluginContext,
    type SandboxedPlugin
} from 'emdash/plugin';
import { handleAdmin } from './admin';
import {
    handleConnectCallback,
    runConfirmTask,
    runRotateTask
} from './connect';
import { handleEditorPanel } from './panel';
import { articles } from './store';
import {
    ImportRetryError,
    runArticleTask,
    runFeedTask,
    runPublishTask,
    runReportTask,
    runTermsTask
} from './sync';
import {
    FEED_SCHEDULE,
    FEED_TASK,
    parseTask,
    scheduleTask,
    type Task
} from './tasks';
import { MAX_WEBHOOK_BODY_BYTES, handleWebhook } from './webhook';

/**
 * Aranx for EmDash. Aranx writes SEO articles. This plugin receives the
 * signed Aranx webhook, imports each article into a collection, and reports
 * the live URL back to Aranx.
 */

function entryId(content: Record<string, unknown>): string | null {
    return typeof content.id === 'string' ? content.id : null;
}

/** Queues a report when an editor changes an entry that came from Aranx. 2 calls. */
async function queueReport(
    ctx: PluginContext,
    id: string | null
): Promise<void> {
    if (!id) return;
    const found = await articles(ctx).findByEntry(id);
    if (found)
        await scheduleTask(ctx, {
            kind: 'report',
            articleId: found.articleId,
            gone: false
        });
}

async function runTask(ctx: PluginContext, task: Task): Promise<void> {
    switch (task.kind) {
        case 'article':
            return runArticleTask(
                ctx,
                task.articleId,
                task.requestedStatus,
                task.linked
            );
        case 'terms':
            return runTermsTask(ctx, task);
        case 'publish':
            return runPublishTask(ctx, task);
        case 'report':
            return runReportTask(ctx, task);
        case 'feed':
            await runFeedTask(ctx);
            return;
        case 'rotate':
            return runRotateTask(ctx, task.code);
        case 'confirm':
            return runConfirmTask(ctx);
    }
}

/**
 * EmDash stops waiting for a hook after its timeout, logs a
 * `HookTimeoutError`, and retries the task, while the run keeps going. The
 * default timeout is 5 s. An import that uploads an image and creates an
 * entry can take longer, so the cron hook asks for 25 s. The sandbox stops
 * any hook call after 30 s.
 */
const CRON_TIMEOUT_MS = 25_000;
/** A run this slow is close to CRON_TIMEOUT_MS. */
const SLOW_TASK_MS = 20_000;

function describeError(error: unknown): Record<string, unknown> {
    if (!(error instanceof Error)) return { message: String(error) };
    const code = (error as { code?: unknown }).code;
    return {
        name: error.name,
        message: error.message,
        ...(code !== undefined && { code: String(code) }),
        stack: error.stack ?? null,
        ...(error.cause !== undefined && { cause: describeError(error.cause) })
    };
}

const plugin: SandboxedPlugin = {
    hooks: {
        'plugin:activate': async (_event, ctx) => {
            await ctx.cron?.schedule(FEED_TASK, { schedule: FEED_SCHEDULE });
        },
        cron: {
            timeout: CRON_TIMEOUT_MS,
            handler: async (event, ctx) => {
                const task = parseTask(event);
                if (!task) return;
                const started = Date.now();
                try {
                    await runTask(ctx, task);
                } catch (error) {
                    const details = describeError(error);
                    const level =
                        error instanceof ImportRetryError ? 'warn' : 'error';
                    try {
                        ctx.log[level](
                            `Task ${event.name} failed: ${String(details.message)}`,
                            {
                                task: event.name,
                                elapsedMs: Date.now() - started,
                                error: details
                            }
                        );
                    } catch {
                        // The log call must not hide the task error.
                    }
                    throw error;
                }
                const elapsedMs = Date.now() - started;
                if (elapsedMs >= SLOW_TASK_MS) {
                    ctx.log.warn(`Task ${event.name} took ${elapsedMs} ms`, {
                        task: event.name,
                        elapsedMs
                    });
                }
            }
        },
        'content:afterPublish': (event, ctx) =>
            queueReport(ctx, entryId(event.content)),
        'content:afterUnpublish': (event, ctx) =>
            queueReport(ctx, entryId(event.content)),
        'content:afterSchedule': (event, ctx) =>
            queueReport(ctx, entryId(event.content)),
        'content:afterUnschedule': (event, ctx) =>
            queueReport(ctx, entryId(event.content)),
        'content:afterRestore': (event, ctx) =>
            queueReport(ctx, entryId(event.content)),
        'content:afterDelete': async (event, ctx) => {
            const store = articles(ctx);
            const found = await store.findByEntry(event.id);
            if (!found) return;
            if (event.permanent) await store.delete(found.articleId);
            await scheduleTask(ctx, {
                kind: 'report',
                articleId: found.articleId,
                gone: event.permanent
            });
        }
    },
    routes: {
        webhook: pluginRoute({
            public: true,
            methods: ['HEAD', 'GET', 'POST'],
            request: {
                body: 'bytes',
                maxBytes: MAX_WEBHOOK_BODY_BYTES,
                headers: ['x-webhook-signature', 'x-webhook-timestamp']
            },
            response: 'raw',
            handler: (routeCtx, ctx) =>
                handleWebhook(ctx, {
                    method: routeCtx.request.method.toUpperCase(),
                    headers: routeCtx.request.headers,
                    body: routeCtx.input
                })
        }),
        // Aranx sends the browser here after the user approves the
        // connection. A redirect cannot send the header that private routes
        // need, so the route is public and checks the `state` itself.
        connect: pluginRoute({
            public: true,
            methods: ['GET'],
            // No body: the input is the query string.
            request: { body: 'none' },
            response: 'raw',
            handler: (routeCtx, ctx) =>
                handleConnectCallback(ctx, routeCtx.input)
        }),
        admin: {
            permission: 'plugins:manage',
            handler: (routeCtx, ctx) => handleAdmin(ctx, routeCtx.input)
        },
        // The editor panel. EmDash opens it only for a user who may edit
        // the entry. Without a permission, the route would need
        // `plugins:manage`, and only admins would see the panel.
        panel: {
            permission: 'content:edit_own',
            handler: (routeCtx, ctx) =>
                handleEditorPanel(
                    ctx,
                    routeCtx.ui?.surface === 'content-editor-panel'
                        ? routeCtx.ui.entry.id
                        : null
                )
        }
    }
};

export default plugin;
