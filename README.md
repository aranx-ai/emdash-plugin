# Aranx plugin for EmDash

This plugin imports Aranx articles into an [EmDash](https://emdashcms.com)
site. It receives the signed Aranx webhook, fetches each article from the
Aranx API, saves it as an EmDash entry, and reports the status and live URL
back to Aranx.

It is a sandboxed plugin (`emdash-plugin.jsonc` and `src/plugin.ts`). It
needs EmDash 0.12 or later.

## Requirements

- A sandbox runner on the site. On Cloudflare Workers, this is the Workers
  Paid plan, a `LOADER` Worker Loader binding, and `PluginBridge` exported
  from the Worker entry point. See
  [Plugin sandbox](https://docs.emdashcms.com/deployment/plugin-sandbox/).
- A cron trigger that runs every minute (`* * * * *`). The EmDash Cloudflare
  templates include it. The plugin does its work in cron tasks.
- A collection with a title field and a Portable Text field. The default is
  `posts`.

## Install

The plugin is `@aranx.com/aranx` in the
[EmDash plugin registry](https://plugins.emdashcms.com/plugins/@aranx.com/aranx).
The registry is on when the site has a sandbox runner:

```ts title="astro.config.mjs"
import { sandbox } from '@emdash-cms/cloudflare';

emdash({
    sandboxRunner: sandbox()
});
```

In the EmDash admin, open **Plugins > Registry**, search for `aranx`, and
click **Install**. Accept the capabilities.

To run a local build instead, add it to `sandboxed`:

```sh
git clone https://github.com/aranx-ai/emdash-plugin.git
cd emdash-plugin && pnpm install && pnpm build
# In the EmDash site:
pnpm add file:../path/to/emdash-plugin
```

```ts title="astro.config.mjs"
import aranx from 'aranx';

emdash({
    sandboxed: [aranx],
    sandboxRunner: sandbox()
});
```

## Configure

1. In Aranx, add the website with the address of the EmDash site.
2. In EmDash, open the **Aranx** admin page and click **Connect to Aranx**.
   Then click the **Approve in Aranx** link that the page shows.
3. Sign in to Aranx, pick the website, and click **Authorize**.

Aranx sends the API key and the webhook signing secret to the plugin and
saves the plugin's webhook URL. Change the collection or category taxonomy in
**Plugins > Aranx > Settings** if the site does not use `posts` and
`category`.

### How the connection works

1. **Connect to Aranx** stores a state and a PKCE verifier, then shows a
   link to the approval page `https://app.aranx.com/auth/emdash/consent`.
   EmDash 1.4 ignores a redirect in the answer of a plugin page action.
2. After approval, Aranx sends the browser to the public route
   `/_emdash/api/plugins/<plugin id>/connect` with a one-time code.
3. The route checks the state, then trades the code and the verifier for the
   keys at `https://api.aranx.com/api/v1/auth/emdash/exchange`.
4. The plugin stores the keys in one write, reads them back, then calls
   `/confirm` with the new API key. Only then does Aranx switch to the new
   keys. The old keys work in Aranx until this call. When Aranx is not
   reachable, the plugin retries the call from a cron task.
5. If Aranx refuses the confirm, the stored keys do not work. The admin page
   says so. Click **Reconnect** to connect again.

A site keeps the Aranx website it connected first. The callback refuses an
approval for another website before it stores anything.

The callback uses 9 subrequests on a site with `EMDASH_ENCRYPTION_KEY`, and
at most 10 without it. EmDash allows 10.

### Where the keys are stored

The plugin writes both keys as one JSON value to the `credentials` setting,
shown as **Connection keys (managed by the plugin)**. Do not edit it. It
wins over the **API key** and **Webhook secret** settings of a manual setup.

EmDash encrypts `secret` settings with `EMDASH_ENCRYPTION_KEY`. Without that
Worker secret, EmDash refuses to save them. The plugin then stores both keys
without encryption in its own KV storage, and its admin page says so. Only
that error sends the keys to KV. Any other write error fails the connection
before the confirm, and the earlier keys stay in use. To encrypt the keys,
add `EMDASH_ENCRYPTION_KEY` to the Worker and click **Reconnect**. The plugin
deletes the plain-text copy once Aranx confirms the encrypted keys.

### Replace the keys

Click **Rotate keys** on the plugin page. The button reads **Reconnect**
when the connection has a problem or the keys are not encrypted. Both start
the connection flow above. You can also click **Reconnect** on the
Publishing page in Aranx. Aranx then sends a signed `connection.rotate` webhook with a
one-time code, and the plugin trades the code for new keys the same way. The
webhook carries no key. While new keys wait for the confirm, and for 5
minutes after it, the webhook route answers `503` to a signature that does
not match, so Aranx retries.

### Manual setup

The manual steps still work.

1. In Aranx, create an API connection for the website (**Custom site**).
   Copy the API key and the webhook signing secret.
2. In EmDash, open **Plugins > Aranx > Settings**. Paste the API key and the
   webhook secret. This needs `EMDASH_ENCRYPTION_KEY`.
3. Open the **Aranx** admin page, open **Technical details**, and copy the
   webhook URL. It is
   `https://<your-site>/_emdash/api/plugins/<plugin id>/webhook`. A registry
   install has the ID `r_otneixpnd6iliahd`. A local install has the ID
   `aranx`.
4. In Aranx, set that URL as the webhook URL of the API connection. Send a
   test event.

### Disconnect

**Disconnect** on the plugin page asks for a confirmation, then deletes the
API key and the webhook secret from the settings and the plugin storage.
The plugin stops importing, and the webhook answers `401` with
`{"error": "disconnected"}`, which Aranx does not retry. The entries stay.
The plugin keeps the Aranx website ID, the feed position, and the article
links, so a new connection to the same website resumes where it stopped.

Aranx has no call that lets the plugin revoke its key, so Aranx keeps the
connection. Remove it on the Publishing page in Aranx. The plugin page links
to it.

## The admin page

The **Aranx** page in the EmDash admin follows the dashboard of the Aranx
WordPress plugin.

- **Not connected:** a welcome page with **Connect to Aranx**, what the
  plugin does, and what happens when you connect.
- **Connected:** a link to the website in Aranx, then the status, the
  number of linked articles, the time of the last sync, and the last signed
  event from Aranx. A test event sent from Aranx shows there, so it proves
  that the webhook reaches the site. The buttons are **Rotate keys**
  (**Reconnect**), **Sync now**, **Disconnect**, and **Settings**.
- **Status:** **Active**; **Confirming** while new keys wait for the Aranx
  confirm; **Unstable** when the last sync failed or no sync ran for an
  hour (the site's cron trigger stopped); **Connection lost** when Aranx
  answers `401` or `403` to the API key. The last one shows a banner, a
  **Reconnect** button, and the reasons it can happen.
- **Recent sync activity:** the last change of each article, newest first.
  `IN` shows imports, updates, and skipped changes. `OUT` means the
  plugin sent the entry status to Aranx, or a site plugin refused the
  publish, with the reason. Each row links to the entry.
- **Content and SEO:** which field of the collection gets the title, the
  body, the meta description, the featured image, and the SEO title, and
  whether the collection has the EmDash SEO panel.
- **Technical details:** plugin version and ID, API URL, collection,
  taxonomy, Aranx website ID, and the webhook URL for a manual setup.

The page reads all settings and all plugin KV in one call each, so a button
click and the full page stay within 8 subrequests. The plugin stores activity
on the article record and sorts it by `activityAt`.

## Who changed an entry

EmDash records no author for a write by a sandboxed plugin. The revision
history of an entry shows each import and update from Aranx as "Unknown
author". The plugin cannot set the author: the sandbox content API has no
author or actor argument, and EmDash 1.8 still has none.

So the entry editor has an **Aranx** panel. It lists the last 10 imports
and updates that the plugin made to the entry, newest first, with the time
of each. An entry without an Aranx link says so. An entry that Aranx
deleted and an editor restored has no link either. The panel opens for
every user who can edit the entry. It needs EmDash 1.1 or later. Earlier
versions ignore it.

The plugin saves the list with the link in one call. Older links can show
their last write if the activity still records it. A skipped change or a
recovered draft without a verified writer adds nothing to the list.

## How it works

The webhook route checks the signature, then queues a cron task and answers
`202`. A sandboxed call allows about 10 subrequests, so one import runs as a
chain of one-shot tasks:

| Task      | Work                                                                   |
| --------- | ---------------------------------------------------------------------- |
| `article` | Fetch the article, upload the featured image, create or update the entry. |
| `terms`   | Create missing category terms and assign them. Runs only when categories change. |
| `publish` | Publish when Aranx asks or the entry is live. Then report to Aranx.    |
| `report`  | Report the entry state after an editor publishes, unpublishes, schedules, or deletes it. |
| `feed`    | Read the Aranx change feed every 15 minutes and queue changed articles. |

The plugin follows the Aranx integration contract:

- The plugin matches entries by Aranx article ID. It sends status and URL
  changes back to Aranx. Edits to the entry stay in EmDash.
- `requested_status: "draft"` saves a draft. It never takes a live entry
  down.
- An article found by the feed is saved as a draft. Only a webhook with
  `requested_status: "published"` or an editor publishes it.
- A deleted article moves its entry to the trash. An entry that an editor
  trashed stays in the trash.
- When a site plugin refuses a publish (`PUBLISH_REJECTED` from a
  `content:beforePublish` hook), the entry stays a draft. The plugin logs
  the reason, sends it to Aranx as `publish_error`, and does not retry. The
  next publish request from Aranx clears the error.
- The plugin pins the first `website_id` it receives and rejects others.
- The plugin writes an entry only when the Aranx title, body, excerpt, or
  images changed. It keeps a SHA-256 of these fields per article. Aranx
  also changes `updated_at` when the plugin reports a status, and that
  change alone does not touch the entry.
- Every API call sends `User-Agent: Aranx-EmDash-Plugin/<version>`. Aranx
  stores the version on the connection when it changes, so Aranx shows the
  version the site runs within 15 minutes of an update. The plugin has no
  heartbeat call.

### Edits in EmDash

The plugin records the EmDash entry version after it creates, updates, or
publishes an entry. Before it updates or publishes again, it checks that
version. A save in EmDash advances the version, even for an unpublished
draft. A mismatch stops the update or publish. **Recent sync activity**
shows **Skipped**. A status change that advances the version also stops
later writes. Scheduling does not advance the version, so the plugin also
skips updates and publication for an entry that has a schedule in EmDash.

The plugin tells Aranx about a skipped content update, and about a skipped
publish that Aranx asked for. It sends the reason in `publish_error`, and
the Aranx article page shows it. The record keeps the skipped Aranx
version as seen and marks the link as in conflict. While the conflict
lasts, the plugin publishes nothing for Aranx, and every status report
carries the reason. The next Aranx write to the entry ends the conflict
and clears the reason. A delayed conflict report is dropped if the link
moved to another entry or the conflict ended. A status report and a skip
write the link conditionally, so neither restores an older entry version.
So do imports. When two imports update the same entry version, the later
one records both writes. A run that created an entry late restores the
version of its create on a recovered link that still holds its content.
A publish blocked only by a schedule does not flag the link: after the
editor cancels the schedule, a new publish request can publish the Aranx
content.

Known limit: two plugin tasks for the same article that overlap by a few
seconds, such as a feed import and a webhook import in the same cron tick,
or an import and a publish, can leave the link at an older version than
the entry. The plugin then treats the entry as edited: it skips Aranx
updates and publication for that entry and reports the conflict. No
content is lost. Publish the entry in EmDash. A later release will
serialize the tasks of one article.

Known limit: after a failed queue call, a lost conditional write, or PATCH
requests that arrive out of order, the Aranx article page can keep showing
the conflict message after the conflict ended. No content is lost. The next published or scheduled report clears
it.

Links made before 0.2.5 have no saved version. The plugin skips content
updates and publication on those links, even if nobody edited the entry.
It cannot verify who last saved it. Review and publish those entries in
EmDash. Status reports, category-only sync, and trash handling still run.

EmDash checks the revision again when it publishes. Its sandbox update
method has no such condition. An editor who saves between the version
check and the write can still lose that save.

### One entry per article

EmDash stops waiting for a task after the hook timeout and retries it, but
it does not stop the task. The default timeout is 5 seconds, which an import
with an image can exceed, so the plugin sets 25 seconds on its cron hook. The task can still write after EmDash logs it
as failed. One article can also have up to three `article` tasks:
`article_<id>` from the feed and from update and delete events, and
`article_<id>_draft` or `article_<id>_published` from a publish event. They
keep separate names because EmDash replaces the data of a pending task with
the same name, and a feed task must not replace a publish request.

So the `article` task claims the article before it creates an entry:

1. It writes a claim in the `articles` record with a conditional write that
   succeeds only when the record is absent. Only the run that wrote the
   claim creates the entry.
2. After the create, it replaces the claim with the link record, again
   with a conditional write. If the claim changed in the meantime, the run
   keeps the entry only when the record now points to it. Otherwise it moves
   the entry to the trash.
3. A run that finds a claim younger than 60 seconds fails on purpose. EmDash
   retries it after 1 minute with the same requested status.
4. A run that finds an older claim looks for the entry of the run that
   claimed it: the newest entry with the claimed title, created after the
   claim. It links that entry and does not upload the featured image again.
   Without one, it clears the claim and fails, so the retry creates the
   entry.

A task that fails logs the error name, message, code, and stack, with the
task name and the run time.

The sandbox cannot set the `X-Aranx-Webhook-Features` header. The route
answers the signed `GET` feature check with
`{"features": ["requested_status"]}` instead.

## Converting a site that already has the posts

A site that moves to EmDash from another CMS, for example WordPress, already
has the posts that Aranx published. A conversion script links them, so the
plugin does not create copies:

- One `articles` storage row per Aranx article ID, with the entry ID, the
  collection, `aranxUpdatedAt: "1970-01-01T00:00:00.000Z"`, and
  `adopted: true`. The first import of an adopted article records its content
  hash and categories and leaves the entry as it is. It records the initial
  version only if the entry is still at version 1 with no pending revision.
  An Aranx edit before the first import becomes the baseline and does not
  reach the entry, so edit no article until every linked row has a
  `contentHash`.
- `importAfter` (an ISO time) in the `feed` KV value. The feed does not
  import an unlinked article created before that time, because it was never
  on the site. A webhook still imports it.

The script runs before the API key is saved in the plugin settings. The
Aranx repository has one for the Clem Around The Corner move:
`apps/webapp/scripts/emdash-conversion.ts`.

## Limitations

- EmDash makes the slug from the title. The plugin cannot set it.
- SEO title and description are set when the entry is created. The EmDash
  1.4 sandbox rejects `seo` on update, so later changes do not update them.
- The sandbox cannot rename or delete taxonomy terms. Renamed or deleted
  Aranx categories keep their old terms.
- EmDash headings have no IDs, so the plugin drops the Aranx table of
  contents. Link `rel` values are not kept.
- An event that arrives while a task of the same name runs is lost. The
  feed finds the change within 15 minutes.
- An `article` task that ends between the create and the link write leaves
  an entry without a record for about 1 minute. A retry or the next task for
  the article links it. If an editor renames that entry first, the plugin
  cannot find it and creates a second entry.
- Articles deleted for good in Aranx without a webhook are not found. There
  is no full scan.
- A site with a publish policy, for example a required category, can refuse
  the publish. A new entry stays a draft, and Aranx shows the reason.
- The activity list shows the last change of each article, not every event.
  An article deleted in Aranx drops out of the list. Records from before
  0.2.0 show up after their next change.
- The revision history shows the plugin's writes as "Unknown author". Other
  plugins' writes show the same way. The **Aranx** panel tells them apart.
  It shows relative times ("2 hours ago"), because Block Kit has no local
  time format, while the revision history shows clock times.
- The first publish of an entry that the plugin created writes a starting
  revision without an author. The panel lists the import, not this publish.
- The panel can miss an update after a race. When another run or a report
  changes the link between the entry write and the link write, the plugin
  repairs the link only if the repair fits the sandbox call limit, so the
  update can drop out of the list. The entry and its revisions are correct.
- Some features of the WordPress plugin need Aranx endpoints that the
  plugin API does not have: revoking the key on **Disconnect**, the hourly
  heartbeat that Aranx shows as "last seen", and key rotation without an
  approval. Body images stay on `images.aranx.com`, as in WordPress before
  1.4.0. The plugin uses the CDN for the featured image too when reading
  keys from KV or finding an unexpected link or missing entry would put
  the upload over the ten-call budget.

## Develop

```sh
pnpm install
pnpm test        # validate the manifest, then run Vitest
pnpm typecheck
pnpm build
```

`tests/sync.test.ts` runs the plugin in the EmDash test runtime with a mock
Aranx API.

## Release

The publisher is `did:web:pds.aranx.com` (handle `aranx.com`). GitHub
Actions publishes releases through the
[EmDash release service](https://docs.emdashcms.com/plugins/creating-plugins/delegated-releases/).
No one logs in for a release.

Changes go to `dev` through pull requests. `main` holds released code.

1. Raise `version` in `package.json` in a pull request to `dev`. Published
   versions cannot change.
2. Open a pull request from `dev` to `main` and merge it.
3. `.github/workflows/tag-release.yml` runs on the merge. If no tag
   `aranx@<version>` exists, it creates the tag and starts
   `.github/workflows/emdash-release.yml` on it. A merge that does not
   change `version` releases nothing.
4. `emdash-release.yml` builds the bundle, attests it, and submits it. A
   release that adds capabilities waits for approval by the publisher.
   Other releases publish at once.
5. Run `pnpm exec emdash-plugin info aranx.com aranx --watch` until the
   registry checks pass.

The run can end with `RELEASE_CONFLICT` although the release is published
(EmDash issue [#4472](https://github.com/emdash-cms/emdash/issues/4472)).
Check the release with `info`, not with the run status.

If `tag-release.yml` fails, push the tag by hand. The tag push starts
`emdash-release.yml`:

```sh
git switch main && git pull
git tag aranx@<version>
git push origin aranx@<version>
```

A release ignores changes to the name, description, keywords, license,
authors, and security contacts in `emdash-plugin.jsonc`. To publish them,
run `pnpm exec emdash-plugin update-package`, check the diff, then run it
again with `--yes`. No release is needed.

### Listing images

The icon and banner on
[plugins.emdashcms.com](https://plugins.emdashcms.com/plugins/@aranx.com/aranx)
come from the latest release, not from the package profile. They are set in
`release.artifacts` in `emdash-plugin.jsonc`. To change an image, replace the
file and cut a new release.

| Slot          | File                | Size                                  |
| ------------- | ------------------- | ------------------------------------- |
| `icon`        | `assets/icon.png`   | 256 x 256                             |
| `banner`      | `assets/banner.png` | 1500 x 500. The site crops it to 3:1. |
| `screenshots` | none yet            | Up to 8, at most 1920 x 1080          |

Each image is a PNG, JPEG, or WebP file of at most 1 MB.

The release action needs the `plugin-directory` input to upload the images.
Before EmDash PR [#4467](https://github.com/emdash-cms/emdash/pull/4467), it
dropped them, so 0.1.4 shipped without images. 0.1.5 is the first release
with them.

### Registry status

`info` shows "waiting for checks" when the registry labeler has no
assessment for a record. It does not mean the record is in a review queue.
The labeler finds records through Jetstream, which reads the Bluesky relay
`bsky.network`. If the relay does not know the PDS, the registry never sees
a release. To check the relay:

```sh
curl "https://bsky.network/xrpc/com.atproto.sync.getHostStatus?hostname=pds.aranx.com"
```

If it returns `HostNotFound`, ask the relay to crawl the PDS, then cut a new
release. Jetstream does not replay old records.

```sh
curl -X POST https://bsky.network/xrpc/com.atproto.sync.requestCrawl \
  -H 'content-type: application/json' --data '{"hostname":"pds.aranx.com"}'
```

"Needs review" means that a person at EmDash must look at the listing. The
JSON output (`info ... --json`) gives the reason codes.
