import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';

vi.mock('@eeacms/volto-chatbot/ChatBlock/ChatWindow', () => ({ default: () => null }));
vi.mock('./SourcesView.jsx', () => ({ SourcesView: () => null }));
vi.mock('./ConfigProvider.jsx', () => ({ useChatConfig: () => ({ chatTitle: 'Ask us' }) }));

import { Panel } from './Panel.jsx';

describe('Panel', () => {
  it('minimises rather than closes: the conversation is kept', () => {
    // The loader hides the frame and keeps it, so the control says minimise.
    const onClose = vi.fn();
    render(<Panel onClose={onClose} />);
    fireEvent.click(screen.getByRole('button', { name: 'Minimise chat' }));
    expect(onClose).toHaveBeenCalledOnce();
    expect(screen.queryByText('×')).toBeNull();
  });
});
