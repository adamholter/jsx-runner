(async () => {
  // Chrome renders file:// text files with content in <body> or a <pre> child
  const source = (document.body.innerText || document.body.textContent || '').trim();
  if (!source) return;

  const fileName = location.pathname.split('/').pop();
  if (!fileName.endsWith('.jsx') && !fileName.endsWith('.tsx')) return;

  // Rebuild page DOM from scratch
  const style = document.createElement('style');
  style.textContent = `
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
    #root { min-height: 100vh; }
    #jsx-error {
      display: none; position: fixed; inset: 0; background: rgba(0,0,0,.92);
      color: #fff; z-index: 9999; padding: 2rem; font-family: monospace;
      white-space: pre-wrap; overflow: auto; font-size: 13px;
    }
    #jsx-error h2 { color: #ff6b6b; margin-bottom: 1rem; font-size: 14px; font-family: sans-serif; }
    #jsx-error button { background: #444; border: none; color: #fff; padding: 4px 12px;
      border-radius: 4px; cursor: pointer; margin-bottom: 1rem; font-size: 12px; }
  `;

  document.head.textContent = '';
  const meta = document.createElement('meta'); meta.charset = 'UTF-8';
  const vp = document.createElement('meta'); vp.name = 'viewport'; vp.content = 'width=device-width,initial-scale=1';
  const title = document.createElement('title'); title.textContent = fileName;
  document.head.append(meta, vp, title, style);

  document.body.textContent = '';
  const root = document.createElement('div'); root.id = 'root';
  const errBox = document.createElement('div'); errBox.id = 'jsx-error';
  const errH2 = document.createElement('h2'); errH2.textContent = 'Error';
  const errBtn = document.createElement('button'); errBtn.textContent = 'Dismiss';
  errBtn.onclick = () => { errBox.style.display = 'none'; };
  const errPre = document.createElement('pre'); errPre.id = 'jsx-error-msg';
  errBox.append(errH2, errBtn, errPre);
  document.body.append(root, errBox);

  function showError(msg) {
    errBox.style.display = 'block';
    errPre.textContent = msg;
  }

  // Route the transpile request through the background service worker.
  // Content scripts on file:// pages can't fetch http://localhost directly
  // (CORS blocks null-origin requests), but the service worker can.
  let script;
  try {
    const data = await new Promise((resolve, reject) => {
      chrome.runtime.sendMessage({ action: 'transpile', code: source, fileName }, response => {
        if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message));
        else resolve(response);
      });
    });
    if (!data) throw new Error('No response from background worker');
    if (data.error) throw new Error(data.error);
    script = data.script;
  } catch (err) {
    const isOffline = err.message.includes('fetch') || err.message.includes('NetworkError') || err.message.includes('connect');
    showError(isOffline
      ? 'JSX Runner server is not running at http://localhost:7432\n\nCheck the service:\n  launchctl list | grep jsx-runner'
      : 'Transpile error:\n' + err.message
    );
    return;
  }

  // Inject the self-mounting module directly into the page.
  // It uses only absolute https:// imports (esm.sh) — no localhost URLs needed.
  // Injecting via DOM means it runs in the page's main world, not the extension's isolated world.
  const scriptEl = document.createElement('script');
  scriptEl.type = 'module';
  scriptEl.textContent = script;
  document.head.appendChild(scriptEl);
})();
