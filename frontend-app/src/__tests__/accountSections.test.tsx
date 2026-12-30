import React from 'react';
import { Linking, Share } from 'react-native';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react-native';
import { ApiError } from '@/api/errors';
import CheckRow from '@/components/account/CheckRow';
import DataSection from '@/components/account/DataSection';
import EmailSection from '@/components/account/EmailSection';
import SecuritySection from '@/components/account/SecuritySection';

// The account settings' sections, as the web's (frontend/src/components/account/): the email
// change with a code (4.7), the data export (4.6), withdrawing consent (4.8), and sign-in and
// security (phase 3: passkeys, the email code at sign-in).

const mockAccount = {
  email: { change: jest.fn(), verify: jest.fn() },
  export: jest.fn(),
  withdrawChildData: jest.fn(),
  mfa: { get: jest.fn(), setEmail: jest.fn() },
};
jest.mock('@/api/account', () => ({
  get account() {
    return mockAccount;
  },
}));
let mockPasskeyUrl: string | null =
  'https://auth-in.example.test/passkeys/add?x=1';
jest.mock('@/api/session', () => ({
  passkeyUrl: () => mockPasskeyUrl,
}));
const mockToast = { success: jest.fn(), error: jest.fn() };
jest.mock('@/lib/toast', () => ({
  get toast() {
    return mockToast;
  },
}));

const press = (label: string) => fireEvent.press(screen.getByLabelText(label));

beforeEach(() => {
  mockAccount.email.change.mockReset().mockResolvedValue(undefined);
  mockAccount.email.verify.mockReset().mockResolvedValue('new@example.test');
  mockAccount.export.mockReset().mockResolvedValue({ account: { id: 'u1' } });
  mockAccount.withdrawChildData.mockReset().mockResolvedValue(undefined);
  mockAccount.mfa.get.mockReset().mockResolvedValue({ email: false });
  mockAccount.mfa.setEmail
    .mockReset()
    .mockImplementation((email: boolean) => Promise.resolve({ email }));
  mockPasskeyUrl = 'https://auth-in.example.test/passkeys/add?x=1';
  mockToast.success.mockReset();
  mockToast.error.mockReset();
  jest.spyOn(console, 'error').mockImplementation(() => {});
});

describe('the sign-in email', () => {
  function setup() {
    const onChanged = jest.fn().mockResolvedValue(undefined);
    render(<EmailSection email="old@example.test" onChanged={onChanged} />);
    return onChanged;
  }

  it('sends a code, checks it, and reads the account again', async () => {
    const onChanged = setup();
    expect(screen.getByText('old@example.test')).toBeTruthy();
    fireEvent.changeText(
      screen.getByLabelText('New email'),
      ' new@example.test ',
    );
    await act(async () => press('Send a code'));
    expect(mockAccount.email.change).toHaveBeenCalledWith('new@example.test');

    const codeField = screen.getByLabelText('Code sent to new@example.test');
    fireEvent.changeText(codeField, '12');
    await act(async () => press('Change email'));
    expect(
      screen.getByText('Enter the 6-digit code from the email.'),
    ).toBeTruthy();
    expect(mockAccount.email.verify).not.toHaveBeenCalled();

    fireEvent.changeText(codeField, '123456');
    await act(async () => press('Change email'));
    expect(mockAccount.email.verify).toHaveBeenCalledWith('123456');
    expect(mockToast.success).toHaveBeenCalledWith(
      'Your sign-in email is now new@example.test.',
    );
    expect(onChanged).toHaveBeenCalled();
    expect(screen.getByLabelText('New email')).toBeTruthy();
  });

  it('says what the service refused, and Cancel goes back', async () => {
    setup();
    mockAccount.email.change.mockRejectedValueOnce(
      new ApiError(409, { code: 'email_in_use', msg: 'Taken' }),
    );
    fireEvent.changeText(
      screen.getByLabelText('New email'),
      'taken@example.test',
    );
    await act(async () => press('Send a code'));
    expect(
      screen.getByText('That email already has an account here.'),
    ).toBeTruthy();

    await act(async () => press('Send a code'));
    mockAccount.email.verify.mockRejectedValueOnce(
      new ApiError(400, { code: 'code_expired', msg: 'Old' }),
    );
    fireEvent.changeText(
      screen.getByLabelText('Code sent to taken@example.test'),
      '654321',
    );
    await act(async () => press('Change email'));
    expect(
      screen.getByText('That code has expired. Send a new one.'),
    ).toBeTruthy();
    press('Cancel');
    expect(screen.getByLabelText('New email')).toBeTruthy();
  });

  it('sends nothing for an empty address', async () => {
    setup();
    fireEvent.changeText(screen.getByLabelText('New email'), '   ');
    await act(async () => press('Send a code'));
    expect(mockAccount.email.change).not.toHaveBeenCalled();
  });
});

