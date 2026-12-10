import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { boot, sharePage, WIDGET_ORIGIN_ATTR } from './loader.js';

const ORIGIN = 'https://chat.example';

function addScriptTag(attrs = {}) {
  const script = document.createElement('script');
  script.src = `${ORIGIN}/loader.js`;
  script.setAttribute('data-onyx', 'https://onyx.example');
  script.setAttribute('data-persona', '12');
  for (const [k, v] of Object.entries(attrs)) script.setAttribute(k, v);
  document.body.appendChild(script);
  return script;
}

beforeEach(() => {
  document.body.innerHTML = '';
});

afterEach(() => {
  document.body.innerHTML = '';
});

describe('boot', () => {
  it('injects exactly one iframe carrying the demo config', () => {
    boot(addScriptTag());
    const frames = document.querySelectorAll('iframe');
    expect(frames.length).toBe(1);
    const url = new URL(frames[0].src);
    expect(url.origin + url.pathname).toBe(`${ORIGIN}/widget.html`);
    expect(url.searchParams.get('persona')).toBe('12');
    expect(url.searchParams.get('onyx')).toBe('https://onyx.example');
  });

  it('is idempotent when a site includes the script twice', () => {
    // Copy-pasted snippets happen; two launchers on one page is a visible bug.
    boot(addScriptTag());
    boot(addScriptTag());
    expect(document.querySelectorAll('iframe').length).toBe(1);
  });

  it('does nothing without a persona rather than guessing', () => {
    const script = addScriptTag();
    script.removeAttribute('data-persona');
    boot(script);
    expect(document.querySelectorAll('iframe').length).toBe(0);
  });

  it('positions on the right by default and honours data-position', () => {
    boot(addScriptTag());
    expect(document.querySelector('iframe').style.right).not.toBe('');

    document.body.innerHTML = '';
    boot(addScriptTag({ 'data-position': 'left' }));
    expect(document.querySelector('iframe').style.left).not.toBe('');
  });

  it('starts collapsed to launcher size', () => {
    boot(addScriptTag());
    const frame = document.querySelector('iframe');
    expect(parseInt(frame.style.width, 10)).toBeLessThan(200);
    expect(parseInt(frame.style.height, 10)).toBeLessThan(200);
  });
});

describe('postMessage handling', () => {
  function send(data, origin = ORIGIN) {
    window.dispatchEvent(new MessageEvent('message', { data, origin }));
  }

  it('expands the iframe when the widget opens', () => {
    boot(addScriptTag());
    const frame = document.querySelector('iframe');
    send({ type: 'chat:open' });
    expect(parseInt(frame.style.width, 10)).toBeGreaterThan(200);
  });

  it('collapses again when the widget closes', () => {
    boot(addScriptTag());
    const frame = document.querySelector('iframe');
    send({ type: 'chat:open' });
    send({ type: 'chat:close' });
    expect(parseInt(frame.style.width, 10)).toBeLessThan(200);
  });

  it('makes room for the sources rather than letting them cover the answer', () => {
    // The panel is one column wide. The sidebar puts the sources beside the
    // conversation, so opening them has to grow the frame.
    boot(addScriptTag());
    const frame = document.querySelector('iframe');
    send({ type: 'chat:open' });
    const oneColumn = parseInt(frame.style.width, 10);
    send({ type: 'chat:sources-open' });
    expect(parseInt(frame.style.width, 10)).toBeGreaterThan(oneColumn);
  });

  it('gives the room back when the sources close', () => {
    boot(addScriptTag());
    const frame = document.querySelector('iframe');
    send({ type: 'chat:open' });
    const oneColumn = parseInt(frame.style.width, 10);
    send({ type: 'chat:sources-open' });
    send({ type: 'chat:sources-close' });
    expect(parseInt(frame.style.width, 10)).toBe(oneColumn);
  });

  it('ignores messages from any other origin', () => {
    // Any page on the internet can postMessage into this frame, so the origin
    // check is what stops a hostile embedder driving the widget.
    boot(addScriptTag());
    const frame = document.querySelector('iframe');
    const before = frame.style.width;
    send({ type: 'chat:open' }, 'https://evil.test');
    expect(frame.style.width).toBe(before);
  });

  it('ignores unrecognised message shapes', () => {
    boot(addScriptTag());
    const frame = document.querySelector('iframe');
    const before = frame.style.width;
    send('not-an-object');
    send({ type: 'something:else' });
    expect(frame.style.width).toBe(before);
  });
});

