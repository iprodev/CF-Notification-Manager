// Copies third-party browser files into public/vendor so the admin panel
// needs no CDN (and can run under a strict Content-Security-Policy), and the
// JavaScript SDK into public/sdk (plus its service worker as /sw.js).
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

// The JavaScript SDK and its push service worker, served by the deployment itself.
const sdkOut = join(root, 'public', 'sdk');
mkdirSync(sdkOut, { recursive: true });
const sdk = join(root, 'sdk', 'javascript');
for (const name of ['NotificationClient.js', 'NotificationClient.d.ts', 'push-sw.js']) {
  copyFileSync(join(sdk, name), join(sdkOut, name));
}
copyFileSync(join(sdk, 'push-sw.js'), join(root, 'public', 'sw.js'));
console.log(`vendor: copied ${files.length} files to public/vendor and the JS SDK to public/sdk`);
