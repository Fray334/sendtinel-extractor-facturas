import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({
  initializeAppMock: vi.fn(() => ({ name: 'test-app' })),
  getAuthMock: vi.fn(() => ({ currentUser: null })),
}));

vi.mock('firebase/app', () => ({
  initializeApp: (config: unknown) => h.initializeAppMock(config),
}));

vi.mock('firebase/auth', () => ({
  getAuth: (app: unknown) => h.getAuthMock(app),
}));

describe('firebase.ts', () => {
  beforeEach(() => {
    vi.resetModules();
    h.initializeAppMock.mockClear();
    h.getAuthMock.mockClear();
  });

  it('initializes the firebase app with config from VITE env vars', async () => {
    await import('./firebase');

    expect(h.initializeAppMock).toHaveBeenCalledTimes(1);
    expect(h.initializeAppMock).toHaveBeenCalledWith({
      apiKey: 'test-api-key',
      authDomain: 'test.firebaseapp.com',
      projectId: 'test-project',
      storageBucket: 'test.appspot.com',
      messagingSenderId: '1234567890',
      appId: '1:1234567890:web:abc',
    });
  });

  it('calls getAuth with the initialized app', async () => {
    await import('./firebase');

    expect(h.getAuthMock).toHaveBeenCalledTimes(1);
    const app = h.initializeAppMock.mock.results[0].value;
    expect(h.getAuthMock).toHaveBeenCalledWith(app);
  });

  it('exports the auth instance returned by getAuth', async () => {
    const mod = await import('./firebase');
    const expected = h.getAuthMock.mock.results[0].value;
    expect(mod.auth).toBe(expected);
  });
});
