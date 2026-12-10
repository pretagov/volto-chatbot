import React from 'react';
import {
  buildLatestMessageChain,
  createChatSession,
  CurrentMessageFIFO,
  delay,
  fetchRelatedQuestions,
  getLastSuccessfulMessageId,
  removeMessage,
  updateCurrentMessageFIFO,
  updateParentChildren,
  wakeApi,
} from './lib';

import config from "@plone/registry";

const TEMP_USER_MESSAGE_ID = -1;
const TEMP_ASSISTANT_MESSAGE_ID = -2;
const SYSTEM_MESSAGE_ID = -3;

export const RetrievalType = {
  None: 'none',
  Search: 'search',
  SelectedDocs: 'selectedDocs',
};

export const ChatFileType = {
  IMAGE: 'image',
  DOCUMENT: 'document',
  PLAIN_TEXT: 'plain_text',
};

export const ChatState = Object.freeze({
  AWAITING_START: 'awaitingStart',
  ASLEEP: 'asleep',
  WAKING: 'waking',
  READY: 'ready',
  SUBMITTING: 'submitting',
  STREAMING: 'streaming',
  FETCHING_RELATED: 'fetchingRelated',
  ERRORED: 'error',
});

function upsertToCompleteMessageMap({
  chatSessionId,
  completeMessageDetail,
  completeMessageMapOverride,
  makeLatestChildMessage = false,
  messages,
  replacementsMap = null,
  // setCompleteMessageDetail,
}) {
  // deep copy
  const frozenCompleteMessageMap =
    completeMessageMapOverride || completeMessageDetail.messageMap;

  // eslint is old, structuredClone is builtin
  // eslint-disable-next-line no-undef
  const newCompleteMessageMap = structuredClone(frozenCompleteMessageMap);

  if (newCompleteMessageMap.size === 0) {
    const systemMessageId = messages[0].parentMessageId || SYSTEM_MESSAGE_ID;
    const firstMessageId = messages[0].messageId;
    const dummySystemMessage = {
      messageId: systemMessageId,
      message: '',
      type: 'system',
      files: [],
      toolCalls: [],
      parentMessageId: null,
      childrenMessageIds: [firstMessageId],
      latestChildMessageId: firstMessageId,
    };
    newCompleteMessageMap.set(dummySystemMessage.messageId, dummySystemMessage);
    messages[0].parentMessageId = systemMessageId;
  }
  messages.forEach((message) => {
    const idToReplace = replacementsMap?.get(message.messageId);
    if (idToReplace) {
      removeMessage(idToReplace, newCompleteMessageMap);
    }

    // update childrenMessageIds for the parent
    if (
      !newCompleteMessageMap.has(message.messageId) &&
      message.parentMessageId !== null
    ) {
      updateParentChildren(message, newCompleteMessageMap, true);
    }
    newCompleteMessageMap.set(message.messageId, message);
  });

  // if specified, make these new message the latest of the current message chain
  if (makeLatestChildMessage) {
    const currentMessageChain = buildLatestMessageChain(
      frozenCompleteMessageMap,
    );
    const latestMessage = currentMessageChain[currentMessageChain.length - 1];
    if (latestMessage) {
      newCompleteMessageMap.get(latestMessage.messageId).latestChildMessageId =
        messages[0].messageId;
    }
  }
  const newCompleteMessageDetail = {
    sessionId: chatSessionId || completeMessageDetail?.sessionId || null,  // TODO: sessionid can be null because it was an initial error. what should happen?
    messageMap: newCompleteMessageMap,
  };
  // setCompleteMessageDetail(newCompleteMessageDetail);
  return newCompleteMessageDetail;
}

