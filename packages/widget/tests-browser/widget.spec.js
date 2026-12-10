import { fileURLToPath } from "node:url";
import { test, expect } from "@playwright/test";

// The check that jsdom cannot make.
//
// Four separate crashes shipped past a green unit suite, every one of them
// found by opening the page: an icon that threw before React mounted, a submit
// path that threw because the chat controller was never built, a markdown
// plugin resolved to the wrong major so `visit` came out undefined, and a
// tokenizer mismatch between react-markdown and remark-gfm.
//
// None were reachable from jsdom, because each lived in the BUILT bundle -
// module resolution, chunk ordering, interop. This loads the real build in a
// real browser and asks it a question, with Onyx stubbed so it stays fast and
// deterministic.

const ONYX = "https://onyx.test";

const WIDGET = (params = {}) => {
  const search = new URLSearchParams({
    onyx: ONYX,
    persona: "12",
    open: "1",
    chatTitle: "Ask us",
    ...params,
  });
  return `/widget.html?${search}`;
};

function packet(obj) {
  return `${JSON.stringify({ placement: {}, obj })}\n`;
}

// A grounded answer as Onyx actually streams one: the retrieved documents, the
// prose, and the citations tying them together. An earlier version of this stub
// sent an answer with no documents and no citations, which left the source cards
// and citation markers - the whole point of a grounded assistant - untested.
const DOCUMENTS = [
  {
    document_id: "doc-paying",
    semantic_identifier: "Paying your Council Tax",
    link: "https://www.example.gov.uk/paying-your-council-tax",
    blurb: "Ways to settle your bill, including automatic monthly collection.",
    source_type: "web",
  },
  {
    document_id: "doc-bands",
    semantic_identifier: "Council Tax bands",
    link: "https://www.example.gov.uk/council-tax-bands",
    blurb: "How charges are banded for your area.",
    source_type: "web",
  },
];

const ANSWER =
  packet({ type: "search_tool_documents_delta", documents: DOCUMENTS }) +
  packet({ type: "message_start", final_documents: DOCUMENTS }) +
  packet({
    type: "message_delta",
    content: "## Paying\n\nUse **Direct Debit** ",
  }) +
  packet({ type: "message_delta", content: "or pay online. [[1]]()" }) +
  packet({
    type: "citation_info",
    citation_number: 1,
    document_id: "doc-paying",
  }) +
  packet({
    type: "citation_info",
    citation_number: 2,
    document_id: "doc-bands",
  }) +
  packet({ type: "stop" });

async function stubOnyx(page, answer = ANSWER) {
  await page.route(`${ONYX}/**`, async (route) => {
    const url = route.request().url();
    if (url.includes("send-chat-message")) {
      // Onyx names the session on the first line when the turn created it.
      const created = JSON.parse(route.request().postData()).chat_session_info
        ? JSON.stringify({ chat_session_id: "session-1", incognito: false }) + "\n"
        : "";
      return route.fulfill({
        status: 200,
        contentType: "application/x-ndjson",
        body: created + answer,
      });
    }
    return route.fulfill({
      status: 200,
      contentType: "application/json",
      body: "{}",
    });
  });
}

// Any console error at all is a failure here. Every one of the four crashes
// showed up as exactly this and nothing else.
function watchConsole(page) {
  const errors = [];
  page.on("console", (message) => {
    if (message.type() !== "error") return;
    // The favicon 404 is the static server, not the widget - and the URL lives
    // in location(), not in the message text, so matching on the text alone
    // never filtered it.
    const url = message.location()?.url ?? "";
    if (url.includes("favicon")) return;
    errors.push(`${message.text()} ${url}`.trim());
  });
  page.on("pageerror", (error) => errors.push(String(error)));
  return errors;
}

test("renders the panel without throwing", async ({ page }) => {
  const errors = watchConsole(page);
  await stubOnyx(page);
  await page.goto(WIDGET());

  await expect(page.locator(".chat-panel")).toBeVisible();
  await expect(page.getByText("Ask us")).toBeVisible();
  expect(errors).toEqual([]);
});

