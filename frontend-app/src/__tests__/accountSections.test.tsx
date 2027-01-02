import React from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Linking } from 'react-native';
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react-native';
import { ApiError } from '@/api/errors';
import CheckRow from '@/components/account/CheckRow';
import ContactSection from '@/components/account/ContactSection';
import DataSection from '@/components/account/DataSection';
import DeleteAccountSection from '@/components/account/DeleteAccountSection';
import EmailSection from '@/components/account/EmailSection';
import SecuritySection from '@/components/account/SecuritySection';

// The account settings' sections, as the web's (frontend/src/components/account/): the email
// change with a code (4.7), the data export (4.6), withdrawing consent (4.8), and sign-in and
// security (phase 3: passkeys, the email code and the authenticator app at sign-in).

const mockAccount = {
  email: { change: jest.fn(), verify: jest.fn() },
  export: jest.fn(),
  withdrawChildData: jest.fn(),
  withdrawAiProcessing: jest.fn(),
  deleteAccount: jest.fn(),
  mfa: {
    get: jest.fn(),
    setEmail: jest.fn(),
    totp: { start: jest.fn(), verify: jest.fn(), remove: jest.fn() },
  },
};
jest.mock('@/api/account', () => ({
  get account() {
    return mockAccount;
  },
}));
let mockPasskeyUrl: string | null =
  'https://auth-in.example.test/passkeys/add?x=1';
const mockOpenPasskeyPage = jest.fn();
jest.mock('@/api/session', () => ({
  passkeyUrl: () => mockPasskeyUrl,
  openPasskeyPage: (location: string) => mockOpenPasskeyPage(location),
}));
const mockLogout = jest.fn();
jest.mock('@/lib/AuthContext', () => ({
  useAuth: () => ({
    user: { email: 'parent@example.test' },
    logout: mockLogout,
  }),
}));
const mockToast = { success: jest.fn(), error: jest.fn() };
jest.mock('@/lib/toast', () => ({
  get toast() {
    return mockToast;
  },
}));

// The export's file (lib/exportFile.ts, tested on its own): what was written.
const mockWriteExport = jest.fn();
jest.mock('@/lib/exportFile', () => ({
  writeExport: (copy: unknown) => mockWriteExport(copy),
}));
const mockShareAsync = jest.fn();
jest.mock('expo-sharing', () => ({
  shareAsync: (...args: unknown[]) => mockShareAsync(...args),
}));

const press = (label: string) => fireEvent.press(screen.getByLabelText(label));