class SubmitHandler {
  /**
   * @param {Object} options
   * @param {AbortSignal=} options.signal  Optional parameter for additional control of the abort signal. E.g. stopping the fetch from a button press.
   */
  constructor({
    persona,
    setChatState,
    onMessageHistoryChange,
    chatTitle,
    qgenAsistantId,
    enableQgen,
    setError,
    setLatestAgentStep,
    setDocumentCount,
    signal,
  }) {
    this.persona = persona;
    this.chatTitle = chatTitle;
    this.setChatState = setChatState;
    this.onMessageHistoryChange = onMessageHistoryChange;
    this.qgenAsistantId = qgenAsistantId;
    this.enableQgen = enableQgen;
    this.setError = setError;
    this.setLatestAgentStep = setLatestAgentStep;
    this.setDocumentCount = setDocumentCount;

    this.onSubmit = this.onSubmit.bind(this);
    this.abortSignal = signal || null;
  }

  set messageHistory(history) {
    this._messageHistory = history;
    this.onMessageHistoryChange(history);

    if (history.length === 0) {
      this.completeMessageDetail = ({
        sessionId: null,
        messageMap: new Map(),
      });
    }
  }
  get messageHistory() {
    return this._messageHistory || [];
  }

  currChatSessionId = null;
  completeMessageDetail = {
      sessionId: null,
      messageMap: new Map(),
  }
    
  // Resets error if no message is passed
  handlePacketTimeout(message, promise) {
    this.setError(message || '');
    if (promise) {
      promise.return();
    }
  }

