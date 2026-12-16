// @vitest-environment jsdom
/**
 * A server open to the network with no account says so on screen (2.15.0) — the startup log alone reaches nobody who
 * installed and walked away. The banner offers "Create the first administrator".
 */
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { StatusBanners } from '../src/app/StatusBanners.js';

const base = {
  t: (text: string) => text,
  confirmQuit: false,
  onQuit: () => undefined,
  onCancelQuit: () => undefined,
  demoLocked: false,
  sampleLocked: false,
  signupAllowed: false,
  onSignup: () => undefined,
  onCloseSampleLocked: () => undefined,
  onCloseError: () => undefined,
  onToken: () => undefined,
  onReload: () => undefined,
  onCloseNotice: () => undefined,
  onCloseFixReport: () => undefined,
};

describe('open-to-network banner', () => {
  afterEach(cleanup);

  it('shows the warning and opens the first-administrator screen', () => {
    const onCreateAdmin = vi.fn();
    render(<StatusBanners {...base} openToNetwork onCreateAdmin={onCreateAdmin} />);
    expect(screen.getByRole('alert').textContent).toContain('같은 망의 누구나');
    fireEvent.click(screen.getByText('첫 관리자 만들기'));
    expect(onCreateAdmin).toHaveBeenCalledTimes(1);
  });

  it('is absent when the server is not open', () => {
    render(<StatusBanners {...base} openToNetwork={false} onCreateAdmin={() => undefined} />);
    expect(screen.queryByText('첫 관리자 만들기')).toBeNull();
  });
});
