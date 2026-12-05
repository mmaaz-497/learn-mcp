// Wrangler bundles .html files as plain text, so an import gives a string.
// This tells TypeScript the same thing (src/widgets.ts imports the built widgets).
declare module "*.html" {
  const html: string;
  export default html;
}
