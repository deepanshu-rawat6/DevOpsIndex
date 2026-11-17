import { defineConfig } from 'astro/config';
import tailwindcss from '@tailwindcss/vite';
import sitemap from '@astrojs/sitemap';

// Canonical URLs and the sitemap need the production origin. Set SITE_URL, or
// rely on Vercel's VERCEL_PROJECT_PRODUCTION_URL; without either both are skipped.
const site = process.env.SITE_URL
  ?? (process.env.VERCEL_PROJECT_PRODUCTION_URL ? `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}` : undefined);

export default defineConfig({
  site,
  integrations: site ? [sitemap()] : [],
  vite: {
    plugins: [tailwindcss()],
    build: {
      rollupOptions: {
        // pagefind assets are generated post-build — they don't exist at compile time
        external: [/\/pagefind\//],
      },
    },
  },
});