  async onSubmit({
    messageIdToResend,
    messageOverride,
    queryOverride,
    forceSearch,
    isSeededChat,
    message,
  } = {}) {
    if (this.currChatSessionId === null) {
      try {
        this.currChatSessionId = await createChatSession(
          this.persona,
          this.chatTitle,
        );
      } catch (error) {
        this.setError("Failed to create a chat session.");
        return;
      }
    }

    let newCompleteMessageDetail = {};

    const messageToResend = this.messageHistory.find(
      (message) => message.messageId === messageIdToResend,
    );

    const messageMap = this.completeMessageDetail.messageMap;
    const messageToResendParent =
      messageToResend?.parentMessageId !== null &&
      messageToResend?.parentMessageId !== undefined
        ? messageMap.get(messageToResend.parentMessageId)
        : null;
    const messageToResendIndex = messageToResend
      ? this.messageHistory.indexOf(messageToResend)
      : null;
    if (!messageToResend && messageIdToResend !== undefined) {
      // eslint-disable-next-line no-console
      console.log({
        message:
          'Failed to re-send message - please refresh the page and try again.',
        type: 'error',
      });
      return;
    }

    let currMessage = messageToResend ? messageToResend.message : message;
    if (messageOverride) {
      currMessage = messageOverride;
    }
    const currMessageHistory =
      messageToResendIndex !== null
        ? this.messageHistory.slice(0, messageToResendIndex)
        : this.messageHistory;
    let parentMessage =
      messageToResendParent ||
      (currMessageHistory.length > 0
        ? currMessageHistory[currMessageHistory.length - 1]
        : null) ||
      (messageMap.size === 1 ? Array.from(messageMap.values())[0] : null);

    // if we're resending, set the parent's child to null
    // we will use tempMessages until the regenerated message is complete
    const messageUpdates = [
      {
        messageId: TEMP_USER_MESSAGE_ID,
        message: currMessage,
        type: 'user',
        files: [], // currentMessageFiles,
        toolCalls: [],
        parentMessageId: parentMessage?.messageId || null,
      },
    ];
    if (parentMessage) {
      messageUpdates.push({
        ...parentMessage,
        childrenMessageIds: (parentMessage.childrenMessageIds || []).concat([
          TEMP_USER_MESSAGE_ID,
        ]),
        latestChildMessageId: TEMP_USER_MESSAGE_ID,
      });
    }

    const info = {
      messages: messageUpdates,
      chatSessionId: this.currChatSessionId,
      completeMessageDetail: this.completeMessageDetail,
    };

    const _res = upsertToCompleteMessageMap(info);
    const { messageMap: frozenMessageMap, sessionId: frozenSessionId } = _res;

    // Immediately show the user message
    this.messageHistory = buildLatestMessageChain(frozenMessageMap);
    this.completeMessageDetail = _res;

    // on initial message send, we insert a dummy system message
    // set this as the parent here if no parent is set
    if (!parentMessage && frozenMessageMap.size === 2) {
      parentMessage = frozenMessageMap.get(SYSTEM_MESSAGE_ID) || null;
    }

    // const currentAssistantId = this.persona.id;
    const currentAssistantId = this.persona;

    this.setChatState(ChatState.STREAMING);
    this.setLatestAgentStep(null);  // Clear previous agent step
    this.setDocumentCount(0);  // Clear previous document count

    let answer = '';
    let agentThinking = [];
    let query = null;
    let retrievalType = RetrievalType.None;
    let documents = []; // selectedDocuments;
    let aiMessageImages = null;
    let error = null;
    let finalMessage = null;
    let toolCalls = [];

    const glsm = getLastSuccessfulMessageId;
    const lastSuccessfulMessageId = glsm(currMessageHistory);

    const stack = new CurrentMessageFIFO();
    // here is the problem
    const params = {
      message: currMessage,
      alternateAssistantId: currentAssistantId,
      fileDescriptors: [],
      parentMessageId: lastSuccessfulMessageId,
      chatSessionId: this.currChatSessionId,
      promptId: null,
      filters: {},
      selectedDocumentIds: [],
      queryOverride,
      forceSearch,
      useExistingUserMessage: isSeededChat,
      signal: this.abortSignal,
    };
    const promise = updateCurrentMessageFIFO(params);

    await delay(50);

    // const packetWarningTime = 60000;
    const packetErrorTime = 120000;
    // let warningTimeout = setTimeout(() => {
    //   this.handlePacketTimeout("Chat is taking a long time to reply.");
    // }, packetWarningTime);
    let errorTimeout = setTimeout(() => {
      this.handlePacketTimeout(
        "No response was received from the chat, stopping",
        promise,
      );
    }, packetErrorTime);

    for await (const bit of promise) {
      // clearTimeout(warningTimeouts);
      clearTimeout(errorTimeout);
      this.handlePacketTimeout();

      if (bit.error) {
        stack.error = bit.error;
        throw bit.error;
      } else if (bit.isComplete) {
        stack.isComplete = true;
      } else {
        // warningTimeout = setTimeout(() => {
        //   this.handlePacketTimeout("Chat is taking a long time to reply.");
        // }, packetWarningTime);
        errorTimeout = setTimeout(() => {
          this.handlePacketTimeout(
            "No response was received from the chat, stopping",
            promise,
          );
        }, packetErrorTime);
        stack.push(bit.packet);
      }

      if (stack.isComplete || stack.isEmpty()) {
        // console.log('breaking', stack.isComplete, stack.isEmpty(), stack.stack);
        break;
      }

      await delay(2);

      if (!stack.isEmpty()) {
        const packet = stack.nextPacket();

        if (packet) {
          // console.log('inside packagt', packet, {
          //   has_message_id: Object.hasOwn(packet, 'message_id'),
          //   has_answer_piece: Object.hasOwn(packet, 'answer_piece'),
          //   has_top_docs: Object.hasOwn(packet, 'top_documents'),
          //   has_tool_name: Object.hasOwn(packet, 'tool_name'),
          //   has_file_ids: Object.hasOwn(packet, 'file_ids'),
          //   has_error: Object.hasOwn(packet, 'error'),
          // });

          if (Object.hasOwn(packet, 'answer_piece')) {
            // Check if this is agent thinking or the actual answer
            if (packet.answer_type === 'agent_sub_answer') {
              console.log('[AGENT THINKING] agent_sub_answer:', packet.answer_piece);
              agentThinking.push(packet.answer_piece);
              this.setLatestAgentStep(packet.answer_piece);  // Update status immediately
            } else {
              // Extract thinking tags from reasoning models (<think> or <thinking>)
              const thinkingRegex = /<think(?:ing)?>([\s\S]*?)<\/think(?:ing)?>/gi;
              let piece = packet.answer_piece;
              let match;
              let hadThinking = false;

              while ((match = thinkingRegex.exec(packet.answer_piece)) !== null) {
                console.log('[AGENT THINKING] thinking tag:', match[1].trim());
                agentThinking.push(match[1].trim());
                // Remove the thinking tags from the answer piece
                piece = piece.replace(match[0], '');
                hadThinking = true;
              }

              // A piece can be a lone space between two words, so keep
              // whitespace. Only the residue of a removed thinking tag is
              // dropped.
              if (!hadThinking || piece.trim()) {
                answer += piece;
              }
            }
          } else if (Object.hasOwn(packet, 'agent_piece')) {
            console.log('[AGENT THINKING] agent_piece:', packet.agent_piece);
            agentThinking.push(packet.agent_piece);
            this.setLatestAgentStep(packet.agent_piece);  // Update status immediately
          } else if (Object.hasOwn(packet, 'top_documents')) {
            documents = packet.top_documents;
            query = packet.rephrased_query;
            retrievalType = RetrievalType.Search;
            if (documents && documents.length > 0) {
              // point to the latest message (we don't know the messageId yet, which is why
              // we have to use -1)
              // setSelectedMessageForDocDisplay(TEMP_USER_MESSAGE_ID);
              this.setDocumentCount(documents.length);  // Update document count for status
            }
          } else if (Object.hasOwn(packet, 'tool_name')) {
            toolCalls = [
              {
                tool_name: packet.tool_name,
                tool_args: packet.tool_args,
                tool_result: packet.tool_result,
              },
            ];
          } else if (Object.hasOwn(packet, 'file_ids')) {
            aiMessageImages = packet.file_ids.map((fileId) => {
              return {
                id: fileId,
                type: ChatFileType.IMAGE,
              };
            });
          } else if (packet.error) {
            error = packet.error;
          } else if (Object.hasOwn(packet, 'message_id')) {
            finalMessage = packet;
          }

          const newUserMessageId =
            finalMessage?.parent_message || TEMP_USER_MESSAGE_ID;
          const newAssistantMessageId =
            finalMessage?.message_id || TEMP_ASSISTANT_MESSAGE_ID;

          const localMessages = [
            {
              messageId: newUserMessageId,
              message: currMessage,
              type: 'user',
              files: [],
              toolCalls: [],
              parentMessageId: parentMessage?.messageId || null,
              childrenMessageIds: [newAssistantMessageId],
              latestChildMessageId: newAssistantMessageId,
            },
            {
              messageId: newAssistantMessageId,
              message: error || answer,
              type: error ? 'error' : 'assistant',
              retrievalType,
              query: finalMessage?.rephrased_query || query,
              documents:
                finalMessage?.context_docs?.top_documents ||
                finalMessage?.final_context_docs ||
                documents,
              citations: finalMessage?.citations || {},
              files: finalMessage?.files || aiMessageImages || [],
              toolCalls: finalMessage?.tool_calls || toolCalls,
              agentThinking: (() => {
                console.log('[AGENT THINKING] Setting agentThinking:', agentThinking.length, 'steps');
                return agentThinking;
              })(),
              parentMessageId: newUserMessageId,
              alternateAssistantID: null, // alternativeAssistant?.id,
            },
          ];
          // if (finalMessage) {
          //   console.log({ finalMessage });
          // }
          const replacementsMap = finalMessage
            ? new Map([
                [localMessages[0].messageId, TEMP_USER_MESSAGE_ID],
                [localMessages[1].messageId, TEMP_ASSISTANT_MESSAGE_ID],
              ])
            : null;
          const info = {
            chatSessionId: frozenSessionId,
            completeMessageMapOverride: frozenMessageMap,
            messages: localMessages,
            replacementsMap: replacementsMap,
          };
          newCompleteMessageDetail = upsertToCompleteMessageMap(info);
          this.messageHistory = buildLatestMessageChain(
            newCompleteMessageDetail.messageMap,
          );
        }
      }
    }


    // The stream ended, or timed out, before any packet built a message.
    if (!newCompleteMessageDetail.messageMap) {
      this.setError("No answer was received from the chat. Please try again.");
      return;
    }

    if (
      newCompleteMessageDetail.messageMap &&
      this.enableQgen &&
      typeof this.qgenAsistantId !== 'undefined'
    ) {
      // check if last message comes from assistant
      const { messageMap } = newCompleteMessageDetail;
      const messageList = buildLatestMessageChain(messageMap).reverse();

      const lastMessage = messageList.find((m) => m.type === 'assistant');
      const userMessage = messageList.find((m) => m.type === 'user');
      if (lastMessage && userMessage) {
        const query = userMessage.message;
        const answer = lastMessage.message;
        this.setChatState(ChatState.FETCHING_RELATED);
        const relatedQuestionsText = await fetchRelatedQuestions(
          { query, answer },
          { qgenAsistantId: this.qgenAsistantId }
        );

        lastMessage.relatedQuestions = extractJSON(relatedQuestionsText);

        this.completeMessageDetail({
          ...newCompleteMessageDetail,
          messageMap,
        });
      }
    }

    // Update internal state ready for follow up messages.
    this.messageHistory = buildLatestMessageChain(
      newCompleteMessageDetail.messageMap,
    );
    this.completeMessageDetail = newCompleteMessageDetail;
    this.setChatState(ChatState.READY);
  }
}