test("is styled, not raw markup", async ({ page }) => {
  await stubOnyx(page);
  await page.goto(WIDGET());

  // The shell had no CSS at all and rendered as default serif with no chrome.
  const panel = page.locator(".chat-panel");
  await expect(panel).toBeVisible();
  const font = await panel.evaluate((el) => getComputedStyle(el).fontFamily);
  expect(font).not.toMatch(/^(serif|Times)/i);
});

test("answers a question, and renders the answer", async ({ page }) => {
  const errors = watchConsole(page);
  await stubOnyx(page);
  await page.goto(WIDGET());

  const input = page.locator('textarea[placeholder="Ask me anything…"]');
  await input.fill("How do I pay?");
  await input.press("Enter");

  // Markdown has to render, which is where the plugin major mismatch died.
  await expect(page.getByRole("heading", { name: "Paying" })).toBeVisible({
    timeout: 20000,
  });
  await expect(page.getByText("Direct Debit")).toBeVisible();
  expect(errors).toEqual([]);
});

test("sends the question to Onyx with the persona and tool pinned", async ({
  page,
}) => {
  await stubOnyx(page);
  const sent = [];
  page.on("request", (request) => {
    if (request.url().includes(ONYX))
      sent.push({ url: request.url(), body: request.postData() });
  });

  await page.goto(WIDGET());
  const input = page.locator('textarea[placeholder="Ask me anything…"]');
  await input.fill("How do I pay?");
  await input.press("Enter");
  await expect(page.getByText("Direct Debit")).toBeVisible({ timeout: 20000 });

  // The session is created by the first message, not by a request of its own.
  expect(sent.some((r) => r.url.includes("create-chat-session"))).toBe(false);
  const turn = sent.find((r) => r.url.includes("send-chat-message"));
  expect(JSON.parse(turn.body).chat_session_info.persona_id).toBe(12);

  // Onyx 5.2 rejects forced_tool_id with a 422, so no tool field is sent.
  expect(JSON.parse(turn.body).forced_tool_id).toBeUndefined();
});

test("a starter prompt from the embed asks its question", async ({ page }) => {
  const errors = watchConsole(page);
  await stubOnyx(page);
  await page.goto(WIDGET({ starterPrompts: "Pay council tax" }));

  await page.getByRole("button", { name: "Pay council tax" }).click();
  await expect(page.getByText("Direct Debit")).toBeVisible({ timeout: 20000 });
  expect(errors).toEqual([]);
});

test("shows the sources it answered from", async ({ page }) => {
  // The retrieved documents have to reach the UI, not just the translator. This
  // is what makes the answer checkable by a reader, and it was previously
  // covered nowhere: the stub sent an answer with no documents at all.
  const errors = watchConsole(page);
  await stubOnyx(page);
  await page.goto(WIDGET());

  const input = page.locator('textarea[placeholder="Ask me anything…"]');
  await input.fill("How do I pay?");
  await input.press("Enter");

  await expect(page.getByText("Direct Debit")).toBeVisible({ timeout: 20000 });
  await expect(
    page.getByRole("link", { name: /Paying your Council Tax/ }),
  ).toBeVisible();
  await expect(
    page.getByRole("link", { name: /Council Tax bands/ }),
  ).toBeVisible();
  expect(errors).toEqual([]);
});

