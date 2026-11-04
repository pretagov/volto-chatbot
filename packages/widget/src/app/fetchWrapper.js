import { resolveOnyxPath, pathOf, PROXY_PREFIX } from '../onyx/paths.js';
import { translateRequest, createTranslateStream } from '../onyx/protocol.js';
import { PERSONA_SEARCH_TOOL } from './embedConfig.js';

// Points the reused components at Onyx and reshapes the traffic on the way.
//
// This exists because those components issue bare fetch() calls — lib.js for
// health, session creation, feedback and send-message — with no hook for a base
// URL or a body transform, and those files must not be edited or the merge
// strategy collapses. So the seam is fetch itself.
//
// There is no credential here by design: Onyx is called anonymously, resolving
// the caller to its anonymous user whose ACL is exactly {PUBLIC}. Nothing secret
// reaches the page because nothing secret is involved.

function isOnyxRequest(input) {
  return pathOf(input).startsWith(PROXY_PREFIX);
}

// The chat turn is the only call that streams the packet protocol; the rest
// return plain JSON.
function needsTranslation(target) {
  return target.includes('send-chat-message');
}

function reshapeBody(init, target) {
  if (!init?.body || typeof init.body !== 'string') return init?.body;
  // Only our own JSON bodies are reshaped; anything unparseable is passed on
  // untouched rather than guessed at.
  let parsed;
  try {
    parsed = JSON.parse(init.body);
  } catch {
    return init.body;
  }
  return JSON.stringify(translateRequest(parsed, target));
}

// Onyx's in-code tool classes, in order of preference. The table tool runs the
// same retrieval as plain search and adds the tables, so a persona that has it
// gets it.
const SEARCH_TOOL_CLASSES = ['TableQueryTool', 'SearchTool'];

async function fetchPersonaSearchToolId(fetchFn, onyxBaseUrl, personaId) {
  const response = await fetchFn(`${onyxBaseUrl}/api/persona?persona_ids=${personaId}`);
  if (!response.ok) {
    throw new Error(`could not read persona ${personaId}: ${response.status}`);
  }
  const [persona] = await response.json();
  if (!persona) throw new Error(`persona ${personaId} is not available to this chat`);
  for (const toolClass of SEARCH_TOOL_CLASSES) {
    const tool = persona.tools.find((t) => t.in_code_tool_id === toolClass);
    if (tool) return tool.id;
  }
  throw new Error(`persona ${personaId} has no search tool to force`);
}

// Every service behind the chat suspends when idle. A cold API boot or a
// resuming database can outlast one wake request, which the proxy in front of
// Onyx then fails with a 5xx, so the wake is retried before the widget gives up.
// Each attempt gets its own timeout, a little over the proxy's 60s, instead of
// the caller's single-request signal, which a cold boot would use up before the
// retry that succeeds.
const WAKE_ATTEMPTS = 3;
const WAKE_ATTEMPT_TIMEOUT_MS = 65000;

function isWake(target) {
  return target.includes('/health') && target.includes('wake=true');
}

async function fetchWakeWithRetry(fetchFn, url, init, retryDelayMs) {
  let response;
  for (let attempt = 1; attempt <= WAKE_ATTEMPTS; attempt += 1) {
    const last = attempt === WAKE_ATTEMPTS;
    try {
      response = await fetchFn(url, {
        ...init,
        signal: AbortSignal.timeout(WAKE_ATTEMPT_TIMEOUT_MS),
      });
    } catch (err) {
      // A timeout or a dropped connection while a machine boots.
      if (last || !['TimeoutError', 'TypeError'].includes(err.name)) throw err;
      response = null;
    }
    if (response && response.status < 500) return response;
    if (!last) await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
  }
  return response;
}

export function installFetchWrapper({
  onyxBaseUrl,
  personaId,
  forcedToolId,
  wakeRetryDelayMs = 2000,
}) {
  if (!onyxBaseUrl) throw new Error('installFetchWrapper needs an onyxBaseUrl');

  // Keep both: the raw reference so uninstall restores exactly what was there,
  // and a bound copy to call with, since fetch must be invoked on globalThis.
  const rawFetch = globalThis.fetch;
  const originalFetch = rawFetch.bind(globalThis);

  // Resolved on the first chat turn and kept; a failed lookup is retried on
  // the next turn rather than cached.
  let personaSearchTool = null;
  function resolveForcedToolId() {
    if (forcedToolId !== PERSONA_SEARCH_TOOL) return Promise.resolve(forcedToolId);
    if (!personaSearchTool) {
      personaSearchTool = fetchPersonaSearchToolId(originalFetch, onyxBaseUrl, personaId);
      personaSearchTool.catch(() => {
        personaSearchTool = null;
      });
    }
    return personaSearchTool;
  }

  globalThis.fetch = async function wrappedFetch(input, init) {
    if (!isOnyxRequest(input)) return originalFetch(input, init);

    const target = resolveOnyxPath(input);
    // A widget path we do not map is a bug, not something to forward blindly at
    // an origin that would answer it.
    if (!target) throw new Error(`no Onyx route for ${pathOf(input)}`);

    let body = reshapeBody(init, target);

    // The assistant is fixed when the session is created — the new
    // SendMessageRequest carries no persona at all — so this is the only place
    // the persona can be applied.
    if (target.includes('create-chat-session') && personaId != null) {
      body = JSON.stringify({ ...JSON.parse(body || '{}'), persona_id: Number(personaId) });
    }

    // Retrieval is the assistant's choice under upgraded Onyx, and for a
    // question it believes it can answer from general knowledge it does not
    // search at all. Forcing the tool restores the old always-retrieve
    // behaviour.
    if (needsTranslation(target) && forcedToolId != null) {
      body = JSON.stringify({
        ...JSON.parse(body || '{}'),
        forced_tool_id: Number(await resolveForcedToolId()),
      });
    }

    if (isWake(target)) {
      return fetchWakeWithRetry(
        originalFetch,
        `${onyxBaseUrl}${target}`,
        { ...init, body },
        wakeRetryDelayMs,
      );
    }

    const response = await originalFetch(`${onyxBaseUrl}${target}`, { ...init, body });
    if (!needsTranslation(target) || !response.body) return response;

    // Piped rather than buffered, so tokens still render as they arrive.
    return new Response(response.body.pipeThrough(createTranslateStream()), {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  };

  return function uninstall() {
    globalThis.fetch = rawFetch;
  };
}
