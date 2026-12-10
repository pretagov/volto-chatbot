// Translates upgraded Onyx's streaming protocol into the shape the existing chat
// components already parse.
//
// Upstream renamed the endpoint and replaced flat packets with NDJSON Packet
// envelopes carrying typed objects. Rather than rewrite useBackendChat.js — one of
// the most-churned files in the add-on, with upstream 280 commits ahead on the old
// protocol — the translation lives here, in code that is entirely ours. If EEA
// migrate later, this layer is deleted.

// Packet types with no equivalent in the old shape. The current UI has nothing to
// render them with, so they are dropped rather than guessed at.
const IGNORED = new Set([
  'section_end',
  'reasoning_start',
  'reasoning_done',
  'top_level_branching',
  'tool_call_debug',
  'search_tool_start',
  'search_tool_queries_delta',
  'search_tool_filter_delta',
  'open_url_start',
  'open_url_urls',
  'open_url_documents',
  'image_generation_start',
  'image_generation_heartbeat',
  'image_generation_final',
  'python_tool_start',
  'python_tool_delta',
  'bash_tool_start',
  'bash_tool_delta',
  'memory_tool_start',
  'memory_tool_delta',
  'memory_tool_no_access',
  'deep_research_plan_start',
  'deep_research_plan_delta',
  'research_agent_start',
  'intermediate_report_start',
  'intermediate_report_delta',
  'intermediate_report_cited_docs',
  'coding_agent_start',
  'coding_agent_thinking_delta',
  'coding_agent_final',
  'file_reader_start',
  'file_reader_result',
  'tool_call_argument_delta',
  'custom_tool_args_delta',
]);

// Tool progress carries structured data; the components render steps from plain
// strings, so pull out the most useful text we can find.
function progressText(data) {
  if (typeof data === 'string') return data;
  if (data && typeof data === 'object') {
    return data.step ?? data.message ?? data.status ?? null;
  }
  return null;
}

export function translatePacket(packet) {
  // A turn Onyx refuses or fails comes as a bare StreamingError line, not a
  // Packet, so it has no obj.
  if (packet && packet.obj === undefined && typeof packet.error === 'string') {
    return [{ error: packet.error }];
  }

  const obj = packet?.obj;
  if (!obj || typeof obj !== 'object' || !obj.type) return [];

  switch (obj.type) {
    // The server is still working. An empty packet renders nothing but resets
    // the chat's no-response timeout, which a slow first token otherwise hits.
    case 'chat_heartbeat':
      return [{}];

    case 'message_delta':
      return obj.content ? [{ answer_piece: obj.content }] : [];

    case 'message_start':
      return obj.final_documents?.length ? [{ top_documents: obj.final_documents }] : [];

    case 'search_tool_documents_delta':
      return obj.documents?.length ? [{ top_documents: obj.documents }] : [];

    case 'custom_tool_start':
      return [{ tool_name: obj.tool_name, tool_args: {} }];

    case 'custom_tool_args':
      return [{ tool_name: obj.tool_name, tool_args: obj.tool_args ?? {} }];

    case 'custom_tool_delta': {
      // TableRAG progress arrives here. The components display steps from
      // agent_sub_answer pieces, so that is the shape it has to take.
      const text = progressText(obj.data);
      return text ? [{ answer_piece: text, answer_type: 'agent_sub_answer' }] : [];
    }

    case 'reasoning_delta':
      return obj.reasoning
        ? [{ answer_piece: obj.reasoning, answer_type: 'agent_sub_answer' }]
        : [];

    case 'citation_info':
      return [
        { citations: [{ citation_num: obj.citation_number, document_id: obj.document_id }] },
      ];

    case 'error':
      return [{ error: obj.exception ?? 'error' }];

    case 'stop':
      // The old format ends the stream by closing it, so nothing to emit.
      return [];

    default:
      // Includes IGNORED and anything upstream adds later. An unrecognised type
      // must never kill a turn.
      return [];
  }
}

