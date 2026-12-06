#!/usr/bin/env node
const http = require('http');
const fs = require('fs');
const path = require('path');
const { execSync, spawn } = require('child_process');

const PORT = 7432;

// Transpile JSX/TSX using esbuild
async function transpileFile(filePath) {
  const esbuild = require('esbuild');
  const result = await esbuild.transform(fs.readFileSync(filePath, 'utf8'), {
    loader: (filePath.endsWith('.tsx') || filePath.endsWith('.ts')) ? 'tsx' : 'jsx',
    format: 'esm',
    target: 'es2020',
    jsxImportSource: undefined,
    jsx: 'automatic',
    jsxFactory: 'React.createElement',
    jsxFragment: 'React.Fragment',
  });
  return result.code;
}

async function transpileCode(code, loader = 'jsx') {
  const esbuild = require('esbuild');
  const result = await esbuild.transform(code, {
    loader,
    format: 'esm',
    target: 'es2020',
    jsx: 'automatic',
    jsxFactory: 'React.createElement',
    jsxFragment: 'React.Fragment',
  });
  return result.code;
}

// Rewrite bare npm specifiers → absolute esm.sh URLs
function rewriteImports(src) {
  return src
    .replace(/from\s+(["'])(?!https?:\/\/|\.\/|\.\.\/|\/)(.*?)\1/g, (_, q, p) => `from 'https://esm.sh/${p}'`)
    .replace(/import\s+(["'])(?!https?:\/\/|\.\/|\.\.\/|\/)(.*?)\1/g, (_, q, p) => `import 'https://esm.sh/${p}'`);
}

// Return a complete self-mounting ES module — no localhost imports needed at runtime
async function makeRunnableScript(code, fileName) {
  const loader = (fileName.endsWith('.tsx') || fileName.endsWith('.ts')) ? 'tsx' : 'jsx';
  // Rewrite before AND after transform (esbuild adds react/jsx-runtime imports itself)
  let js = await transpileCode(rewriteImports(code), loader);
  js = rewriteImports(js);

  // Find the default export that esbuild normalises to: export { Foo as default }
  const exportMatch = js.match(/export\s*\{[^}]*?(\w+)\s+as\s+default[^}]*?\}/);
  if (!exportMatch) {
    throw new Error(
      'No default export found.\n' +
      'Make sure your component is exported as the default export:\n' +
      '  export default function MyComponent() { ... }'
    );
  }
  const componentName = exportMatch[1];

  // Replace the export statement with a self-mounting IIFE using dynamic imports
  // (dynamic imports can appear anywhere in a module — no syntax restrictions)
  const mountCode = `(async () => {
  try {
    const { createRoot } = await import('https://esm.sh/react-dom@18/client');
    const { default: _R_ } = await import('https://esm.sh/react@18');
    window.React = window.React || _R_;
    const el = document.getElementById('root');
    if (!el) return;
    createRoot(el).render(_R_.createElement(${componentName}));
  } catch (err) {
    const box = document.getElementById('jsx-error');
    if (box) {
      box.style.display = 'block';
      const msg = document.getElementById('jsx-error-msg');
      if (msg) msg.textContent = err.stack || String(err);
    } else {
      console.error('[JSX Runner]', err);
    }
  }
})();`;

  return js.replace(/export\s*\{[^}]*?as\s+default[^}]*?\};?/, mountCode);
}

function shellForFile(jsCode, fileName) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${fileName}</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; background: #fff; }
  #root { min-height: 100vh; }
  #error-overlay {
    display: none;
    position: fixed; inset: 0; background: rgba(0,0,0,0.85);
    color: #fff; z-index: 9999; padding: 2rem; font-family: monospace;
    white-space: pre-wrap; overflow: auto; font-size: 13px;
  }
  #error-overlay h2 { color: #ff6b6b; margin-bottom: 1rem; font-size: 16px; }
  #error-close { position: absolute; top: 1rem; right: 1rem; cursor: pointer; background: #444; border: none; color: #fff; padding: 4px 12px; border-radius: 4px; }
</style>
<script>
window.addEventListener('error', e => {
  document.getElementById('error-overlay').style.display = 'block';
  document.getElementById('error-msg').textContent = e.error ? e.error.stack : e.message;
});
window.addEventListener('unhandledrejection', e => {
  document.getElementById('error-overlay').style.display = 'block';
  document.getElementById('error-msg').textContent = e.reason?.stack || String(e.reason);
});
</script>
</head>
<body>
<div id="error-overlay">
  <h2>Runtime Error</h2>
  <button id="error-close" onclick="this.parentElement.style.display='none'">Close</button>
  <pre id="error-msg"></pre>
</div>
<div id="root"></div>
<script type="importmap">
{
  "imports": {
    "react": "https://esm.sh/react@18",
    "react-dom": "https://esm.sh/react-dom@18",
    "react-dom/client": "https://esm.sh/react-dom@18/client",
    "react/jsx-runtime": "https://esm.sh/react@18/jsx-runtime",
    "react/jsx-dev-runtime": "https://esm.sh/react@18/jsx-dev-runtime"
  }
}
</script>
<script type="module">
import React from 'react';
import { createRoot } from 'react-dom/client';

// Polyfill React globally for legacy usage
window.React = React;

${jsCode}

// Try to mount the default export
const root = createRoot(document.getElementById('root'));
if (typeof exports !== 'undefined' && exports.default) {
  root.render(React.createElement(exports.default));
} else {
  // Find the default export from the module
  root.render(React.createElement(() => React.createElement('div', null, 'No default export found. Make sure your component is the default export.')));
}
</script>
</body>
</html>`;
}

function shellForFileWithExport(jsCode, fileName) {
  // Use a blob URL approach to handle the module's default export
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${fileName}</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; background: #fff; }
  #root { min-height: 100vh; }
  #error-overlay {
    display: none; position: fixed; inset: 0; background: rgba(0,0,0,0.9);
    color: #fff; z-index: 9999; padding: 2rem; font-family: monospace;
    white-space: pre-wrap; overflow: auto; font-size: 13px;
  }
  #error-overlay h2 { color: #ff6b6b; margin-bottom: 1rem; font-size: 16px; }
  #error-close { position: absolute; top: 1rem; right: 1rem; cursor: pointer; background: #555; border: none; color: #fff; padding: 4px 12px; border-radius: 4px; font-size: 13px; }
</style>
</head>
<body>
<div id="error-overlay">
  <h2>Runtime Error</h2>
  <button id="error-close" onclick="this.parentElement.style.display='none'">Close</button>
  <pre id="error-msg"></pre>
</div>
<div id="root"></div>
<script type="importmap">
{
  "imports": {
    "react": "https://esm.sh/react@18",
    "react-dom": "https://esm.sh/react-dom@18",
    "react-dom/client": "https://esm.sh/react-dom@18/client",
    "react/jsx-runtime": "https://esm.sh/react@18/jsx-runtime",
    "react/jsx-dev-runtime": "https://esm.sh/react@18/jsx-dev-runtime"
  }
}
</script>
<script type="module">
import React from 'react';
import { createRoot } from 'react-dom/client';
window.React = React;

window.onerror = (msg, src, line, col, err) => {
  document.getElementById('error-overlay').style.display = 'block';
  document.getElementById('error-msg').textContent = err ? err.stack : msg;
};
window.addEventListener('unhandledrejection', e => {
  document.getElementById('error-overlay').style.display = 'block';
  document.getElementById('error-msg').textContent = e.reason?.stack || String(e.reason);
});

const moduleCode = ${JSON.stringify(jsCode)};
const blob = new Blob([moduleCode], { type: 'application/javascript' });
const url = URL.createObjectURL(blob);

try {
  const mod = await import(url);
  URL.revokeObjectURL(url);
  const Component = mod.default || mod[Object.keys(mod)[0]];
  if (typeof Component !== 'function') {
    throw new Error('No renderable React component found as default export.');
  }
  const root = createRoot(document.getElementById('root'));
  root.render(React.createElement(Component));
} catch (err) {
  document.getElementById('error-overlay').style.display = 'block';
  document.getElementById('error-msg').textContent = err.stack || String(err);
}
</script>
</body>
</html>`;
}


