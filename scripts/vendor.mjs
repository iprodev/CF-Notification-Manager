// Copies third-party browser files into public/vendor so the admin panel
// needs no CDN (and can run under a strict Content-Security-Policy).
import { copyFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const out = join(root, 'public', 'vendor');
mkdirSync(out, { recursive: true });

const files = [
  ['alpinejs/dist/cdn.min.js', 'alpine.min.js'],
  ['quill/dist/quill.js', 'quill.js'],
  ['quill/dist/quill.snow.css', 'quill.snow.css'],
  ['dompurify/dist/purify.min.js', 'purify.min.js'],
];

for (const [from, to] of files) {
  copyFileSync(join(root, 'node_modules', from), join(out, to));
}
console.log(`vendor: copied ${files.length} files to public/vendor`);
