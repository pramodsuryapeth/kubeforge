/**
 * Frontend-local entry point for the documentation screenshot copy step.
 *
 * In a normal checkout this forwards to the project-root script so `npm run dev`
 * and `npm run build` stay in sync with the screenshots in docs/. In Docker
 * builds the build context is only `frontend/`, so that root script is not
 * available; the images already committed under public/docs/reference/ are
 * used instead. This keeps `npm run build` working in both layouts.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const frontendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const rootScript = path.resolve(frontendRoot, '..', 'scripts', 'copy-doc-reference-images.mjs');

if (fs.existsSync(rootScript)) {
  await import(pathToFileURL(rootScript).href);
} else {
  const destination = path.join(frontendRoot, 'public', 'docs', 'reference');
  const existing = fs.existsSync(destination)
    ? fs.readdirSync(destination).filter((name) => /\.(png|jpe?g|webp|gif)$/i.test(name)).length
    : 0;
  console.log(
    existing
      ? `Using ${existing} documentation screenshot(s) already in public/docs/reference/ (root copy script unavailable in this build context).`
      : 'Documentation screenshots not found; skipping the copy step (root copy script unavailable in this build context).'
  );
}