describe('your data', () => {
  it('offers the copy through the share sheet', async () => {
    const share = jest
      .spyOn(Share, 'share')
      .mockResolvedValue({ action: 'sharedAction', activityType: undefined });
    render(<DataSection onWithdrawn={jest.fn()} />);
    await act(async () => press('Download my data'));
    const [content] = share.mock.calls[0] as [
      { title: string; message: string },
    ];
    expect(content.title).toMatch(
      /^superpower-export-\d{4}-\d{2}-\d{2}\.json$/,
    );
    expect(JSON.parse(content.message)).toEqual({ account: { id: 'u1' } });
  });

  it('says when the copy could not be made', async () => {
    mockAccount.export.mockRejectedValueOnce(new ApiError(429, 'Too many'));
    render(<DataSection onWithdrawn={jest.fn()} />);
    await act(async () => press('Download my data'));
    expect(mockToast.error).toHaveBeenCalledWith(
      'You can download a copy 3 times an hour. Try again later.',
    );
  });

  it('withdraws consent after confirming, then reads the account again', async () => {
    const onWithdrawn = jest.fn().mockResolvedValue(undefined);
    render(<DataSection onWithdrawn={onWithdrawn} />);
    press("Withdraw consent for my children's data");
    expect(screen.getByText('Withdraw consent?')).toBeTruthy();
    await act(async () =>
      fireEvent.press(screen.getByText('Withdraw consent')),
    );
    expect(mockAccount.withdrawChildData).toHaveBeenCalled();
    expect(mockToast.success).toHaveBeenCalled();
    await waitFor(() => expect(onWithdrawn).toHaveBeenCalled());
  });

  it('keeps the dialog and says so when the withdrawal fails', async () => {
    mockAccount.withdrawChildData.mockRejectedValueOnce(new Error('offline'));
    const onWithdrawn = jest.fn();
    render(<DataSection onWithdrawn={onWithdrawn} />);
    press("Withdraw consent for my children's data");
    await act(async () =>
      fireEvent.press(screen.getByText('Withdraw consent')),
    );
    expect(mockToast.error).toHaveBeenCalled();
    expect(onWithdrawn).not.toHaveBeenCalled();
    expect(screen.getByText('Withdraw consent?')).toBeTruthy();
    fireEvent.press(screen.getByText('Cancel'));
  });
});

describe('a check row', () => {
  it('is a checkbox named by its text, toggled by the whole row', () => {
    const onChange = jest.fn();
    render(
      <CheckRow
        checked={false}
        onChange={onChange}
        label="I agree."
        note="(version 1)"
      />,
    );
    const box = screen.getByLabelText('I agree.');
    expect(box.props.accessibilityState).toEqual(
      expect.objectContaining({ checked: false }),
    );
    expect(screen.getByText('(version 1)', { exact: false })).toBeTruthy();
    fireEvent.press(box);
    expect(onChange).toHaveBeenCalledWith(true);
  });
});

describe('sign-in and security', () => {
  const clients: QueryClient[] = [];
  afterEach(() => clients.splice(0).forEach(c => c.clear()));

  function setup() {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    clients.push(client);
    render(
      <QueryClientProvider client={client}>
        <SecuritySection location="in" />
      </QueryClientProvider>,
    );
  }
  const toggle = () => screen.getByLabelText('Email code at sign-in');

  it("opens managed login's add-a-passkey page", async () => {
    const open = jest.spyOn(Linking, 'openURL').mockResolvedValue(undefined);
    setup();
    await act(async () => press('Add a passkey'));
    expect(open).toHaveBeenCalledWith(
      'https://auth-in.example.test/passkeys/add?x=1',
    );
  });

  it("says so when the page can't open, or this build has no managed login", async () => {
    const open = jest
      .spyOn(Linking, 'openURL')
      .mockRejectedValue(new Error('no browser'));
    setup();
    await act(async () => press('Add a passkey'));
    expect(mockToast.error).toHaveBeenCalledWith(
      "Couldn't open the sign-in page. Please try again.",
    );
    mockPasskeyUrl = null;
    open.mockClear();
    await act(async () => press('Add a passkey'));
    expect(open).not.toHaveBeenCalled();
    expect(mockToast.error).toHaveBeenLastCalledWith(
      "Passkeys can't be added in this build.",
    );
  });

  it('turns the email code on and off', async () => {
    setup();
    await waitFor(() => expect(toggle().props.disabled).toBeFalsy());
    expect(toggle().props.value).toBe(false);
    await act(async () => fireEvent(toggle(), 'valueChange', true));
    expect(mockAccount.mfa.setEmail).toHaveBeenCalledWith(true);
    await waitFor(() => expect(toggle().props.value).toBe(true));
    expect(mockToast.success).toHaveBeenCalledWith(
      "We'll email you a code each time you sign in with your password.",
    );
    await act(async () => fireEvent(toggle(), 'valueChange', false));
    await waitFor(() => expect(toggle().props.value).toBe(false));
    expect(mockToast.success).toHaveBeenLastCalledWith(
      'Sign-in no longer asks for an emailed code.',
    );
  });

  it('a refused change says so and keeps the setting', async () => {
    mockAccount.mfa.setEmail.mockRejectedValue(
      new ApiError(429, 'Too many requests'),
    );
    setup();
    await waitFor(() => expect(toggle().props.disabled).toBeFalsy());
    await act(async () => fireEvent(toggle(), 'valueChange', true));
    await waitFor(() =>
      expect(mockToast.error).toHaveBeenCalledWith(
        'Too many changes. Please wait a while and try again.',
      ),
    );
    expect(toggle().props.value).toBe(false);
  });

  it("a setting that can't be read offers to try again", async () => {
    mockAccount.mfa.get.mockRejectedValueOnce(new ApiError(503, 'No'));
    setup();
    await waitFor(() =>
      expect(screen.getByText(/Couldn't load this setting/)).toBeTruthy(),
    );
    expect(toggle().props.disabled).toBe(true);
    await act(async () => press('Try again'));
    await waitFor(() => expect(toggle().props.disabled).toBeFalsy());
  });
});