test("the sources scroll sideways instead of wrapping", async ({ page }) => {
  // At panel width the cards are wider than the frame. Wrapping turned them
  // into a block of stacked rows that pushed the answer down the panel; a
  // sideways scroller keeps them to one line and lets a reader swipe, which is
  // what the same cards do on a phone.
  await stubOnyx(page);
  await page.setViewportSize({ width: 400, height: 640 });
  await page.goto(WIDGET());

  const input = page.locator('textarea[placeholder="Ask me anything…"]');
  await input.fill("How do I pay?");
  await input.press("Enter");
  await expect(page.getByText("Direct Debit")).toBeVisible({ timeout: 20000 });

  const layout = await page.evaluate(() => {
    const row = document.querySelector(".document-cards-row");
    const cards = [...row.children];
    return {
      cardCount: cards.length,
      distinctRows: new Set(cards.map((c) => c.offsetTop)).size,
      scrolls: row.scrollWidth > row.clientWidth,
      overflowX: getComputedStyle(row).overflowX,
    };
  });

  expect(layout.cardCount).toBeGreaterThan(1);
  // One line: every card shares a top edge, however many there are.
  expect(layout.distinctRows).toBe(1);
  expect(layout.scrolls).toBe(true);
  expect(["auto", "scroll"]).toContain(layout.overflowX);
});

test("links each source to where it came from", async ({ page }) => {
  await stubOnyx(page);
  await page.goto(WIDGET());

  const input = page.locator('textarea[placeholder="Ask me anything…"]');
  await input.fill("How do I pay?");
  await input.press("Enter");

  const source = page.getByRole("link", { name: /Paying your Council Tax/ });
  await expect(source).toBeVisible({ timeout: 20000 });
  await expect(source).toHaveAttribute(
    "href",
    "https://www.example.gov.uk/paying-your-council-tax",
  );
});

// Against the real deployment, opt-in.
//
// The stubbed tests above prove the widget handles the protocol we believe Onyx
// speaks. This proves Onyx still speaks it - which is the failure mode that
// started all of this: a mock serving a dead contract stayed green for months
// while the deployed chat was broken.
//
// Opt-in because it needs the deployment awake, costs an inference call, and is
// as slow as a real answer:
//
//   LIVE_ONYX=https://pg-demo-onyx.fly.dev LIVE_PERSONA=12 npm run test:browser
const LIVE = process.env.LIVE_ONYX;

test.describe("against the real Onyx", () => {
  test.skip(!LIVE, "set LIVE_ONYX to run");
  test.setTimeout(180_000);

  test("answers a real question with real sources", async ({ page }) => {
    const errors = watchConsole(page);
    const search = new URLSearchParams({
      onyx: LIVE,
      persona: process.env.LIVE_PERSONA || "12",
      open: "1",
      chatTitle: "Live check",
    });
    await page.goto(`/widget.html?${search}`);

    const input = page.locator('textarea[placeholder="Ask me anything…"]');
    await input.fill(
      process.env.LIVE_QUESTION || "How do I pay my council tax?",
    );
    await input.press("Enter");

    // A cited source card, which only appears if retrieval actually ran and the
    // documents reached the UI. Asserting on the answer text would tie the test
    // to whatever the model happens to say.
    const sources = page.locator('a[href^="http"]');
    await expect(sources.first()).toBeVisible({ timeout: 150_000 });
    expect(await sources.count()).toBeGreaterThan(0);
    expect(errors).toEqual([]);
  });
});

// Phone geometry, in a real browser.
//
// The panel was a fixed 400x640 with no media query anywhere, so on a 375px
// screen it rendered 45px off the left edge with the conversation clipped.
test.describe("on a phone", () => {
  test.use({ viewport: { width: 375, height: 667 } });

  test("fits the screen, with nothing off the edge", async ({ page }) => {
    await stubOnyx(page);
    await page.goto(WIDGET());

    const box = await page.locator(".chat-panel").boundingBox();
    expect(box.width).toBeLessThanOrEqual(375);
    expect(box.x).toBeGreaterThanOrEqual(0);
  });

  test("does not scroll the page sideways", async ({ page }) => {
    await stubOnyx(page);
    await page.goto(WIDGET());

    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth,
    );
    expect(overflow).toBeLessThanOrEqual(0);
  });

  test("the input stays reachable with an answer on screen", async ({
    page,
  }) => {
    // The conversation scrolls inside the panel; if it pushed the composer off
    // the bottom instead, a phone user could read one answer and never ask again.
    await stubOnyx(page);
    await page.goto(WIDGET());

    const input = page.locator("textarea").first();
    await input.fill("How do I pay?");
    await input.press("Enter");
    await expect(page.getByText("Direct Debit")).toBeVisible({
      timeout: 20000,
    });

    // The placeholder becomes "Ask follow-up..." once there are messages, so
    // this deliberately does not match on it.
    const box = await input.boundingBox();
    expect(box.y + box.height).toBeLessThanOrEqual(667);
  });
});

