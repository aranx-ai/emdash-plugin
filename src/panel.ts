import type { PluginContext } from 'emdash/plugin';
import { articles, type EntryWrite } from './store';

type Block = Record<string, unknown>;

/** `admin.editorPanels[].id` in `emdash-plugin.jsonc`. */
export const PANEL_ID = 'aranx';

const WRITE_LABELS: Record<EntryWrite['kind'], string> = {
    imported: 'Imported from Aranx',
    updated: 'Updated from Aranx'
};

/**
 * The Aranx panel in the entry editor. EmDash records no author for the
 * writes of a sandboxed plugin, so the revision history shows them as
 * "Unknown author". The panel lists the plugin's writes to the entry, so an
 * editor can tell which revisions came from Aranx. 1 call.
 */
export async function handleEditorPanel(
    ctx: PluginContext,
    entry: { collection: string; id: string } | null
): Promise<{ blocks: Block[] }> {
    const found = entry
        ? await articles(ctx).findByEntry(entry.collection, entry.id)
        : null;
    if (!found) {
        return {
            blocks: [
                { type: 'context', text: 'This entry did not come from Aranx.' }
            ]
        };
    }
    const { writes } = found.record;
    const blocks: Block[] = [
        {
            type: 'table',
            block_id: 'writes',
            page_action_id: 'writes_page',
            columns: [
                { key: 'change', label: 'Change' },
                { key: 'at', label: 'When', format: 'relative_time' }
            ],
            rows: writes.map((write) => ({
                change: WRITE_LABELS[write.kind],
                at: write.at
            })),
            empty_text: 'No change from Aranx recorded yet.'
        }
    ];
    if (writes.length > 0) {
        blocks.push({
            type: 'context',
            text: 'The revision history shows these changes as "Unknown author".'
        });
    }
    return { blocks };
}
