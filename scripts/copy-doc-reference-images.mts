/**
 * Copies the screenshots supplied for the documentation into the frontend's public folder.
 * Files are copied byte-for-byte: no resizing, recoding, cropping or colour changes.
 *
 * Source folders (project root):
 *   doc refrence images/   (exact spelling supplied by the user)
 *   doc reference images/  (spelling fallback)
 *   docs/                  (temporary working folder for supplied screenshots)
 *
 * Destination:
 *   frontend/public/docs/reference/
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const docsSource = path.join(root, 'docs');
const sources = [
  path.join(root, 'doc refrence images'),
  path.join(root, 'doc reference images'),
  docsSource,
];
const destination = path.join(root, 'frontend', 'public', 'docs', 'reference');
const imagePattern = /\.(png|jpe?g|webp|gif)$/i;

// The screenshots supplied in docs/ were saved with timestamp names. The docs
// reference descriptive names, so keep the bytes but give them stable URLs.
const suppliedNames = {
  'Screenshot from 2026-11-27 22-16-30.png': 'workspace.png',
  'Screenshot from 2026-11-27 22-16-44.png': 'project-types.png',
  'Screenshot from 2026-11-27 22-17-26.png': 'vault.png',
  'Screenshot from 2026-11-27 22-17-42.png': 'vault-add-credential.png',
  'Screenshot from 2026-11-27 22-17-54.png': 'choose-project-type.png',
  'Screenshot from 2026-11-27 22-18-23.png': 'new-project.png',
  'Screenshot from 2026-11-27 22-18-31.png': 'kubernetes-hosts.png',
  'Screenshot from 2026-11-27 22-18-47.png': 'kerberos-setup.png',
  'Screenshot from 2026-11-27 22-18-57.png': 'software-project-form.png',
  'Screenshot from 2026-11-27 22-19-45.png': 'project-kubernetes.png',
  'Screenshot from 2026-11-27 22-23-12.png': 'project-kerberos.png',
  'Screenshot from 2026-11-27 22-23-55.png': 'project-software.png',
};

fs.mkdirSync(destination, { recursive: true });

let copied = 0;
for (const source of sources) {
  if (!fs.existsSync(source)) continue;
  for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
    if (!entry.isFile() || !imagePattern.test(entry.name)) continue;
    const targetName = source === docsSource && suppliedNames[entry.name]
      ? suppliedNames[entry.name]
      : entry.name;
    fs.copyFileSync(path.join(source, entry.name), path.join(destination, targetName));
    copied += 1;
    console.log(`copied ${entry.name} -> ${targetName}`);
  }
}

const existing = fs.readdirSync(destination).filter((name) => imagePattern.test(name)).length;

if (copied === 0 && existing === 0) {
  console.warn('Documentation screenshots not found yet. Add them to "doc refrence images/" or "docs/" in the project root.');
} else if (copied === 0) {
  console.log(`Using ${existing} screenshot(s) already in frontend/public/docs/reference/.`);
} else {
  console.log(`Copied ${copied} screenshot(s) without modification.`);
}
