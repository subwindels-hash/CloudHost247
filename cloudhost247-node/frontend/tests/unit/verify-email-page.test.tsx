// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import VerifyEmailPage from '../../src/pages/VerifyEmailPage';
import { getStoredUser, getToken, setSession } from '../../src/lib/auth';

/** A server whose answers are looked up by path at call time, so a test can change its mind midway. */
type Reply = { status?: number; body: unknown };
let server: Record<string, Reply>;
let calls: Array<{ path: string; body: unknown }>;

const user = { id: 'u1', email: 'ada@example.com', fullName: 'Ada', role: 'customer', emailVerified: false };

function open(path = '/verify-email', state?: unknown) {
  return render(
    <MemoryRouter initialEntries={[{ pathname: path.split('?')[0]!, search: path.includes('?') ? `?${path.split('?')[1]}` : '', state }]}>
      <Routes>
        <Route path="/verify-email" element={<VerifyEmailPage />} />
        <Route path="/dashboard" element={<div>Customer dashboard</div>} />
        <Route path="/admin" element={<div>Admin dashboard</div>} />
        <Route path="/servers/new" element={<div>Resumed task</div>} />
        <Route path="/login" element={<div>Login page</div>} />
      </Routes>
    </MemoryRouter>
  );
}

beforeEach(() => {
  localStorage.clear();
  calls = [];
  server = { '/api/auth/me': { body: { user: { ...user, accountDeletionScheduledAt: '2027-01-05T10:00:00Z' } } } };
  vi.stubGlobal('fetch', vi.fn(async (path: string, init?: RequestInit) => {
    calls.push({ path, body: init?.body ? JSON.parse(String(init.body)) : null });
    const reply = server[path] ?? { status: 404, body: { error: 'NOT_FOUND', message: path } };
    const status = reply.status ?? 200;
    return { ok: status < 400, status, json: async () => reply.body };
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('email verification page', () => {
  it('explains the hold, the five-day deletion and every way forward', async () => {
    setSession('t', user);
    open();
    expect(screen.getByRole('heading', { name: 'Verify Your Email Address' })).toBeTruthy();
    expect(screen.getByText('Your account has been created successfully, but your email address has not yet been verified. Please check your inbox and click the verification link to unlock your dashboard.')).toBeTruthy();
    expect(screen.getByText('Your account will be automatically deleted if your email address is not verified within five days of registration.')).toBeTruthy();
    for (const name of ['Resend Verification Email', 'Change Email Address', 'Sign Out']) expect(screen.getByRole('button', { name })).toBeTruthy();
    expect(await screen.findByText(/Verify by/)).toBeTruthy();
    // The page updates the session it reads; that must not turn into a request loop.
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(calls).toHaveLength(1);
  });

  it('does not threaten deletion when none is scheduled', async () => {
    server['/api/auth/me'] = { body: { user: { ...user, accountDeletionScheduledAt: null } } };
    setSession('t', user);
    open();
    await waitFor(() => expect(screen.queryByText(/automatically deleted/)).toBeNull());
  });

  it('resends, reports a refusal, and signs out', async () => {
    setSession('t', user);
    open();
    server['/api/auth/email-verification/resend'] = { status: 202, body: { message: 'Queued.', alreadyVerified: false } };
    await userEvent.click(screen.getByRole('button', { name: 'Resend Verification Email' }));
    expect(await screen.findByText('Queued.')).toBeTruthy();
    server['/api/auth/email-verification/resend'] = { status: 429, body: { error: 'X', message: 'Too many.' } };
    await userEvent.click(screen.getByRole('button', { name: 'Resend Verification Email' }));
    expect((await screen.findByRole('alert')).textContent).toBe('Too many.');
    await userEvent.click(screen.getByRole('button', { name: 'Sign Out' }));
    await waitFor(() => expect(getToken()).toBeNull());
    expect(screen.getByRole('link', { name: 'Log in' })).toBeTruthy();
  });

  it('asks for the password to change the address, and keeps showing the current one until the link is opened', async () => {
    setSession('t', user);
    open();
    server['/api/auth/email-verification/change-email'] = { status: 202, body: { message: 'If right@example.com can be used, we have sent it a link.' } };
    await userEvent.click(screen.getByRole('button', { name: 'Change Email Address' }));
    await userEvent.type(screen.getByLabelText('New email address'), 'right@example.com');
    await userEvent.type(screen.getByLabelText('Current password'), 'secret');
    await userEvent.click(screen.getByRole('button', { name: 'Send a link to this address' }));
    expect(await screen.findByText('If right@example.com can be used, we have sent it a link.')).toBeTruthy();
    expect(screen.queryByLabelText('Current password')).toBeNull();
    expect(screen.getByText('ada@example.com')).toBeTruthy();
    expect(getToken()).toBe('t');
    expect(calls.find((c) => c.path.endsWith('change-email'))!.body).toEqual({ email: 'right@example.com', password: 'secret' });
  });

  it('after registering, repeats what the server said and resends without asking for the address again', async () => {
    open('/verify-email', { email: 'ada@example.com', message: 'Check your inbox.' });
    expect(screen.getByText('Check your inbox.')).toBeTruthy();
    expect(screen.getByText('Your account will be automatically deleted if your email address is not verified within five days of registration.')).toBeTruthy();
    server['/api/auth/email-verification/resend'] = { status: 202, body: { message: 'If that address is waiting, a link is on its way.' } };
    await userEvent.click(screen.getByRole('button', { name: 'Resend Verification Email' }));
    expect(await screen.findByText('If that address is waiting, a link is on its way.')).toBeTruthy();
    expect(calls).toEqual([{ path: '/api/auth/email-verification/resend', body: { email: 'ada@example.com' } }]);
  });

  it('asks a visitor for the address when it does not know it', async () => {
    open();
    server['/api/auth/email-verification/resend'] = { status: 202, body: { message: 'Sent if waiting.' } };
    await userEvent.type(screen.getByLabelText('Email address'), 'bob@example.com');
    await userEvent.click(screen.getByRole('button', { name: 'Resend Verification Email' }));
    expect(await screen.findByText('Sent if waiting.')).toBeTruthy();
    expect(calls[0]!.body).toEqual({ email: 'bob@example.com' });
  });

  it('unlocks by itself once the link has been used elsewhere, and resumes the interrupted task', async () => {
    setSession('t', user);
    open('/verify-email', { from: '/servers/new' });
    await screen.findByText(/Verify by/);
    server['/api/auth/me'] = { body: { user: { ...user, emailVerified: true } } };
    window.dispatchEvent(new Event('focus'));
    expect(await screen.findByText('Your email address has been verified.')).toBeTruthy();
    expect(await screen.findByText('Resumed task', undefined, { timeout: 4000 })).toBeTruthy();
    expect(getStoredUser()?.emailVerified).toBe(true);
  });

  it('redeems a link only on request, then opens the dashboard for the role', async () => {
    const admin = { ...user, role: 'admin' };
    setSession('t', admin);
    server['/api/auth/email-verification/confirm'] = { body: { message: 'Verified.' } };
    server['/api/auth/me'] = { body: { user: { ...admin, emailVerified: true } } };
    open('/verify-email?token=abc');
    expect(calls).toHaveLength(0);
    await userEvent.click(screen.getByRole('button', { name: 'Verify email address' }));
    await userEvent.click(await screen.findByRole('link', { name: 'Go to your dashboard' }));
    expect(screen.getByText('Admin dashboard')).toBeTruthy();
  });

  it('sends a guest to log in after redeeming, and shows why a used or expired link failed', async () => {
    server['/api/auth/email-verification/confirm'] = { status: 400, body: { error: 'VALIDATION_ERROR', message: 'This link is invalid or has expired.' } };
    open('/verify-email?token=abc');
    await userEvent.click(screen.getByRole('button', { name: 'Verify email address' }));
    expect((await screen.findByRole('alert')).textContent).toContain('invalid or has expired');
    server['/api/auth/email-verification/confirm'] = { body: { message: 'Verified.' } };
    await userEvent.click(screen.getByRole('button', { name: 'Verify email address' }));
    expect(await screen.findByText('Login page')).toBeTruthy();
  });
});
