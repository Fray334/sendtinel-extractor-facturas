import React from 'react';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({
  fakeAuth: { __fake: true },
  signInMock: vi.fn(),
}));

const { fakeAuth, signInMock } = h;

vi.mock('../services/firebase', () => ({ auth: h.fakeAuth }));
vi.mock('firebase/auth', () => ({
  signInWithEmailAndPassword: (auth: unknown, email: string, password: string) =>
    h.signInMock(auth, email, password),
}));

import { LoginPage } from './LoginPage';

const fillForm = async (email: string, password: string) => {
  await userEvent.type(screen.getByLabelText(/correo electrónico/i), email);
  await userEvent.type(screen.getByLabelText(/contraseña/i), password);
};

const submitForm = async () => {
  await userEvent.click(screen.getByRole('button', { name: /iniciar sesión/i }));
};

beforeEach(() => {
  signInMock.mockReset();
});

describe('LoginPage', () => {
  it('renders the email and password inputs and submit button', () => {
    render(<LoginPage />);
    expect(screen.getByLabelText(/correo electrónico/i)).toBeInTheDocument();
    expect(screen.getByLabelText(/contraseña/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /iniciar sesión/i })).toBeInTheDocument();
  });

  it('calls signInWithEmailAndPassword with the firebase auth and typed credentials', async () => {
    signInMock.mockResolvedValue({ user: { email: 'a@b.com' } });
    render(<LoginPage />);

    await fillForm('a@b.com', 'secret123');
    await submitForm();

    expect(signInMock).toHaveBeenCalledTimes(1);
    expect(signInMock).toHaveBeenCalledWith(fakeAuth, 'a@b.com', 'secret123');
  });

  it('does not show an error on a successful sign-in', async () => {
    signInMock.mockResolvedValue({ user: { email: 'a@b.com' } });
    render(<LoginPage />);

    await fillForm('a@b.com', 'secret123');
    await submitForm();

    expect(screen.queryByText(/correo o contraseña incorrectos/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/error al iniciar sesión/i)).not.toBeInTheDocument();
  });

  it.each([
    ['auth/invalid-credential', /correo o contraseña incorrectos/i],
    ['auth/wrong-password', /correo o contraseña incorrectos/i],
    ['auth/user-not-found', /correo o contraseña incorrectos/i],
    ['auth/too-many-requests', /demasiados intentos/i],
    ['auth/invalid-email', /correo electrónico no es válido/i],
    ['auth/network-request-failed', /error al iniciar sesión/i],
  ])('maps firebase code %s to the expected user-facing message', async (code, messageRe) => {
    signInMock.mockRejectedValue(Object.assign(new Error('boom'), { code }));
    render(<LoginPage />);

    await fillForm('a@b.com', 'wrong-pass');
    await submitForm();

    expect(await screen.findByText(messageRe)).toBeInTheDocument();
  });

  it('falls back to the generic error when the error has no code', async () => {
    signInMock.mockRejectedValue(new Error('network down'));
    render(<LoginPage />);

    await fillForm('a@b.com', 'secret123');
    await submitForm();

    expect(await screen.findByText(/error al iniciar sesión/i)).toBeInTheDocument();
  });

  it('clears a previously shown error when a new submit starts', async () => {
    signInMock.mockRejectedValueOnce(Object.assign(new Error(), { code: 'auth/invalid-credential' }));
    render(<LoginPage />);

    await fillForm('a@b.com', 'wrong');
    await submitForm();
    expect(await screen.findByText(/correo o contraseña incorrectos/i)).toBeInTheDocument();

    let resolveSignIn: (v: unknown) => void = () => {};
    signInMock.mockImplementationOnce(
      () => new Promise((resolve) => { resolveSignIn = resolve; })
    );

    await userEvent.click(screen.getByRole('button', { name: /iniciar sesión/i }));

    expect(screen.queryByText(/correo o contraseña incorrectos/i)).not.toBeInTheDocument();

    resolveSignIn({ user: { email: 'a@b.com' } });
    await screen.findByRole('button', { name: /iniciar sesión/i });
  });

  it('disables the submit button and shows the loading label while signing in', async () => {
    let resolveSignIn: (v: unknown) => void = () => {};
    signInMock.mockImplementation(
      () => new Promise((resolve) => { resolveSignIn = resolve; })
    );
    render(<LoginPage />);

    await fillForm('a@b.com', 'secret123');
    await submitForm();

    const button = screen.getByRole('button', { name: /iniciando sesión/i });
    expect(button).toBeDisabled();

    resolveSignIn({ user: { email: 'a@b.com' } });
    await screen.findByRole('button', { name: /iniciar sesión/i });
  });
});
