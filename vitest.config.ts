import { defineConfig } from 'vitest/config';

export default defineConfig({
    test: {
        globals: true,
        testTimeout: 30000,
        hookTimeout: 30000,
        // Supabase edge functions use Deno-style HTTPS imports and are tested with Deno, not Vitest.
        exclude: ['**/node_modules/**', '**/dist/**', 'supabase/**'],
    },
});
