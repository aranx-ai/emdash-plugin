import { aroundEach } from 'vitest';
import {
    createPluginRuntimeTestHost,
    type PluginRuntimeTestHost
} from '@emdash-cms/plugin-test';

// Each host migrates a fresh D1 database. CI took up to 12.8 s for a
// runtime test, with the plugin still loading after the 5 s test deadline.
// Give setup its own clock and keep the normal deadline for assertions.
export function useRuntimeHost(url: string) {
    let host: PluginRuntimeTestHost;
    let running: Promise<void> | undefined;

    aroundEach(async (runTest) => {
        host = await createPluginRuntimeTestHost({ site: { url } });
        try {
            await runTest();
        } finally {
            // Vitest can time out without stopping the test. dispose() resets
            // all bindings, so even the scheduled sweep must finish first.
            if (running) await Promise.allSettled([running]);
            running = undefined;
            try {
                await host.waitForDeferredTasks();
            } finally {
                await host.dispose();
            }
        }
    }, 20_000);

    return function withHost<Args extends unknown[]>(
        test: (current: PluginRuntimeTestHost, ...args: Args) => Promise<void>
    ) {
        return (...args: Args) => (running = test(host, ...args));
    };
}
