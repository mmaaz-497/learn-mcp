/**
 * Builds every widget in widgets/ into ONE self-contained HTML file each,
 * in dist/widgets/<name>.html. The Worker imports those files as text and
 * serves them as ui:// resources (see src/widgets.ts).
 *
 * Why one file per widget, with everything inlined: the host renders a widget
 * in a sandboxed iframe whose Content Security Policy blocks scripts from other
 * origins by default. A <script src="..."> pointing anywhere would be refused
 * and the widget would show as a blank box. So React, the ext-apps App class,
 * our code and our CSS all go inside the HTML itself.
 *
 * Why a loop instead of one Vite build with several inputs: inlining needs a
 * single JavaScript chunk per page, and a multi-page build would share chunks
 * between pages. Building each widget on its own keeps every file standalone.
 *
 * Run with `npm run build:widgets`. `dev`, `test` and `deploy` run it first.
 */
import { resolve } from "node:path";
import { build } from "vite";
import react from "@vitejs/plugin-react";
import { viteSingleFile } from "vite-plugin-singlefile";

// One folder per widget, each with an index.html and a main.tsx.
const WIDGETS = ["orders-table", "sales-chart", "order-form", "task-status", "sales-dashboard", "plan-usage"];

const root = resolve(import.meta.dirname, "..");

for (const name of WIDGETS) {
  await build({
    // Each widget's folder is its own small Vite project.
    root: resolve(root, "widgets", name),
    configFile: false,
    logLevel: "warn",
    plugins: [react(), viteSingleFile()],
    build: {
      outDir: resolve(root, "dist", "widgets", name),
      emptyOutDir: true,
      // Small enough to read in a diff is not the goal, small enough for a
      // chat is: minify, and no source maps inside a file the host downloads.
      minify: true,
      sourcemap: false,
    },
  });
  console.log(`Built widget: dist/widgets/${name}/index.html`);
}
