import React from 'react';
import ChatWindow from '@eeacms/volto-chatbot/ChatBlock/ChatWindow';
import { useChatConfig } from './ConfigProvider.jsx';
import { SourcesView } from './SourcesView.jsx';

// The expanded state. ChatWindow is the add-on's component, imported in place and
// unmodified — everything it needs that Volto used to provide comes from the
// shims and the seeded registry.
export function Panel({ onClose }) {
  const config = useChatConfig();

  return (
    <div className="chat-panel">
      <header className="chat-panel__header">
        <span className="chat-panel__title">{config.chatTitle}</span>
        {/* Minimise, not close: the loader hides the frame and keeps the
            conversation for the next open. */}
        <button type="button" onClick={onClose} aria-label="Minimise chat">
          <svg
            width="18"
            height="18"
            viewBox="0 0 18 18"
            aria-hidden="true"
            focusable="false"
          >
            <line
              x1="4"
              y1="9"
              x2="14"
              y2="9"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
            />
          </svg>
        </button>
      </header>
      <div className="chat-panel__row">
        <div className="chat-panel__body">
          {/*
            `assistant` is what ChatWindow feeds to useBackendChat, and it is what
            builds the chat controller that owns onSubmit. That controller is only
            constructed when the id differs from the one already held, so leaving
            it undefined means undefined !== undefined is false, no controller is
            ever built, and every submit throws before a request is made.
          */}
          <ChatWindow
            {...config}
            assistant={config.personaId}
            persona={config.persona}
            placeholderPrompt={config.placeholderPrompt}
          />
        </div>
        {/* Beside the conversation where the frame is wide enough for both, as
            the Volto sidebar puts it; over the conversation where it is not. */}
        <SourcesView />
      </div>
    </div>
  );
}

export default Panel;
