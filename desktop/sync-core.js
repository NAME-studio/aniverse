const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const out = path.join(__dirname, 'app');

fs.rmSync(path.join(out, 'data'), { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });
fs.copyFileSync(path.join(root, 'index.html'), path.join(out, 'index.html'));
const dataSrc = path.join(root, 'data');
if (fs.existsSync(dataSrc)) fs.cpSync(dataSrc, path.join(out, 'data'), { recursive: true });
console.log('Aniverse core synced → desktop/app');
