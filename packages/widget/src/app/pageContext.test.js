import { describe, it, expect, afterEach } from 'vitest';
import { installPageContext, describePage } from './pageContext.js';

let uninstall = null;
afterEach(() => {
  if (uninstall) uninstall();
  uninstall = null;
});

function fromParent(data) {
  window.dispatchEvent(new MessageEvent('message', { data, source: window.parent }));
}

describe('installPageContext', () => {
  it('knows no page until the host page names one', () => {
    const page = installPageContext();
    uninstall = page.uninstall;
    expect(page.current()).toBeNull();
  });

  it('keeps the page the host page is showing', () => {
    const page = installPageContext();
    uninstall = page.uninstall;
    fromParent({ type: 'chat:page', url: 'https://site.example/a', title: 'Page A' });
    fromParent({ type: 'chat:page', url: 'https://site.example/b', title: 'Page B' });
    expect(page.current()).toEqual({ url: 'https://site.example/b', title: 'Page B' });
  });

  it('ignores a page named by any window but the host page', () => {
    // Any window can postMessage into the widget; only its own host page knows
    // what the visitor is reading.
    const page = installPageContext();
    uninstall = page.uninstall;
    const other = document.createElement('iframe');
    document.body.appendChild(other);
    window.dispatchEvent(
      new MessageEvent('message', {
        data: { type: 'chat:page', url: 'https://elsewhere.example/', title: 'X' },
        source: other.contentWindow,
      }),
    );
    expect(page.current()).toBeNull();
    other.remove();
  });

  it('ignores anything but a web page address', () => {
    const page = installPageContext();
    uninstall = page.uninstall;
    fromParent({ type: 'chat:page', url: 'javascript:alert(1)', title: 'X' });
    fromParent({ type: 'chat:page', url: 'not a url', title: 'X' });
    expect(page.current()).toBeNull();
  });

  it('keeps a long title short', () => {
    const page = installPageContext();
    uninstall = page.uninstall;
    fromParent({ type: 'chat:page', url: 'https://site.example/', title: 'x'.repeat(1000) });
    expect(page.current().title.length).toBeLessThanOrEqual(200);
  });
});

describe('describePage', () => {
  it('names the page by its title and address', () => {
    const text = describePage({ url: 'https://site.example/a', title: 'Page A' });
    expect(text).toContain('https://site.example/a');
    expect(text).toContain('Page A');
  });

  it('still names a page that has no title', () => {
    expect(describePage({ url: 'https://site.example/a', title: '' })).toContain(
      'https://site.example/a',
    );
  });
});
