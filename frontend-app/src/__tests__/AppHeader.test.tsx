import React from 'react';
import { Modal, Platform } from 'react-native';
import { act, fireEvent, render, screen } from '@testing-library/react-native';
import type { Child } from '@/api/children';

jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));

const mockLogout = jest.fn();
let mockAuth: { user: unknown; isAuthenticated: boolean };
jest.mock('@/lib/AuthContext', () => ({
  useAuth: () => ({ ...mockAuth, logout: mockLogout }),
}));
const mockToggleTts = jest.fn();
let mockTts = true;
jest.mock('@/lib/TtsContext', () => ({
  useTts: () => ({ ttsEnabled: mockTts, toggleTts: mockToggleTts }),
}));
const mockStopSpeech = jest.fn();
jest.mock('@/lib/tts', () => ({ stopSpeech: () => mockStopSpeech() }));
const mockNavigate = jest.fn();
const mockResetTo = jest.fn();
jest.mock('@/lib/router', () => ({
  navigate: (...a: unknown[]) => mockNavigate(...a),
  resetTo: (...a: unknown[]) => mockResetTo(...a),
}));
let mockView: { mode: 'parent' } | { mode: 'child'; childId: string };
const mockEnter = jest.fn();
const mockExit = jest.fn();
jest.mock('@/lib/ViewModeContext', () => ({
  useViewMode: () => ({
    view: mockView,
    enterChildView: mockEnter,
    exitChildView: mockExit,
  }),
}));
const mockStartOver = jest.fn();
jest.mock('@/hooks/useStartOver', () => ({
  useStartOver: () => ({ doStartOver: mockStartOver, isStartingOver: false }),
}));
let mockKids: Child[] = [];
const mockRefetch = jest.fn();
jest.mock('@/hooks/useChildren', () => ({
  useChildren: () => ({
    list: mockKids,
    isLoading: false,
    isLoadingError: false,
    isFetching: false,
    refetch: mockRefetch,
  }),
}));
const mockDeleteChild = jest.fn();
jest.mock('@/hooks/useDeleteChild', () => ({
  useDeleteChild: () => ({ deleteChild: mockDeleteChild, deletingId: null }),
}));
// The children list is tested on its own (ProfileChildren.test.tsx): here, its callbacks.
jest.mock('@/components/shared/ProfileChildren', () => {
  const {
    Pressable: P,
    Text: T,
    View: V,
  } = jest.requireActual<typeof import('react-native')>('react-native');
  const Stub = (props: {
    list: Child[];
    onRetry: () => void;
    onDelete: (c: Child) => void;
    onChildView: (c: Child) => void;
  }) => (
    <>
      <P accessibilityLabel="Retry children" onPress={props.onRetry} />
      {props.list.map(c => (
        <V key={c.id}>
          <P
            accessibilityLabel={`Delete ${c.name}`}
            onPress={() => props.onDelete(c)}
          />
          <P
            accessibilityLabel={`Child view ${c.name}`}
            onPress={() => props.onChildView(c)}
          />
        </V>
      ))}
      <T>children list</T>
    </>
  );
  return {
    __esModule: true,
    default: Stub,
    ChildAvatar: ({ child }: { child: Child }) => (
      <T>{`avatar ${child.name}`}</T>
    ),
  };
});
jest.mock('@/components/shared/StartOverButton', () => {
  const {
    Pressable: P,
    Text: T,
    View: V,
  } = jest.requireActual<typeof import('react-native')>('react-native');
  return {
    ConfirmModal: (props: {
      open: boolean;
      title: string;
      onCancel: () => void;
      onConfirm: () => void;
    }) =>
      props.open ? (
        <V>
          <T>{props.title}</T>
          <P
            accessibilityLabel={`Confirm ${props.title}`}
            onPress={props.onConfirm}
          />
          <P
            accessibilityLabel={`Cancel ${props.title}`}
            onPress={props.onCancel}
          />
        </V>
      ) : null,
  };
});

import AppHeader from '@/components/layout/AppHeader';

const PARENT = {
  role: 'parent',
  profile: { first_name: 'Sarah', last_name: 'Johnson' },
};
const ARJUN = {
  id: 'c1',
  name: 'Arjun',
  age: 10,
  progress: { conversation: true },
} as unknown as Child;

function setup(props: Partial<React.ComponentProps<typeof AppHeader>> = {}) {
  return render(<AppHeader currentPageName="Home" {...props} />);
}
const press = (label: string) => fireEvent.press(screen.getByLabelText(label));
const openMenu = () => press('Your profile');
const row = (label: string) => fireEvent.press(screen.getByText(label));

beforeEach(() => {
  mockAuth = { user: PARENT, isAuthenticated: true };
  mockTts = true;
  mockView = { mode: 'parent' };
  mockKids = [ARJUN];
  jest.clearAllMocks();
  mockDeleteChild.mockResolvedValue(true);
});

