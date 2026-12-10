// Which page of the host site the visitor is reading. The iframe cannot read
// the host page, so the loader tells it (loader.js sharePage), and the fetch
// wrapper passes it to Onyx as additional_context on each chat turn. Onyx adds
// that to the model's input without storing it in the chat history.

const PAGE_MESSAGE = 'chat:page';
const MAX_URL_LENGTH = 2000;
const MAX_TITLE_LENGTH = 200;

function parseWebUrl(value) {
  if (typeof value !== 'string' || value.length > MAX_URL_LENGTH) return null;
  let url;
  try {
    url = new URL(value);
  } catch (err) {
    // The URL constructor throws a TypeError for anything that is not a URL.
    if (err instanceof TypeError) return null;
    throw err;
  }
  return url.protocol === 'http:' || url.protocol === 'https:' ? url : null;
}

function pageFrom(data) {
  if (!data || typeof data !== 'object' || data.type !== PAGE_MESSAGE) return null;
  const url = parseWebUrl(data.url);
  if (!url) return null;
  const title = typeof data.title === 'string' ? data.title.trim().slice(0, MAX_TITLE_LENGTH) : '';
  return { url: url.href, title };
}

export function installPageContext(win = window) {
  let page = null;
  function onMessage(event) {
    // Any window can postMessage into the widget; only its host page knows
    // what the visitor is reading.
    if (event.source !== win.parent) return;
    const next = pageFrom(event.data);
    if (next) page = next;
  }
  win.addEventListener('message', onMessage);
  return {
    current: () => page,
    uninstall: () => win.removeEventListener('message', onMessage),
  };
}

export function describePage({ url, title }) {
  const named = title ? `"${title}" at ${url}` : url;
  return (
    `The visitor is reading this page of the website: ${named}. ` +
    'When the question is about this page or what the visitor is reading, ' +
    'open that address to read it.'
  );
}
