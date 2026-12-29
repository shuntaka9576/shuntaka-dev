// Compiles apps/web/src/app/globals.css the way `next build` does and prints the CSS.
// It loads apps/web/postcss.config.mjs and resolves its plugins from apps/web, so the preview
// gets the same Tailwind theme, preflight and utilities as production, from the same versions.
// Run by build.rs and, with --root, by the server (src/css.rs). No package of its own is needed.
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { readFile } from 'node:fs/promises';

const webDir = resolve(import.meta.dirname, '../../../apps/web');
const input = join(webDir, 'src/app/globals.css');

// next build runs in apps/web with NODE_ENV=production: @tailwindcss/postcss scans sources
// from the working directory and optimizes only in production
process.chdir(webDir);
process.env.NODE_ENV = 'production';

const requireFromWeb = createRequire(join(webDir, 'package.json'));
const { default: config } = await import(pathToFileURL(join(webDir, 'postcss.config.mjs')).href);
const plugins = Object.entries(config.plugins).map(([name, options]) =>
  requireFromWeb(name)(options),
);
// apps/web has no postcss of its own: next build runs the plugins with the one next depends on
const postcss = createRequire(requireFromWeb.resolve('next'))('postcss');

const result = await postcss(plugins).process(await readFile(input, 'utf8'), { from: input });
process.stdout.write(result.css);
