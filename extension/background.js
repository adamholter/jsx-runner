// Intercept file:// navigations and redirect to the local JSX Runner server.
const HANDLED_EXTENSIONS = [
  '.jsx', '.tsx', '.js', '.ts',
  '.excalidraw',
  '.md', '.markdown',
  '.json',
  '.csv',
  '.svg',
];

chrome.webNavigation.onBeforeNavigate.addListener(
  (details) => {
    if (details.frameId !== 0) return; // main frame only

    const { url, tabId } = details;
    const bare = url.split('?')[0].toLowerCase();
    if (!HANDLED_EXTENSIONS.some(ext => bare.endsWith(ext))) return;

    try {
      const filePath = decodeURIComponent(new URL(url).pathname);
      const runUrl = 'http://localhost:7432/run?file=' + encodeURIComponent(filePath);
      chrome.tabs.update(tabId, { url: runUrl });
    } catch (e) {
      console.error('[JSX Runner]', e);
    }
  },
  { url: [{ schemes: ['file'] }] }
);