// A flex item's automatic minimum size is its content, so a message column
// without min-width:0 sizes itself to the widest thing in the answer rather
// than to the panel. An ancestor clips with overflow:hidden, so nothing
// scrolls and document.scrollWidth still reports the viewport width - the text
// is cut off, not reachable, and a page-level overflow check sees nothing
// wrong. That is why the two tests above passed throughout: one measures
// .chat-panel, which was always the right size, and the other measures
// page-level scroll, which the clipping ancestor hides.
//
// The answer here is deliberately wide - many sources and a long unbroken
// token - because the pressure has to come from the fixture rather than from
// luck. With the ordinary stub the column reached 532px against a 320px panel;
// a shorter answer would have left this green while the bug was still there.
const WIDE_DOCUMENTS = Array.from({ length: 8 }, (_, index) => ({
  document_id: `doc-${index}`,
  semantic_identifier: `A source with a fairly long title, number ${index + 1}`,
  link: `https://www.example.gov.uk/a/deep/path/to/source-${index}`,
  blurb: "Enough text to give the card its natural width.",
  source_type: "web",
}));

const WIDE_ANSWER =
  packet({ type: "search_tool_documents_delta", documents: WIDE_DOCUMENTS }) +
  packet({ type: "message_start", final_documents: WIDE_DOCUMENTS }) +
  packet({
    type: "message_delta",
    content: "## Paying\n\nUse **Direct Debit**. ",
  }) +
  packet({
    type: "message_delta",
    content:
      "Reference https://www.example.gov.uk/a/very/long/unbroken/path/that/cannot/wrap/anywhere/at/all ",
  }) +
  packet({
    type: "message_delta",
    content: "and see the table of bands. [[1]]()",
  }) +
  packet({ type: "citation_info", citation_number: 1, document_id: "doc-0" }) +
  packet({ type: "stop" });

test("keeps a rendered answer inside a narrow screen", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await stubOnyx(page, WIDE_ANSWER);
  await page.goto(WIDGET());

  const input = page.locator('textarea[placeholder="Ask me anything…"]');
  await input.fill("How do I pay?");
  await input.press("Enter");
  await expect(page.getByRole("heading", { name: "Paying" })).toBeVisible({
    timeout: 20000,
  });

  const width = (selector) =>
    page
      .locator(selector)
      .first()
      .evaluate((el) => Math.round(el.getBoundingClientRect().width));

  expect(await width(".chat-window")).toBeLessThanOrEqual(320);
  expect(await width(".messages")).toBeLessThanOrEqual(320);

  // The words have to be readable, not merely inside a box of the right size:
  // the symptom was lines sliced off at the right edge. Nothing the reader is
  // meant to read may start left of the panel or end right of it.
  const clipped = await page.evaluate(() =>
    [...document.querySelectorAll(".messages p, .messages li, .messages h2")]
      .filter((el) => {
        const rect = el.getBoundingClientRect();
        return rect.left < 0 || rect.right > window.innerWidth + 1;
      })
      .map((el) => el.textContent.slice(0, 40)),
  );
  expect(clipped).toEqual([]);
});

