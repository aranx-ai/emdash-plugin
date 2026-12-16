# Changelog

## Unreleased

### Added

- The entry editor has an **Aranx** panel that lists the plugin's last 10
  imports and updates of the entry, with their times. EmDash records no
  author for a sandboxed plugin's writes, so the revision history shows
  them as "Unknown author", and editors could not tell who changed an
  entry. No new capability.

## 0.2.5

### Fixed

- A later Aranx import could overwrite an editor's work or publish a
  pending draft. The plugin now skips updates and publication if the
  EmDash entry version changed, the entry is scheduled in EmDash, or the
  link has no saved version. This includes existing links from earlier
  releases. Check **Recent sync activity** for skipped changes. Aranx shows
  the reason on the article page for a skipped update and for a skipped
  publish it asked for, until the plugin writes the entry again. A link
  recovered after an interrupted create gets no write permission, like a
  link from an earlier release.

## 0.2.4

### Fixed

- Imports no longer stop halfway. EmDash waits 5 seconds for a hook by
  default, and an import that uploads a featured image and creates the
  entry often took longer. EmDash then logged a `HookTimeoutError` and
  retried the task while the first run kept going. The cron hook now asks
  for 25 seconds. On one site, 17 tasks timed out in 7 days, and two of the
  timeouts left a duplicate entry.

## 0.2.3

### Fixed

- A retry finds the entry that a failed run created on sites with
  scheduled posts. The search read the newest entries by creation date, and
  scheduled posts can have a creation date in the future, so they filled
  the search. The search now reads drafts only.

## 0.2.2

### Fixed

- Aranx shows the plugin version that the site runs. Every call to the
  Aranx API now sends `User-Agent: Aranx-EmDash-Plugin/<version>`, and Aranx
  stores the version when it changes. Before, Aranx stored the version only
  when the site connected or rotated its keys, so it kept showing an old
  version after an update. The header adds no request: the feed fetch every
  15 minutes carries it.

## 0.2.1

### Fixed

- An Aranx article no longer gets a second EmDash entry when an import task
  fails after it creates the entry. This happened when EmDash retried the
  task, when the feed task and a webhook task ran for the same article, or
  when a run that EmDash had given up on finished later. The import now
  claims the article record before it creates the entry, and links the entry
  with a conditional write.
- A retry links the entry that the failed run created and does not upload
  the featured image again.
- A failed task logs the error message, code, and stack, with the task name
  and the run time. EmDash logged only the error object before.
- An article deleted in Aranx while its import was unfinished moves the
  unlinked entry to the trash.

Sites that have duplicate entries from 0.2.0 keep them. Move the extra
entries to the trash in the EmDash admin. The article link in the activity
list of the Aranx admin page opens the entry to keep.