describe('WIDGET_ORIGIN_ATTR', () => {
  it('marks the iframe so a second boot can find it', () => {
    boot(addScriptTag());
    expect(document.querySelector(`iframe[${WIDGET_ORIGIN_ATTR}]`)).toBeTruthy();
  });
});

describe('buildWidgetUrl', () => {
  it('passes presentation attributes through as camelCase', () => {
    // The snippet reads like HTML; the widget still sees its contract's names.
    const script = addScriptTag({ 'data-chat-title': 'Ask B&NES' });
    boot(script);
    const url = new URL(document.querySelector('iframe').src);
    expect(url.searchParams.get('chatTitle')).toBe('Ask B&NES');
  });

  it('keeps loader-only attributes out of the widget url', () => {
    // position is the loader's business: it sizes and places the frame.
    boot(addScriptTag({ 'data-position': 'left' }));
    const url = new URL(document.querySelector('iframe').src);
    expect(url.searchParams.get('position')).toBeNull();
  });
});

describe('serving from a subdirectory', () => {
  it('resolves the widget next to the loader, not at the origin root', () => {
    // It is mounted under an existing site's public directory rather than on a
    // host of its own, so the origin root is not ours to assume.
    const script = document.createElement('script');
    script.src = `${ORIGIN}/chat/loader.js`;
    script.setAttribute('data-onyx', 'https://onyx.example');
    script.setAttribute('data-persona', '12');
    document.body.appendChild(script);

    boot(script);
    const url = new URL(document.querySelector('iframe').src);
    expect(url.pathname).toBe('/chat/widget.html');
    expect(url.searchParams.get('persona')).toBe('12');
  });
});

describe('sharePage', () => {
  // The widget can tell Onyx which page the visitor is reading, so a question
  // about "this page" can be answered. The iframe cannot read the host page,
  // so the loader tells it.
  function frameWithSpy() {
    const frame = document.createElement('iframe');
    document.body.appendChild(frame);
    const post = vi.spyOn(frame.contentWindow, 'postMessage');
    return { frame, post };
  }

  afterEach(() => {
    vi.useRealTimers();
    window.history.replaceState({}, '', '/');
  });

  it('tells the widget the page once it has loaded, and only the widget origin', () => {
    const { frame, post } = frameWithSpy();
    document.title = 'Home';
    sharePage(frame, ORIGIN);
    frame.dispatchEvent(new Event('load'));
    expect(post).toHaveBeenCalledWith(
      { type: 'chat:page', url: window.location.href, title: 'Home' },
      ORIGIN,
    );
  });

  it('tells it again when the visitor moves to another page of a single-page site', () => {
    vi.useFakeTimers();
    const { frame, post } = frameWithSpy();
    sharePage(frame, ORIGIN);
    frame.dispatchEvent(new Event('load'));
    window.history.pushState({}, '', '/services');
    vi.advanceTimersByTime(1000);
    expect(post).toHaveBeenLastCalledWith(
      expect.objectContaining({ url: `${window.location.origin}/services` }),
      ORIGIN,
    );
  });

  it('does not repeat itself while the page stays the same', () => {
    vi.useFakeTimers();
    const { frame, post } = frameWithSpy();
    sharePage(frame, ORIGIN);
    frame.dispatchEvent(new Event('load'));
    vi.advanceTimersByTime(5000);
    expect(post).toHaveBeenCalledTimes(1);
  });

  it('is wired into the floating chat', () => {
    boot(addScriptTag());
    const frame = document.querySelector('iframe');
    const post = vi.spyOn(frame.contentWindow, 'postMessage');
    frame.dispatchEvent(new Event('load'));
    expect(post).toHaveBeenCalledWith(expect.objectContaining({ type: 'chat:page' }), ORIGIN);
  });
});