// ── Excalidraw viewer ────────────────────────────────────────────────────────
function makeExcalidrawViewer(rawJson, fileName) {
  let parsed;
  try { parsed = JSON.parse(rawJson); } catch (e) {
    return '<pre style="color:red;padding:2rem;font-family:monospace">Invalid JSON in ' + fileName + ':\n' + e.message + '</pre>';
  }
  const safeData = JSON.stringify(parsed).replace(/<\/script>/gi, '<\\/script>');
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${fileName}</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body, #app { width: 100%; height: 100%; }
  body { font-family: -apple-system, sans-serif; background: #fff; }
  #loading { position: fixed; inset: 0; display: flex; align-items: center; justify-content: center;
    font-size: 14px; color: #888; background: #fff; z-index: 10; }
</style>
</head>
<body>
<div id="loading">Loading Excalidraw\u2026</div>
<div id="app"></div>
<script>window.__EXCALIDRAW_DATA__ = ${safeData};</script>
<script type="module">
import React from 'https://esm.sh/react@18';
import { createRoot } from 'https://esm.sh/react-dom@18/client';
const { Excalidraw } = await import('https://esm.sh/@excalidraw/excalidraw@0.17.6');
const data = window.__EXCALIDRAW_DATA__;
document.getElementById('loading').remove();
createRoot(document.getElementById('app')).render(
  React.createElement(Excalidraw, {
    initialData: {
      elements: data.elements || [],
      appState: Object.assign({ viewModeEnabled: true }, data.appState || {}),
      files: data.files || {},
    },
    viewModeEnabled: true,
  })
);
</script>
</body>
</html>`;
}

// ── Markdown viewer ───────────────────────────────────────────────────────────
function makeMarkdownViewer(source, fileName) {
  const safeSource = JSON.stringify(source);
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${fileName}</title>
<link rel="stylesheet" href="https://cdnjs.cloudflare.com/ajax/libs/github-markdown-css/5.5.1/github-markdown-light.min.css">
<style>
  body { background: #fff; padding: 2rem 1rem; }
  .markdown-body { max-width: 860px; margin: 0 auto; padding: 2rem;
    border: 1px solid #e1e4e8; border-radius: 8px; }
  .file-header { max-width: 860px; margin: 0 auto 1rem;
    font-size: 13px; color: #888; font-family: -apple-system, sans-serif; }
  .file-header strong { color: #111; }
</style>
</head>
<body>
<div class="file-header"><strong>${fileName}</strong></div>
<div class="markdown-body" id="content"></div>
<script src="https://cdnjs.cloudflare.com/ajax/libs/marked/11.1.1/marked.min.js"></script>
<script>
document.getElementById('content').innerHTML = marked.parse(${safeSource}, { gfm: true });
document.querySelectorAll('a').forEach(a => a.target = '_blank');
</script>
</body>
</html>`;
}

// ── JSON viewer ───────────────────────────────────────────────────────────────
function makeJsonViewer(rawJson, fileName) {
  let pretty;
  try { pretty = JSON.stringify(JSON.parse(rawJson), null, 2); }
  catch (_) { pretty = rawJson; }
  const safe = JSON.stringify(pretty);
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${fileName}</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body { font-family: -apple-system, sans-serif; background: #fafafa; }
  .header { background: #111; color: #fff; padding: 10px 18px; font-size: 13px;
    font-family: monospace; letter-spacing: .05em; display: flex; align-items: center; gap: 10px; }
  .badge { background: #333; padding: 2px 8px; border-radius: 4px; font-size: 11px; }
  pre { padding: 1.5rem; overflow: auto; font-size: 13px; line-height: 1.6;
    font-family: 'JetBrains Mono', 'Fira Mono', monospace; background: #fff;
    border: 1px solid #e5e5e5; margin: 1rem; border-radius: 6px; }
  .s { color: #0a3069; } .n { color: #0550ae; } .b { color: #953800; }
  .null { color: #888; } .k { color: #116329; }
</style>
</head>
<body>
<div class="header">${fileName} <span class="badge">JSON</span></div>
<pre id="json"></pre>
<script>
const raw = ${safe};
function syntaxHighlight(json) {
  return json.replace(/("(\\u[a-zA-Z0-9]{4}|\\[^u]|[^\\"])*"(\\s*:)?|\\b(true|false)\\b|-?\\d+(?:\\.\\d*)?(?:[eE][+\\-]?\\d+)?|null)/g, m => {
    let cls = 'n';
    if (/^"/.test(m)) cls = m.endsWith(':') ? 'k' : 's';
    else if (/true|false/.test(m)) cls = 'b';
    else if (/null/.test(m)) cls = 'null';
    return '<span class="' + cls + '">' + m.replace(/</g,'&lt;').replace(/>/g,'&gt;') + '</span>';
  });
}
document.getElementById('json').innerHTML = syntaxHighlight(raw);
</script>
</body>
</html>`;
}

// ── CSV viewer ────────────────────────────────────────────────────────────────
function makeCsvViewer(raw, fileName) {
  function parseCsv(text) {
    const rows = [];
    for (const line of text.trim().split(/\r?\n/)) {
      const cols = []; let cur = '', inQ = false;
      for (let i = 0; i < line.length; i++) {
        const c = line[i];
        if (c === '"') { inQ = !inQ; continue; }
        if (c === ',' && !inQ) { cols.push(cur); cur = ''; continue; }
        cur += c;
      }
      cols.push(cur);
      rows.push(cols);
    }
    return rows;
  }
  const rows = parseCsv(raw);
  const headers = rows[0] || [];
  const body = rows.slice(1);
  const esc = s => String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${fileName}</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body { font-family: -apple-system, sans-serif; background: #fafafa; }
  .header { background: #111; color: #fff; padding: 10px 18px; font-size: 13px;
    font-family: monospace; display: flex; align-items: center; gap: 10px; }
  .badge { background: #333; padding: 2px 8px; border-radius: 4px; font-size: 11px; }
  .stats { font-size: 11px; color: #aaa; }
  .wrap { overflow: auto; padding: 1rem; }
  table { border-collapse: collapse; font-size: 13px; background: #fff;
    border: 1px solid #e5e5e5; min-width: 100%; }
  th { background: #111; color: #fff; padding: 8px 12px; text-align: left;
    font-size: 11px; letter-spacing: .05em; text-transform: uppercase; white-space: nowrap; }
  td { padding: 6px 12px; border-bottom: 1px solid #f0f0f0; white-space: nowrap; }
  tr:last-child td { border-bottom: none; }
  tr:nth-child(even) td { background: #fafafa; }
  tr:hover td { background: #f0f7ff; }
</style>
</head>
<body>
<div class="header">${esc(fileName)} <span class="badge">CSV</span>
  <span class="stats">${body.length} rows \xd7 ${headers.length} cols</span></div>
<div class="wrap"><table>
<thead><tr>${headers.map(h => '<th>' + esc(h) + '</th>').join('')}</tr></thead>
<tbody>${body.map(row => '<tr>' + row.map(c => '<td>' + esc(c) + '</td>').join('') + '</tr>').join('\n')}</tbody>
</table></div>
</body>
</html>`;
}

// ── Source viewer ─────────────────────────────────────────────────────────────
function makeSourceViewer(raw, fileName, renderedUrl) {
  const esc = s => s.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
  const ext = path.extname(fileName).slice(1).toUpperCase() || 'TEXT';
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(fileName)} — source</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body { font-family: -apple-system, sans-serif; background: #1a1a1a; color: #d4d4d4; display: flex; flex-direction: column; height: 100vh; }
  .bar { background: #111; padding: 8px 16px; display: flex; align-items: center; gap: 12px; border-bottom: 1px solid #2a2a2a; flex-shrink: 0; }
  .name { font-family: monospace; font-size: 13px; color: #aaa; }
  .badge { background: #333; color: #888; padding: 2px 8px; border-radius: 4px; font-size: 11px; font-family: monospace; }
  .btn { margin-left: auto; background: #fff; color: #111; border: none; padding: 5px 14px; font-size: 12px; font-weight: 600; letter-spacing: .05em; text-transform: uppercase; cursor: pointer; text-decoration: none; display: inline-block; }
  .btn:hover { background: #4ade80; }
  .btn-copy { background: #222; color: #888; margin-left: 8px; }
  .btn-copy:hover { background: #333; color: #ccc; }
  pre { flex: 1; overflow: auto; padding: 1.5rem; font-family: 'JetBrains Mono','Fira Mono',monospace; font-size: 13px; line-height: 1.6; white-space: pre-wrap; word-break: break-all; }
</style>
</head>
<body>
<div class="bar">
  <span class="name">${esc(fileName)}</span>
  <span class="badge">${ext} SOURCE</span>
  <a class="btn" href="${esc(renderedUrl)}">&#8592; Rendered</a>
  <button class="btn btn-copy" onclick="copySource()">Copy</button>
</div>
<pre id="src">${esc(raw)}</pre>
<script>
function copySource() {
  const text = document.getElementById('src').textContent;
  const btn = document.querySelector('.btn-copy');
  const done = () => { btn.textContent = 'Copied!'; setTimeout(() => btn.textContent = 'Copy', 1500); };
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).then(done).catch(() => { legacyCopy(text); done(); });
  } else { legacyCopy(text); done(); }
}
function legacyCopy(text) {
  const ta = document.createElement('textarea');
  ta.value = text; ta.style.cssText = 'position:fixed;top:-9999px';
  document.body.appendChild(ta); ta.select(); document.execCommand('copy');
  document.body.removeChild(ta);
}
</script>
</body>
</html>`;
}

// Inject a "Source" button into any viewer's HTML
function injectSourceButton(html, sourceUrl) {
  const btn = `<a href="${sourceUrl}" style="position:fixed;top:8px;right:12px;z-index:99999;background:#111;color:#fff;border:none;padding:5px 14px;font-size:12px;font-weight:600;letter-spacing:.05em;text-transform:uppercase;cursor:pointer;text-decoration:none;font-family:-apple-system,sans-serif;" onmouseover="this.style.background='#4ade80';this.style.color='#111'" onmouseout="this.style.background='#111';this.style.color='#fff'">Source</a>`;
  return html.replace('</body>', btn + '\n</body>');
}

// ── SVG viewer ────────────────────────────────────────────────────────────────
function makeSvgViewer(svgSource, fileName) {
  const safeSvg = svgSource.replace(/<script[\s\S]*?<\/script>/gi, '<!-- script removed -->');
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${fileName}</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body { font-family: -apple-system, sans-serif; background: #fafafa;
    min-height: 100vh; display: flex; flex-direction: column; }
  .header { background: #111; color: #fff; padding: 10px 18px; font-size: 13px;
    font-family: monospace; display: flex; align-items: center; gap: 10px; }
  .badge { background: #333; padding: 2px 8px; border-radius: 4px; font-size: 11px; }
  .controls { padding: 8px 16px; display: flex; gap: 8px; background: #fff;
    border-bottom: 1px solid #e5e5e5; align-items: center; }
  button { background: #111; color: #fff; border: none; padding: 4px 12px;
    border-radius: 5px; font-size: 12px; cursor: pointer; }
  button:hover { background: #333; }
  .bg { flex: 1; overflow: auto; display: flex; align-items: center;
    justify-content: center; padding: 2rem; }
  .checker { background-image: linear-gradient(45deg,#e0e0e0 25%,transparent 25%),
    linear-gradient(-45deg,#e0e0e0 25%,transparent 25%),
    linear-gradient(45deg,transparent 75%,#e0e0e0 75%),
    linear-gradient(-45deg,transparent 75%,#e0e0e0 75%);
    background-size:20px 20px; background-position:0 0,0 10px,10px -10px,-10px 0; }
  .dark { background: #222; }
  .white { background: #fff; }
  #svg-wrap svg { max-width: 100%; height: auto; display: block; }
</style>
</head>
<body>
<div class="header">${fileName} <span class="badge">SVG</span></div>
<div class="controls">
  <span style="font-size:12px;color:#888">Background:</span>
  <button onclick="setBg('checker')">Checker</button>
  <button onclick="setBg('white')">White</button>
  <button onclick="setBg('dark')">Dark</button>
</div>
<div class="bg checker" id="bg"><div id="svg-wrap">${safeSvg}</div></div>
<script>function setBg(c){document.getElementById('bg').className='bg '+c;}</script>
</body>
</html>`;
}


const homePage = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>JSX Runner</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; background: #fafafa; color: #111; min-height: 100vh; display: flex; align-items: center; justify-content: center; }
  .card { background: #fff; border: 1px solid #e5e5e5; border-radius: 12px; padding: 2.5rem; max-width: 560px; width: 90%; }
  h1 { font-size: 1.5rem; font-weight: 700; margin-bottom: 0.5rem; }
  p { color: #555; font-size: 0.9rem; margin-bottom: 1.5rem; line-height: 1.6; }
  .section { margin-bottom: 1.5rem; }
  label { display: block; font-size: 0.8rem; font-weight: 600; text-transform: uppercase; letter-spacing: 0.05em; color: #888; margin-bottom: 0.5rem; }
  input[type=text] { width: 100%; padding: 0.6rem 0.8rem; border: 1px solid #ddd; border-radius: 7px; font-size: 0.9rem; outline: none; transition: border 0.15s; }
  input[type=text]:focus { border-color: #111; }
  button { background: #111; color: #fff; border: none; border-radius: 7px; padding: 0.6rem 1.4rem; font-size: 0.9rem; font-weight: 600; cursor: pointer; transition: background 0.15s; }
  button:hover { background: #333; }
  .drop-zone { border: 2px dashed #ddd; border-radius: 9px; padding: 2.5rem 1rem; text-align: center; color: #aaa; font-size: 0.9rem; cursor: pointer; transition: border-color 0.15s, background 0.15s; }
  .drop-zone.drag-over { border-color: #111; background: #f5f5f5; color: #555; }
  .drop-zone input { display: none; }
  .or { text-align: center; color: #ccc; font-size: 0.8rem; margin: 1rem 0; }
  code { background: #f4f4f4; padding: 2px 6px; border-radius: 4px; font-family: monospace; font-size: 0.85em; }
  .hint { font-size: 0.78rem; color: #999; margin-top: 0.75rem; line-height: 1.5; }
</style>
</head>
<body>
<div class="card">
  <h1>JSX Runner</h1>
  <p>Open any <code>.jsx</code>, <code>.tsx</code>, <code>.js</code>, or <code>.ts</code> React file in the browser. No build step required.</p>

  <div class="section">
    <label>File Path</label>
    <div style="display:flex;gap:0.5rem">
      <input type="text" id="filepath" placeholder="/Users/you/project/Component.jsx" />
      <button onclick="openByPath()">Open</button>
    </div>
    <div class="hint">
      Or from the terminal: <code>jsx /path/to/file.jsx</code>
    </div>
  </div>

  <div class="or">— or —</div>

  <div class="section">
    <label>Drop a file</label>
    <div class="drop-zone" id="dropzone" onclick="document.getElementById('fileinput').click()">
      Drop <code>.jsx</code> / <code>.tsx</code> / <code>.js</code> / <code>.ts</code> here, or click to browse
      <input type="file" id="fileinput" accept=".jsx,.tsx,.js,.ts" onchange="uploadFile(this.files[0])" />
    </div>
  </div>
</div>

<script>
function openByPath() {
  const p = document.getElementById('filepath').value.trim();
  if (!p) return;
  window.open('/run?file=' + encodeURIComponent(p), '_blank');
}
document.getElementById('filepath').addEventListener('keydown', e => {
  if (e.key === 'Enter') openByPath();
});

const dz = document.getElementById('dropzone');
dz.addEventListener('dragover', e => { e.preventDefault(); dz.classList.add('drag-over'); });
dz.addEventListener('dragleave', () => dz.classList.remove('drag-over'));
dz.addEventListener('drop', e => {
  e.preventDefault();
  dz.classList.remove('drag-over');
  const file = e.dataTransfer.files[0];
  if (file) uploadFile(file);
});

async function uploadFile(file) {
  if (!file) return;
  const code = await file.text();
  const form = new FormData();
  form.append('code', code);
  form.append('name', file.name);
  const resp = await fetch('/upload', { method: 'POST', body: form });
  if (resp.ok) {
    const { id } = await resp.json();
    window.open('/preview/' + id, '_blank');
  }
}
</script>
</body>
</html>`;

// In-memory store for uploaded snippets
const snippets = new Map();
let snippetCounter = 0;

// /run?file= reads any local file, so only answer loopback Host headers (blocks DNS rebinding).
const ALLOWED_HOSTS = new Set([`localhost:${PORT}`, `127.0.0.1:${PORT}`, `[::1]:${PORT}`]);

const server = http.createServer(async (req, res) => {
  if (!ALLOWED_HOSTS.has(String(req.headers.host || '').toLowerCase())) {
    res.writeHead(403); res.end('Forbidden'); return;
  }
  const url = new URL(req.url, `http://localhost:${PORT}`);

  // Home page
  if (url.pathname === '/' || url.pathname === '') {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(homePage);
    return;
  }

  // Run file by path
  if (url.pathname === '/run') {
    const filePath = url.searchParams.get('file');
    if (!filePath) {
      res.writeHead(400); res.end('Missing ?file= parameter'); return;
    }
    if (!fs.existsSync(filePath)) {
      res.writeHead(404); res.end(`File not found: ${filePath}`); return;
    }
    const ext = path.extname(filePath).toLowerCase();
    const fileName = path.basename(filePath);
    const isSource = url.searchParams.get('source') === '1';
    const renderedUrl = '/run?file=' + encodeURIComponent(filePath);
    const sourceUrl = renderedUrl + '&source=1';
    try {
      let html;
      if (isSource) {
        html = makeSourceViewer(fs.readFileSync(filePath, 'utf8'), fileName, renderedUrl);
      } else if (ext === '.excalidraw') {
        html = injectSourceButton(makeExcalidrawViewer(fs.readFileSync(filePath, 'utf8'), fileName), sourceUrl);
      } else if (ext === '.md' || ext === '.markdown') {
        html = injectSourceButton(makeMarkdownViewer(fs.readFileSync(filePath, 'utf8'), fileName), sourceUrl);
      } else if (ext === '.json') {
        html = injectSourceButton(makeJsonViewer(fs.readFileSync(filePath, 'utf8'), fileName), sourceUrl);
      } else if (ext === '.csv') {
        html = injectSourceButton(makeCsvViewer(fs.readFileSync(filePath, 'utf8'), fileName), sourceUrl);
      } else if (ext === '.svg') {
        html = injectSourceButton(makeSvgViewer(fs.readFileSync(filePath, 'utf8'), fileName), sourceUrl);
      } else {
        const js = await transpileFile(filePath);
        html = injectSourceButton(shellForFileWithExport(js, fileName), sourceUrl);
      }
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(html);
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'text/html' });
      res.end(`<pre style="color:red;padding:2rem;font-family:monospace">Error:\n${err.message}</pre>`);
    }
    return;
  }

  // Upload code snippet
  if (url.pathname === '/upload' && req.method === 'POST') {
    let body = '';
    req.on('data', c => body += c);
    req.on('end', async () => {
      try {
        // Parse multipart form data (simple approach)
        const boundary = req.headers['content-type'].split('boundary=')[1];
        const parts = parseParts(body, boundary);
        const code = parts.code || '';
        const name = parts.name || 'component.jsx';
        const loader = (name.endsWith('.tsx') || name.endsWith('.ts')) ? 'tsx' : 'jsx';
        const js = await transpileCode(code, loader);
        const id = ++snippetCounter;
        snippets.set(String(id), { js, name });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id }));
      } catch (err) {
        res.writeHead(500); res.end(err.message);
      }
    });
    return;
  }

  // CORS helper for extension requests from file:// pages
  const setCors = () => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  };

  // Handle CORS preflight
  if (req.method === 'OPTIONS') { setCors(); res.writeHead(204); res.end(); return; }

  // POST /script — returns a complete self-mounting ES module string.
  // All imports are rewritten to absolute esm.sh URLs — no localhost imports at runtime.
  // Used by the Chrome extension to inline-execute JSX from file:// pages.
  if (url.pathname === '/script' && req.method === 'POST') {
    setCors();
    let body = '';
    req.on('data', c => body += c);
    req.on('end', async () => {
      try {
        const { code, fileName = 'component.jsx' } = JSON.parse(body);
        const script = await makeRunnableScript(code, fileName);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ script }));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
    });
    return;
  }

  // Preview uploaded snippet
  if (url.pathname.startsWith('/preview/')) {
    const id = url.pathname.split('/preview/')[1];
    const snippet = snippets.get(id);
    if (!snippet) { res.writeHead(404); res.end('Not found'); return; }
    const html = shellForFileWithExport(snippet.js, snippet.name);
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(html);
    return;
  }

  res.writeHead(404); res.end('Not found');
});

function parseParts(body, boundary) {
  const result = {};
  if (!boundary) return result;
  const parts = body.split('--' + boundary);
  for (const part of parts) {
    const match = part.match(/Content-Disposition: form-data; name="([^"]+)"(?:; filename="([^"]*)")?\r\n\r\n([\s\S]*?)\r\n$/);
    if (match) {
      result[match[1]] = match[3];
    }
  }
  return result;
}

server.listen(PORT, process.env.JSX_RUNNER_HOST || '127.0.0.1', () => {
  console.log(`JSX Runner running at http://localhost:${PORT}`);
});