beforeEach(() => {
  mockAccount.email.change.mockReset().mockResolvedValue(undefined);
  mockAccount.email.verify.mockReset().mockResolvedValue('new@example.test');
  mockAccount.export.mockReset().mockResolvedValue({ account: { id: 'u1' } });
  mockWriteExport.mockReset().mockReturnValue({
    uri: 'file:///cache/superpower-export-2026-12-30.json',
    name: 'superpower-export-2026-12-30.json',
  });
  mockShareAsync.mockReset().mockResolvedValue(undefined);
  mockAccount.withdrawChildData.mockReset().mockResolvedValue(undefined);
  mockAccount.withdrawAiProcessing.mockReset().mockResolvedValue(undefined);
  mockAccount.deleteAccount.mockReset().mockResolvedValue(undefined);
  mockLogout.mockReset().mockResolvedValue(undefined);
  mockAccount.mfa.get
    .mockReset()
    .mockResolvedValue({ email: false, totp: false });
  mockAccount.mfa.setEmail
    .mockReset()
    .mockImplementation((email: boolean) =>
      Promise.resolve({ email, totp: false }),
    );
  mockAccount.mfa.totp.start.mockReset().mockResolvedValue({
    secret: 'JBSWY3DPEHPK3PXP',
    uri: 'otpauth://totp/Superpower%3Aparent%40example.test?secret=JBSWY3DPEHPK3PXP&issuer=Superpower',
  });
  mockAccount.mfa.totp.verify
    .mockReset()
    .mockResolvedValue({ email: false, totp: true });
  mockAccount.mfa.totp.remove
    .mockReset()
    .mockResolvedValue({ email: false, totp: false });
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
  it('offers the copy as a .json file through the share sheet', async () => {
    render(<DataSection onWithdrawn={jest.fn()} />);
    await act(async () => press('Download my data'));
    expect(mockWriteExport).toHaveBeenCalledWith({ account: { id: 'u1' } });
    expect(mockShareAsync).toHaveBeenCalledWith(
      'file:///cache/superpower-export-2026-12-30.json',
      {
        mimeType: 'application/json',
        UTI: 'public.json',
        dialogTitle: 'superpower-export-2026-12-30.json',
      },
    );
  });

  it('says so in its own words when the file or the share sheet fails', async () => {
    mockShareAsync.mockRejectedValueOnce(new Error('no sheet'));
    render(<DataSection onWithdrawn={jest.fn()} />);
    await act(async () => press('Download my data'));
    expect(mockToast.error).toHaveBeenCalledWith(
      "Couldn't make the copy. Please try again.",
    );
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

  it('withdraws the AI permission after confirming, deleting nothing', async () => {
    const onWithdrawn = jest.fn().mockResolvedValue(undefined);
    render(<DataSection onWithdrawn={onWithdrawn} />);
    press('Withdraw permission to use AI');
    expect(screen.getByText('Withdraw permission to use AI?')).toBeTruthy();
    await act(async () =>
      fireEvent.press(screen.getByText('Withdraw permission')),
    );
    expect(mockAccount.withdrawAiProcessing).toHaveBeenCalled();
    expect(mockAccount.withdrawChildData).not.toHaveBeenCalled();
    expect(mockToast.success).toHaveBeenCalledWith(
      'Permission withdrawn. Nothing more is sent to AI.',
    );
    await waitFor(() => expect(onWithdrawn).toHaveBeenCalled());
  });

  it('sends nothing when the AI withdrawal is cancelled', () => {
    render(<DataSection onWithdrawn={jest.fn()} />);
    press('Withdraw permission to use AI');
    fireEvent.press(screen.getByText('Cancel'));
    expect(mockAccount.withdrawAiProcessing).not.toHaveBeenCalled();
  });
});

describe('your data, before the first-run step', () => {
  it('offers only the copy: there is no consent to withdraw', () => {
    render(<DataSection />);
    expect(screen.getByLabelText('Download my data')).toBeTruthy();
    expect(
      screen.queryByLabelText("Withdraw consent for my children's data"),
    ).toBeNull();
    expect(screen.queryByLabelText('Withdraw permission to use AI')).toBeNull();
  });
});

describe('deleting the account', () => {
  const confirm = () => screen.getByLabelText('Your email');
  // The dialog's button: the last "Delete account" (after the section's title and button).
  const deleteInDialog = () => {
    const found = screen.getAllByText('Delete account').at(-1);
    if (!found) throw new Error('no Delete account button');
    return found;
  };

  it('needs the email typed again, then deletes and signs out', async () => {
    render(<DeleteAccountSection />);
    press('Delete account');
    expect(screen.getByText('Delete your account?')).toBeTruthy();
    fireEvent.changeText(confirm(), ' Parent@Example.test ');
    await act(async () => fireEvent.press(deleteInDialog()));
    expect(mockAccount.deleteAccount).toHaveBeenCalledWith(
      'Parent@Example.test',
    );
    expect(mockToast.success).toHaveBeenCalledWith(
      'Your account is being deleted.',
    );
    expect(mockLogout).toHaveBeenCalled();
  });

  it('says what the service refused, and Cancel closes it', async () => {
    mockAccount.deleteAccount.mockRejectedValueOnce(
      new ApiError(400, { code: 'confirmation_mismatch', msg: 'No' }),
    );
    render(<DeleteAccountSection />);
    press('Delete account');
    fireEvent.changeText(confirm(), 'parent@example.test');
    await act(async () => fireEvent.press(deleteInDialog()));
    expect(
      screen.getByText("The email doesn't match your account."),
    ).toBeTruthy();
    expect(mockLogout).not.toHaveBeenCalled();
    fireEvent.changeText(confirm(), 'parent@example.tes');
    expect(
      screen.queryByText("The email doesn't match your account."),
    ).toBeNull();
    // Cancel forgets what was typed.
    fireEvent.press(screen.getByText('Cancel'));
    expect(confirm().props.value).toBe('');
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
    mockOpenPasskeyPage.mockResolvedValueOnce(true);
    setup();
    await act(async () => press('Add a passkey'));
    expect(mockOpenPasskeyPage).toHaveBeenCalledWith('in');
  });

  it("says so when the page can't open, or this build has no managed login", async () => {
    const open = mockOpenPasskeyPage
      .mockReset()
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
    // Cognito offers no passkey to a user with MFA on: the setting says so.
    expect(
      screen.getByText(
        /code to type in\. While it's on, sign-in won't offer your passkey\./,
      ),
    ).toBeTruthy();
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

describe('the authenticator app', () => {
  const clients: QueryClient[] = [];
  afterEach(() => {
    clients.splice(0).forEach(c => c.clear());
    jest.restoreAllMocks();
  });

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
  const start = () => screen.getByLabelText('Set up an authenticator app');

  it('opens the app with the link, shows the key, checks the code, then removes it', async () => {
    const open = jest.spyOn(Linking, 'openURL').mockResolvedValue(undefined);
    setup();
    await waitFor(() =>
      expect(start().props.accessibilityState?.disabled).toBeFalsy(),
    );
    expect(
      screen.getByText(
        /with your password\. While the app is on, sign-in won't offer your passkey\./,
      ),
    ).toBeTruthy();
    await act(async () => press('Set up an authenticator app'));
    expect(screen.getByText('JBSW Y3DP EHPK 3PXP')).toBeTruthy();
    await act(async () => press('Open in authenticator app'));
    expect(open).toHaveBeenCalledWith(
      expect.stringMatching(
        /^otpauth:\/\/totp\/Superpower%3A.*secret=JBSWY3DPEHPK3PXP/,
      ),
    );
    fireEvent.changeText(screen.getByLabelText('Code from the app'), '12345');
    await act(async () => press('Turn on the app'));
    expect(
      screen.getByText('Enter the 6-digit code from the app.'),
    ).toBeTruthy();
    expect(mockAccount.mfa.totp.verify).not.toHaveBeenCalled();
    fireEvent.changeText(screen.getByLabelText('Code from the app'), '123456');
    await act(async () => press('Turn on the app'));
    expect(mockAccount.mfa.totp.verify).toHaveBeenCalledWith('123456');
    expect(mockToast.success).toHaveBeenCalledWith(
      'Sign-in now asks for a code from your authenticator app.',
    );
    await waitFor(() =>
      expect(screen.getByLabelText('Remove authenticator app')).toBeTruthy(),
    );
    expect(
      screen.getByText(
        /your authenticator app\. While the app is on, sign-in won't offer your passkey\./,
      ),
    ).toBeTruthy();
    await act(async () => press('Remove authenticator app'));
    expect(mockAccount.mfa.totp.remove).toHaveBeenCalled();
    await waitFor(() => expect(start()).toBeTruthy());
  });

  it('a wrong code is told so, Cancel keeps it off, and a link no app opens says so', async () => {
    jest.spyOn(Linking, 'openURL').mockRejectedValue(new Error('no app'));
    mockAccount.mfa.totp.verify.mockRejectedValue(
      new ApiError(422, { code: 'invalid_code', msg: 'No' }),
    );
    setup();
    await waitFor(() =>
      expect(start().props.accessibilityState?.disabled).toBeFalsy(),
    );
    await act(async () => press('Set up an authenticator app'));
    await act(async () => press('Open in authenticator app'));
    expect(mockToast.error).toHaveBeenCalledWith(
      'No authenticator app on this phone opened it. Enter the key instead.',
    );
    fireEvent.changeText(screen.getByLabelText('Code from the app'), '654321');
    await act(async () => press('Turn on the app'));
    expect(
      screen.getByText("That code isn't right. Check the app and try again."),
    ).toBeTruthy();
    await act(async () => press('Cancel'));
    expect(screen.queryByLabelText('Code from the app')).toBeNull();
    expect(start()).toBeTruthy();
  });

  it("a setup that can't start, or a removal refused, says so", async () => {
    mockAccount.mfa.totp.start.mockRejectedValue(
      new ApiError(429, 'Too many requests'),
    );
    setup();
    await waitFor(() =>
      expect(start().props.accessibilityState?.disabled).toBeFalsy(),
    );
    await act(async () => press('Set up an authenticator app'));
    expect(mockToast.error).toHaveBeenCalledWith(
      'Too many tries. Please wait a while and try again.',
    );
    expect(screen.queryByLabelText('Code from the app')).toBeNull();
  });

  it('a refused removal keeps the app on', async () => {
    mockAccount.mfa.get.mockResolvedValue({ email: false, totp: true });
    mockAccount.mfa.totp.remove.mockRejectedValue(new Error('offline'));
    setup();
    await waitFor(() =>
      expect(screen.getByLabelText('Remove authenticator app')).toBeTruthy(),
    );
    await act(async () => press('Remove authenticator app'));
    expect(mockToast.error).toHaveBeenCalledWith('offline');
    expect(screen.getByLabelText('Remove authenticator app')).toBeTruthy();
  });
});

describe('ContactSection', () => {
  afterEach(() => jest.restoreAllMocks());

  it('names who to write to and how soon they answer', async () => {
    const open = jest.spyOn(Linking, 'openURL').mockResolvedValue(undefined);
    render(<ContactSection />);
    expect(screen.getByText(/our Grievance Officer at/)).toBeTruthy();
    expect(screen.getByText(/We answer within 30 days/)).toBeTruthy();
    await act(async () =>
      fireEvent.press(screen.getByLabelText('Email grievance@example.com')),
    );
    expect(open).toHaveBeenCalledWith('mailto:grievance@example.com');
  });

  it('without a mail app, shows the address to write to', async () => {
    jest.spyOn(Linking, 'openURL').mockRejectedValue(new Error('no app'));
    jest.spyOn(console, 'error').mockImplementation(() => {});
    render(<ContactSection />);
    await act(async () =>
      fireEvent.press(screen.getByLabelText('Email grievance@example.com')),
    );
    await waitFor(() =>
      expect(mockToast.error).toHaveBeenCalledWith(
        "Couldn't open your mail app. Write to grievance@example.com.",
      ),
    );
  });
});