export function translateRequest(body, onyxPath = '') {
  const source = body && typeof body === 'object' ? body : {};

  // Session creation keeps its own shape — notably persona_id, which is where the
  // tenant's assistant is pinned now that the message request has no persona.
  if (onyxPath.includes('create-chat-session')) {
    return { ...source };
  }

  // Feedback is not a chat turn and shares none of its field names. Running it
  // through the SendMessageRequest allowlist below reduced it to {message: ''},
  // dropping the id of the message being rated and the verdict itself, so the
  // thumbs up/down on the embedded chat could never succeed. It gets its own
  // allowlist rather than a passthrough, for the same reason the one below is
  // an allowlist: a field added upstream later is excluded by default.
  if (onyxPath.includes('create-chat-message-feedback')) {
    const feedback = {};
    for (const key of [
      'chat_message_id',
      'is_positive',
      'feedback_text',
      'predefined_feedback',
    ]) {
      if (source[key] !== undefined) feedback[key] = source[key];
    }
    return feedback;
  }

  const request = { message: source.message ?? '' };

  // Allowlist, not a denylist: SendMessageRequest carries fields that are unsafe to
  // accept from a browser, and an allowlist means a field upstream adds later is
  // excluded by default rather than forwarded until someone notices.
  //
  // Two must never be added, both load-bearing under anonymous access:
  //
  //   internal_search_filters — its document_set overrides the persona's. Onyx only
  //     authorises that override for authenticated users; both check sites
  //     (_build_index_filters, process_message) are guarded by `not user.is_anonymous`.
  //     Since anonymous access makes every tenant's ACL identical, the persona's
  //     document sets are the whole tenant boundary, and this field is the way past it.
  //
  //   chat_session_info — an embedded ChatSessionCreationRequest, persona_id included,
  //     which would sidestep the pinning applied at create-chat-session.
  //
  // See protocol.test.js: both are covered by tests that fail if either is added here.
  //
  // Nor forced_tool_id or allowed_tool_ids: Onyx 5.2 rejects the first with a 422
  // and 6.0 rejects both. Whether to search is the persona's instructions.
  for (const key of [
    'chat_session_id',
    'parent_message_id',
    'file_descriptors',
    'llm_override',
    'deep_research',
  ]) {
    if (source[key] !== undefined) request[key] = source[key];
  }

  return request;
}

// A Web Streams TransformStream rather than a node one: this runs in the page,
// piped off the fetch response body.
// onPacket sees every parsed packet before translation, including the ones the
// components have no use for, such as the line naming a newly created session.
export function createTranslateStream({ onPacket } = {}) {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let buffer = '';
  // Onyx names the user message and the answer on a line of their own at the
  // start of the turn. The components read ids only from a final packet with
  // message_id and parent_message, as the old protocol sent last; without it
  // they reply to a temporary id, and Onyx rejects every follow-up.
  let messageIds = null;
  // A turn that produced nothing still names its ids. Sending them alone would
  // build an empty answer and hide the components' "no answer" error.
  let translatedAny = false;

  function emit(controller, line) {
    let packet;
    try {
      packet = JSON.parse(line);
    } catch {
      // One bad line must not take the whole answer down.
      return;
    }
    if (onPacket) onPacket(packet);
    if (packet.reserved_assistant_message_id !== undefined) {
      messageIds = {
        message_id: packet.reserved_assistant_message_id,
        parent_message: packet.user_message_id,
      };
    }
    for (const translated of translatePacket(packet)) {
      translatedAny = true;
      controller.enqueue(encoder.encode(`${JSON.stringify(translated)}\n`));
    }
  }

  return new TransformStream({
    transform(chunk, controller) {
      // stream: true so a multi-byte character split across chunks is held
      // rather than decoded into a replacement character.
      buffer += decoder.decode(chunk, { stream: true });

      // Network chunks do not respect line boundaries, so keep the trailing
      // partial line for the next chunk.
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';

      for (const line of lines) {
        if (line.trim()) emit(controller, line);
      }
    },

    flush(controller) {
      // Truncated final line yields nothing useful, which emit already tolerates.
      if (buffer.trim()) emit(controller, buffer);
      if (messageIds && translatedAny) controller.enqueue(encoder.encode(`${JSON.stringify(messageIds)}\n`));
    },
  });
}
