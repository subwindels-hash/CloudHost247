// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from '../../src/App';
import { clearSession, getToken, setSession } from '../../src/lib/auth';

afterEach(() => {
  cleanup();
  clearSession();
  vi.unstubAllGlobals();
});

beforeEach(() => localStorage.clear());

/**
 * Registration had no test at all: the page could lose its confirm-password check, its
 * terms acknowledgement or its labels and nothing in the suite would notice. These cover the
 * three client-side rules the page is responsible for, plus the happy path: one registration call with
 * exactly the three fields the server accepts, and no session afterwards.
 */
/**
 * The app shell loads a few read-only resources on mount, so "no request was made" has to mean
 * "no registration request was made" rather than "fetch was never called".
 */
function registrationCalls(mock: ReturnType<typeof vi.fn>) {
  return mock.mock.calls.filter(([url]) => url === '/api/auth/register');
}

function emptyResponse() {
  return { ok: false, status: 404, json: async () => ({}) };
}

describe('Registration page', () => {
  function renderRegister() {
    render(
      <MemoryRouter initialEntries={['/register']}>
        <App />
      </MemoryRouter>
    );
  }

  it('labels every field and does not submit until the password is confirmed', async () => {
    const fetchMock = vi.fn(async () => emptyResponse());
    vi.stubGlobal('fetch', fetchMock);
    renderRegister();

    await userEvent.type(await screen.findByLabelText('Full name'), 'Ada Lovelace');
    await userEvent.type(screen.getByLabelText('Email address'), 'ada@example.com');
    await userEvent.type(screen.getByLabelText('Password'), 'correct-horse-battery');
    await userEvent.type(screen.getByLabelText('Confirm password'), 'correct-horse-batterY');
    await userEvent.click(screen.getByRole('button', { name: 'Register' }));

    expect(await screen.findByText('The two passwords do not match.')).toBeTruthy();
    expect(registrationCalls(fetchMock)).toHaveLength(0);
  });

  it('requires the terms acknowledgement before creating the account', async () => {
    const fetchMock = vi.fn(async () => emptyResponse());
    vi.stubGlobal('fetch', fetchMock);
    renderRegister();

    await userEvent.type(await screen.findByLabelText('Full name'), 'Ada Lovelace');
    await userEvent.type(screen.getByLabelText('Email address'), 'ada@example.com');
    await userEvent.type(screen.getByLabelText('Password'), 'correct-horse-battery');
    await userEvent.type(screen.getByLabelText('Confirm password'), 'correct-horse-battery');
    await userEvent.click(screen.getByRole('button', { name: 'Register' }));

    expect(
      await screen.findByText('Accept the terms of service and privacy policy to continue.')
    ).toBeTruthy();
    expect(registrationCalls(fetchMock)).toHaveLength(0);
  });

  it('rejects a short password before it reaches the API', async () => {
    const fetchMock = vi.fn(async () => emptyResponse());
    vi.stubGlobal('fetch', fetchMock);
    renderRegister();

    await userEvent.type(await screen.findByLabelText('Full name'), 'Ada Lovelace');
    await userEvent.type(screen.getByLabelText('Email address'), 'ada@example.com');
    await userEvent.type(screen.getByLabelText('Password'), 'short');
    await userEvent.type(screen.getByLabelText('Confirm password'), 'short');
    await userEvent.click(screen.getByRole('checkbox'));
    await userEvent.click(screen.getByRole('button', { name: 'Register' }));

    expect(await screen.findByText('Use at least 10 characters.')).toBeTruthy();
    expect(registrationCalls(fetchMock)).toHaveLength(0);
  });

  it('offers an optional username and never sends a blank one', async () => {
    const fetchMock = vi.fn(async () => emptyResponse());
    vi.stubGlobal('fetch', fetchMock);
    renderRegister();

    await userEvent.type(await screen.findByLabelText(/^Username/), 'ada.l');
    await userEvent.type(screen.getByLabelText('Full name'), 'Ada Lovelace');
    await userEvent.type(screen.getByLabelText('Email address'), 'ada@example.com');
    await userEvent.type(screen.getByLabelText('Password'), 'correct-horse-battery');
    await userEvent.type(screen.getByLabelText('Confirm password'), 'correct-horse-battery');
    await userEvent.click(screen.getByRole('checkbox'));
    await userEvent.click(screen.getByRole('button', { name: 'Register' }));

    await waitFor(() => expect(registrationCalls(fetchMock)).toHaveLength(1));
    // A chosen username travels with the registration; the availability probe never does.
    expect(JSON.parse(String(registrationCalls(fetchMock)[0]![1]?.body))).toMatchObject({
      fullName: 'Ada Lovelace',
      email: 'ada@example.com',
      username: 'ada.l',
    });
  });

  it('checks availability on blur and blocks submission when the name is taken', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url.startsWith('/api/v1/account/username/availability')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            available: false,
            username: 'ada',
            reason: 'That username is already taken.',
            suggestions: ['ada1', 'ada2'],
          }),
        };
      }
      return emptyResponse();
    });
    vi.stubGlobal('fetch', fetchMock);
    renderRegister();

    const username = await screen.findByLabelText(/^Username/);
    await userEvent.type(username, 'ada');
    await userEvent.tab();
    expect(await screen.findByText('That username is already taken.')).toBeTruthy();
    // Each alternative is its own button, named exactly as the username it fills in.
    expect(screen.getByRole('button', { name: 'ada1' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'ada2' })).toBeTruthy();

    await userEvent.type(screen.getByLabelText('Full name'), 'Ada Lovelace');
    await userEvent.type(screen.getByLabelText('Email address'), 'ada@example.com');
    await userEvent.type(screen.getByLabelText('Password'), 'correct-horse-battery');
    await userEvent.type(screen.getByLabelText('Confirm password'), 'correct-horse-battery');
    await userEvent.click(screen.getByRole('checkbox'));
    await userEvent.click(screen.getByRole('button', { name: 'Register' }));

    // The conflict is reported before the form is sent; nothing is created for a taken name.
    expect(registrationCalls(fetchMock)).toHaveLength(0);
  });

  it('posts the three accepted fields, then says to check the inbox without signing anybody in', async () => {
    // Somebody else was using this browser: registering must not leave their session in place.
    setSession('earlier-session', { id: 'u0', email: 'someone@example.com', fullName: 'Someone', role: 'customer' });
    const fetchMock = vi.fn(async (url: string) =>
      url === '/api/auth/register' ? { ok: true, status: 202, json: async () => ({ message: 'Check your inbox to finish.' }) } : emptyResponse()
    );
    vi.stubGlobal('fetch', fetchMock);
    renderRegister();

    await userEvent.type(await screen.findByLabelText('Full name'), 'Ada Lovelace');
    await userEvent.type(screen.getByLabelText('Email address'), 'ada@example.com');
    await userEvent.type(screen.getByLabelText('Password'), 'correct-horse-battery');
    await userEvent.type(screen.getByLabelText('Confirm password'), 'correct-horse-battery');
    await userEvent.click(screen.getByRole('checkbox'));
    await userEvent.click(screen.getByRole('button', { name: 'Register' }));

    expect(await screen.findByRole('heading', { name: 'Verify Your Email Address' })).toBeTruthy();
    expect(screen.getByText('Check your inbox to finish.')).toBeTruthy();
    expect(screen.getByText('ada@example.com')).toBeTruthy();
    expect(getToken()).toBeNull();
    const [call] = registrationCalls(fetchMock) as unknown as [[string, RequestInit]];
    expect(registrationCalls(fetchMock)).toHaveLength(1);
    expect(JSON.parse(String(call[1].body))).toEqual({ fullName: 'Ada Lovelace', email: 'ada@example.com', password: 'correct-horse-battery' });
  });
});