function extractJSON(str) {
  const regex = /\[([\s\S]*?)\]/;
  const match = str.match(regex);

  if (match) {
    const jsonText = match[0];
    // TODO: do we need safety here?
    return JSON.parse(jsonText);
  } else {
    return str.split('\n').map((question) => ({ question }));
  }
}

export function useBackendChat({
  persona,
  qgenAsistantId,
  enableQgen,
  signal,
}) {
  const [error, _setError] = React.useState('');
  const [chatState, setChatState] = React.useState(ChatState.AWAITING_START);
  const [messageHistory, setMessageHistory] = React.useState([]);
  const [messageToSubmit, setMessageToSubmit] = React.useState(null);
  const [lastSubmittedMessage, setLastSubmittedMessage] = React.useState('');
  const [latestAgentStep, setLatestAgentStep] = React.useState(null);
  const [documentCount, setDocumentCount] = React.useState(0);
  const [isWaking, setIsWaking] = React.useState(false);

  // Ref to track actual current state for async operations
  const chatStateRef = React.useRef(chatState);
  React.useEffect(() => {
    chatStateRef.current = chatState;
  }, [chatState]);

  // Ref to track in-progress wake promise to avoid duplicate health checks
  const wakePromiseRef = React.useRef(null);

  const rewakeDelayInMs =
    config.settings["volto-chatbot"].rewakeDelay * 60 * 1000;
  
  function setError(error) {
    _setError(error instanceof Error ? error.message : error,);
    if (error) {
      setChatState(ChatState.ERRORED);
    }
  }

  /** Try to wake up the API. Will early return if already awake.
   * Uses a shared promise to avoid duplicate health checks.
   * @param {*} currentChatState Value of `chatState`. Passed in to workaround stale React state.
   * @returns {Promise<boolean>} True if wake was successful
   */
  async function wake(currentChatState) {
    // If wake is already in progress, return the existing promise
    if (wakePromiseRef.current) {
      return wakePromiseRef.current;
    }

    const readyForWaking =
      Date.now() - rewakeDelayInMs > localStorage.getItem("chat-last-awake");
    if (currentChatState === ChatState.ERRORED) {
      return false;
    }

    if (readyForWaking) {
      localStorage.setItem("chat-last-awake", Date.now());
    }
    if (currentChatState === ChatState.WAKING) {
      return false;
    }
    if (![ChatState.ASLEEP, ChatState.AWAITING_START, ChatState.SUBMITTING].includes(currentChatState)) {
      return true;
    }

    if (currentChatState !== ChatState.SUBMITTING) {
      setChatState(ChatState.WAKING);
    }
    setIsWaking(true);

    // Create and store the wake promise
    wakePromiseRef.current = (async () => {
      try {
        const wakeResult = await wakeApi();
        if (!!wakeResult) {
          // Check the ACTUAL current state via ref, not the stale parameter
          // This prevents setting state to READY if user submitted while wake was in progress
          const actualCurrentState = chatStateRef.current;
          if (actualCurrentState !== ChatState.SUBMITTING && actualCurrentState !== ChatState.STREAMING) {
            setChatState(ChatState.READY);
          }
          localStorage.setItem("chat-last-awake", Date.now());
          return true;
        }
        return false;
      } catch (err) {
        setError(err.message);
        return false;
      } finally {
        setIsWaking(false);
        wakePromiseRef.current = null;
      }
    })();

    return wakePromiseRef.current;
  }
  React.useEffect(() => {
    if (chatState === ChatState.ASLEEP) {
      return;
    }
    let timeout = null;
    if (chatState === ChatState.READY) {
      timeout = setTimeout(() => {
          setChatState(ChatState.ASLEEP);
        }, rewakeDelayInMs);
    }
    return () => clearTimeout(timeout);
  }, [chatState]);

  // Hold the submit handler to efficiently keep message history across re-renders
  const submitHandler = React.useRef(null);
  React.useEffect(() => {
    // Handle persona being both a full persona call or just an assistant ID if we didn't make the call
    const currentPersona = submitHandler.current?.persona?.id || submitHandler.current?.persona;
    const newPersona = persona?.id || persona;

    if (currentPersona === newPersona) {
      return
    }
    clearChat()
    submitHandler.current = new SubmitHandler({
      messageHistory,
      persona,
      setChatState,
      setError,
      setLatestAgentStep,
      setDocumentCount,
      qgenAsistantId,
      enableQgen,
      onMessageHistoryChange: setMessageHistory
    })
  }, [chatState, persona])

  const clearChat = () => {
    if (submitHandler.current) {
      submitHandler.current.currChatSessionId = null;
      submitHandler.current.messageHistory = [];  // Will trigger `setMessageHistory`
    }
    setError(null);
    if (chatState === ChatState.ERRORED) {
      setChatState(ChatState.READY);
    }
  };

  const handleSubmit = React.useCallback(
    function handleSubmit(input) {
      const onSubmit = submitHandler.current?.onSubmit;

      if (!onSubmit) {
        throw new Error("TESTING: NO SUBMISSION HANDLER");
      }

      setError(null);
      setChatState(ChatState.SUBMITTING);
      setMessageToSubmit(input);
      setLastSubmittedMessage(input.message || '');
    },
    [chatState],
  );
  React.useEffect(() => {
    if (chatState !== ChatState.SUBMITTING) {
      return;
    }
    if (!messageToSubmit) {
      return;
    }

    const onSubmit = submitHandler.current?.onSubmit;

    // Ensure backend is awake before submitting
    async function submitWithWake() {
      try {
        // Use the shared wake function to avoid duplicate health checks
        const isAwake = await wake(ChatState.SUBMITTING);
        if (!isAwake) {
          setError("Failed to connect to the chat backend. Please try again.");
          return;
        }
        await onSubmit(messageToSubmit);
      } catch (errorReason) {
        setChatState(ChatState.ERRORED);
        setError(
          errorReason instanceof Error ? errorReason.message : errorReason,
        );
      }
    }

    submitWithWake();
    setMessageToSubmit(null);
  }, [messageToSubmit, chatState]);

  // Clear the last submitted message when we start streaming (success)
  // Clear latestAgentStep and documentCount when done streaming (READY state)
  React.useEffect(() => {
    if (chatState === ChatState.STREAMING) {
      setLastSubmittedMessage('');
    }
    if (chatState === ChatState.READY) {
      setLatestAgentStep(null);
      setDocumentCount(0);
    }
  }, [chatState]);

  return {
    messages: messageHistory,
    onSubmit: handleSubmit,
    chatState,
    error,
    clearChat,
    wake,
    lastSubmittedMessage,
    clearLastSubmittedMessage: () => setLastSubmittedMessage(''),
    latestAgentStep,
    documentCount,
    isWaking,
  };
}
