import React from 'react';
import { render, screen, act, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { User } from 'firebase/auth';

type AuthCallback = (user: User | null) => void;

const h = vi.hoisted(() => {
  const fakeAuth = { __fake: true };
  const unsubscribeSpy = vi.fn();
  let authCallback: ((user: unknown) => void) | null = null;
  const onAuthStateChangedMock = vi.fn((_auth: unknown, cb: (user: unknown) => void) => {
    authCallback = cb;
    return unsubscribeSpy;
  });
  const signOutMock = vi.fn(async () => {});
  return {
    fakeAuth,
    unsubscribeSpy,
    onAuthStateChangedMock,
    signOutMock,
    getCallback: () => authCallback,
    resetCallback: () => {
      authCallback = null;
    },
  };
});

const { fakeAuth, unsubscribeSpy, onAuthStateChangedMock, signOutMock } = h;

vi.mock('./firebase', () => ({ auth: h.fakeAuth }));
vi.mock('firebase/auth', () => ({
  onAuthStateChanged: (auth: unknown, cb: AuthCallback) => h.onAuthStateChangedMock(auth, cb),
  signOut: (auth: unknown) => h.signOutMock(auth),
}));

import { AuthProvider, useAuth } from './AuthContext';

const Consumer: React.FC = () => {
  const { user, loading, signOut } = useAuth();
  return (
    <div>
      <div data-testid="loading">{String(loading)}</div>
      <div data-testid="user">{user ? user.email ?? 'no-email' : 'null'}</div>
      <button onClick={() => signOut()}>sign-out</button>
    </div>
  );
};

beforeEach(() => {
  h.resetCallback();
  unsubscribeSpy.mockClear();
  onAuthStateChangedMock.mockClear();
  signOutMock.mockClear();
});

describe('useAuth (default context)', () => {
  it('returns loading=true and user=null when used outside a provider', () => {
    render(<Consumer />);
    expect(screen.getByTestId('loading')).toHaveTextContent('true');
    expect(screen.getByTestId('user')).toHaveTextContent('null');
  });
});

describe('AuthProvider', () => {
  it('subscribes to onAuthStateChanged with the firebase auth instance', () => {
    render(
      <AuthProvider>
        <Consumer />
      </AuthProvider>
    );
    expect(onAuthStateChangedMock).toHaveBeenCalledTimes(1);
    expect(onAuthStateChangedMock.mock.calls[0][0]).toBe(fakeAuth);
  });

  it('starts in a loading state with no user', () => {
    render(
      <AuthProvider>
        <Consumer />
      </AuthProvider>
    );
    expect(screen.getByTestId('loading')).toHaveTextContent('true');
    expect(screen.getByTestId('user')).toHaveTextContent('null');
  });

  it('exposes the user and clears loading once firebase reports an authed user', async () => {
    render(
      <AuthProvider>
        <Consumer />
      </AuthProvider>
    );

    act(() => {
      h.getCallback()?.({ email: 'alice@example.com' } as User);
    });

    await waitFor(() => {
      expect(screen.getByTestId('loading')).toHaveTextContent('false');
    });
    expect(screen.getByTestId('user')).toHaveTextContent('alice@example.com');
  });

  it('clears loading even when firebase reports a signed-out (null) user', async () => {
    render(
      <AuthProvider>
        <Consumer />
      </AuthProvider>
    );

    act(() => {
      h.getCallback()?.(null);
    });

    await waitFor(() => {
      expect(screen.getByTestId('loading')).toHaveTextContent('false');
    });
    expect(screen.getByTestId('user')).toHaveTextContent('null');
  });

  it('calls firebase signOut when the exposed signOut is invoked', async () => {
    render(
      <AuthProvider>
        <Consumer />
      </AuthProvider>
    );

    await userEvent.click(screen.getByRole('button', { name: 'sign-out' }));

    expect(signOutMock).toHaveBeenCalledTimes(1);
    expect(signOutMock).toHaveBeenCalledWith(fakeAuth);
  });

  it('unsubscribes from onAuthStateChanged on unmount', () => {
    const { unmount } = render(
      <AuthProvider>
        <Consumer />
      </AuthProvider>
    );
    expect(unsubscribeSpy).not.toHaveBeenCalled();
    unmount();
    expect(unsubscribeSpy).toHaveBeenCalledTimes(1);
  });
});