describe('AppHeader', () => {
  it('goes home from the logo, and names the circle of the page', () => {
    setup({ currentPageName: 'GrowthAreas', childId: 'c1' });
    expect(screen.getByText('Grow')).toBeTruthy();
    press('Home');
    expect(mockNavigate).toHaveBeenCalledWith('/Home');
  });

  it('toggles the voice, and stops speaking when it is off', () => {
    const { rerender } = setup();
    press('Turn off voice');
    expect(mockToggleTts).toHaveBeenCalled();
    mockTts = false;
    rerender(<AppHeader currentPageName="Home" />);
    expect(screen.getByLabelText('Turn on voice')).toBeTruthy();
    expect(mockStopSpeech).toHaveBeenCalled();
  });

  it('shows only the voice toggle while signed out', () => {
    mockAuth = { user: null, isAuthenticated: false };
    setup({ childId: 'c1' });
    expect(screen.queryByLabelText('Start Over')).toBeNull();
    expect(screen.queryByLabelText('Your profile')).toBeNull();
  });

  it("starts the child's journey over once confirmed", () => {
    setup({ childId: 'c1' });
    press('Start Over');
    press("Cancel Delete Arjun's journey?");
    expect(mockStartOver).not.toHaveBeenCalled();
    press('Start Over');
    press("Confirm Delete Arjun's journey?");
    expect(mockStartOver).toHaveBeenCalled();
  });

  it('the parent menu: home, settings and sign out', () => {
    setup({ currentPageName: 'AccountSettings' });
    openMenu();
    expect(screen.getByText('Sarah Johnson')).toBeTruthy();
    expect(screen.getByText('Parent · sees everything')).toBeTruthy();
    row('Home');
    expect(mockNavigate).toHaveBeenLastCalledWith('/Home');
    openMenu();
    row('Account settings');
    expect(mockNavigate).toHaveBeenLastCalledWith('/AccountSettings');
    openMenu();
    row('Sign out');
    expect(mockLogout).toHaveBeenCalledWith(true);
  });

  it('closes the menu from its backdrop or the system back', () => {
    setup();
    openMenu();
    press('Close profile');
    expect(
      screen.getByLabelText('Your profile').props.accessibilityState,
    ).toEqual(expect.objectContaining({ expanded: false }));
    openMenu();
    act(() => screen.UNSAFE_getByType(Modal).props.onRequestClose());
    expect(
      screen.getByLabelText('Your profile').props.accessibilityState,
    ).toEqual(expect.objectContaining({ expanded: false }));
  });

  it('an admin has no children in the menu', () => {
    mockAuth = {
      user: { role: 'admin', profile: null },
      isAuthenticated: true,
    };
    setup();
    openMenu();
    expect(screen.getByText('Admin')).toBeTruthy();
    expect(screen.getByText('You')).toBeTruthy();
    expect(screen.queryByText('children list')).toBeNull();
  });

  it('opens child view on the child’s circles alone, and retries the list', () => {
    setup();
    openMenu();
    press('Retry children');
    expect(mockRefetch).toHaveBeenCalled();
    press('Child view Arjun');
    expect(mockEnter).toHaveBeenCalledWith('c1');
    expect(mockResetTo).toHaveBeenCalledWith(
      '/PersonalityJourney/c1/DimensionCircles',
    );
  });

  describe('deleting a child from the menu', () => {
    const platform = Platform.OS;
    afterEach(() => {
      Platform.OS = platform;
    });

    it('on iOS, asks once the menu has gone, and goes home if that child was open', async () => {
      Platform.OS = 'ios';
      setup({ childId: 'c1' });
      openMenu();
      press('Delete Arjun');
      expect(screen.queryByText('Delete Arjun?')).toBeNull();
      act(() => screen.UNSAFE_getByType(Modal).props.onDismiss());
      expect(screen.getByText('Delete Arjun?')).toBeTruthy();
      await act(async () => press('Confirm Delete Arjun?'));
      expect(mockDeleteChild).toHaveBeenCalledWith('c1');
      expect(mockNavigate).toHaveBeenCalledWith('/Home', { replace: true });
    });

    it('on Android, asks at once; another child’s page stays', async () => {
      Platform.OS = 'android';
      setup({ childId: 'c2' });
      openMenu();
      press('Delete Arjun');
      expect(screen.getByText('Delete Arjun?')).toBeTruthy();
      await act(async () => press('Confirm Delete Arjun?'));
      expect(mockNavigate).not.toHaveBeenCalled();
    });

    it('can be cancelled, and a dismissal with nothing pending does nothing', () => {
      Platform.OS = 'android';
      setup();
      act(() => screen.UNSAFE_getByType(Modal).props.onDismiss());
      openMenu();
      press('Delete Arjun');
      press('Cancel Delete Arjun?');
      expect(screen.queryByText('Delete Arjun?')).toBeNull();
    });
  });

  describe('child view', () => {
    it("shows the child, and goes back to the parent's view of them", () => {
      mockView = { mode: 'child', childId: 'c1' };
      setup({ childId: 'c1' });
      expect(screen.queryByLabelText('Start Over')).toBeNull();
      openMenu();
      expect(screen.getByText('Arjun')).toBeTruthy();
      expect(screen.getByText('Child · age 10')).toBeTruthy();
      row('Back to parent view');
      expect(mockExit).toHaveBeenCalled();
      expect(mockNavigate).toHaveBeenCalledWith('/PersonalityJourney/c1');
    });

    it('a child not in the list yet shows as "Child"', () => {
      mockView = { mode: 'child', childId: 'c9' };
      mockKids = [];
      setup();
      openMenu();
      expect(screen.getByText('Child view')).toBeTruthy();
    });
  });
});