test("tells Onyx which page of the host site the visitor is reading", async ({
  page,
}) => {
  // The loader runs on the host page and the widget in an iframe from another
  // origin, which only a real browser reproduces. Both are served by routes:
  // Chrome blocks a public page from loading a script from loopback.
  const HOST = "http://host.test";
  const WIDGET_HOST = "http://widget.test";
  const dist = fileURLToPath(new URL("../dist", import.meta.url));
  await page.route(`${WIDGET_HOST}/**`, (route) =>
    route.fulfill({ path: `${dist}${new URL(route.request().url()).pathname}` }),
  );
  await page.route(`${HOST}/**`, (route) =>
    route.fulfill({
      status: 200,
      contentType: "text/html",
      body: `<!doctype html><html><head><title>Council tax</title></head><body>
        <script src="${WIDGET_HOST}/loader.js" data-auto="false"
                data-onyx="${ONYX}" data-persona="12"></script>
        <button onclick="PretagovChat.open()">Ask</button></body></html>`,
    }),
  );
  await stubOnyx(page);
  const sent = [];
  page.on("request", (request) => {
    if (request.url().includes("send-chat-message"))
      sent.push(JSON.parse(request.postData()));
  });

  await page.goto(`${HOST}/council-tax`);
  await page.getByRole("button", { name: "Ask" }).click();
  const chat = page.frameLocator("iframe[data-pretagov-chat]");
  const input = chat.locator('textarea[placeholder="Ask me anything…"]');
  await input.fill("What is this page about?");
  await input.press("Enter");
  await expect(chat.getByText("Direct Debit")).toBeVisible({ timeout: 20000 });
  expect(sent[0].additional_context).toContain(`${HOST}/council-tax`);
  expect(sent[0].additional_context).toContain("Council tax");

  // A single-page site moves without reloading, so the chat stays open.
  await page.evaluate(() => {
    window.history.pushState({}, "", "/bins");
    document.title = "Bins";
  });
  // The loader looks for a change once a second.
  await page.waitForTimeout(1500);
  const followUp = chat.locator('textarea[placeholder="Ask follow-up..."]');
  await followUp.fill("And this one?");
  await followUp.press("Enter");
  await expect.poll(() => sent.length, { timeout: 20000 }).toBe(2);
  expect(sent[1].additional_context).toContain(`${HOST}/bins`);
  expect(sent[1].additional_context).toContain("Bins");
});

test("the composer and answer buttons are styled, not browser defaults", async ({
  page,
}) => {
  // The bundle has no Semantic UI stylesheet, so a textarea or button the
  // shell does not style gets the browser's monospace font and outset border.
  await page.setViewportSize({ width: 412, height: 900 });
  await stubOnyx(page);
  await page.goto(WIDGET());
  const input = page.locator('textarea[placeholder="Ask me anything…"]');
  await input.fill("How do I pay?");
  await input.press("Enter");
  await expect(page.getByText("Direct Debit")).toBeVisible({ timeout: 20000 });
  const followUp = page.locator('textarea[placeholder="Ask follow-up..."]');
  await followUp.focus();

  const styles = await page.evaluate(() => {
    const textarea = document.querySelector("textarea");
    const panel = document.querySelector(".chat-panel").getBoundingClientRect();
    const box = document.querySelector(".textarea-wrapper").getBoundingClientRect();
    const buttons = [...document.querySelectorAll(".chat-window button")];
    return {
      textareaFont: getComputedStyle(textarea).fontFamily,
      bodyFont: getComputedStyle(document.body).fontFamily,
      textareaOutline: getComputedStyle(textarea).outlineStyle,
      boxInsidePanel: box.right <= panel.right && box.left >= panel.left,
      outsetButtons: buttons
        .filter((b) => getComputedStyle(b).borderStyle.includes("outset"))
        .map((b) => b.className || b.getAttribute("aria-label")),
    };
  });
  expect(styles.textareaFont).toBe(styles.bodyFont);
  // The focus ring is on the box around it, not a second one inside.
  expect(styles.textareaOutline).toBe("none");
  expect(styles.boxInsidePanel).toBe(true);
  expect(styles.outsetButtons).toEqual([]);
});
