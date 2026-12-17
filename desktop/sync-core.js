const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const out = path.join(__dirname, 'app');

fs.rmSync(path.join(out, 'data'), { recursive: true, force: true });
fs.rmSync(path.join(out, 'vendor'), { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });
fs.copyFileSync(path.join(root, 'index.html'), path.join(out, 'index.html'));
const dataSrc = path.join(root, 'data');
if (fs.existsSync(dataSrc)) fs.cpSync(dataSrc, path.join(out, 'data'), { recursive: true });
const hlsSrc = path.join(__dirname, 'node_modules', 'hls.js', 'dist', 'hls.min.js');
if (fs.existsSync(hlsSrc)) {
  fs.mkdirSync(path.join(out, 'vendor'), { recursive: true });
  fs.copyFileSync(hlsSrc, path.join(out, 'vendor', 'hls.min.js'));
} else {
  console.error('hls.js not found in node_modules; run npm install');
  process.exit(1);
}
console.log('Aniverse core synced → desktop/app');
