import { aroundEach } from 'vitest';
import {
    createPluginRuntimeTestHost,
    type PluginRuntimeTestHost
} from '@emdash-cms/plugin-test';

type RunState = { host: PluginRuntimeTestHost; running?: Promise<void> };

// Each host migrates a fresh D1 database. CI took up to 12.8 s for a
// runtime test, with the plugin still loading after the 5 s test deadline.
// Give setup its own clock and keep the normal deadline for assertions.
export function useRuntimeHost(url: string) {
    let current: RunState | undefined;
    let settled: Promise<void> = Promise.resolve();

    aroundEach(async (runTest) => {
        // Vitest can time out a hook or a test without stopping it. Start
        // each setup only after the previous run has disposed its host, and
        // keep each host in its own state so a late run cleans up only its own.
        const prior = settled;
        let release!: () => void;
        settled = new Promise((resolve) => (release = resolve));
        try {
            await prior;
            const state: RunState = {
                host: await createPluginRuntimeTestHost({ site: { url } })
            };
            current = state;
            try {
                await runTest();
            } finally {
                if (current === state) current = undefined;
                // dispose() resets all bindings, so even the scheduled sweep
                // must finish first.
                if (state.running) await Promise.allSettled([state.running]);
                try {
                    await state.host.waitForDeferredTasks();
                } finally {
                    await state.host.dispose();
                }
            }
        } finally {
            release();
        }
    }, 20_000);

    return function withHost<Args extends unknown[]>(
        test: (current: PluginRuntimeTestHost, ...args: Args) => Promise<void>
    ) {
        return (...args: Args) => {
            const state = current;
            if (!state) throw new Error('The runtime host is not ready.');
            return (state.running = test(state.host, ...args));
        };
    };
}
