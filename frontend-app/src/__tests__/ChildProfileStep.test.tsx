import React from 'react';
import { Alert, type AlertButton } from 'react-native';
import { act, fireEvent, render, screen } from '@testing-library/react-native';
import * as ImagePicker from 'expo-image-picker';
import ChildProfileStep, {
  type ChildFormData,
} from '@/components/onboarding/ChildProfileStep';

const picker = ImagePicker as jest.Mocked<typeof ImagePicker>;

let alert: jest.SpyInstance;
beforeEach(() => {
  alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
  picker.requestMediaLibraryPermissionsAsync.mockResolvedValue({
    status: 'granted',
  } as never);
  picker.requestCameraPermissionsAsync.mockResolvedValue({
    status: 'granted',
  } as never);
});
afterEach(() => {
  alert.mockRestore();
});

function setup(
  props: Partial<React.ComponentProps<typeof ChildProfileStep>> = {},
) {
  const onContinue = jest.fn();
  render(<ChildProfileStep onContinue={onContinue} {...props} />);
  return onContinue;
}

function fillIn({ name = 'Arjun', age = '10', gender = 'Male' } = {}) {
  fireEvent.changeText(screen.getByLabelText("Child's name"), name);
  fireEvent.changeText(screen.getByLabelText('Age'), age);
  fireEvent.press(screen.getByLabelText(gender));
}

/** Taps a button of the "Add Photo" sheet the photo circle opens. */
async function choose(option: 'Take Photo' | 'Choose from Library') {
  fireEvent.press(screen.getByLabelText('Add photo'));
  const buttons = alert.mock.calls.at(-1)?.[2] as AlertButton[];
  await act(async () => {
    buttons.find(b => b.text === option)?.onPress?.();
  });
}

const asset = (fields: Partial<ImagePicker.ImagePickerAsset> = {}) =>
  ({
    canceled: false,
    assets: [
      {
        uri: 'file://me.png',
        mimeType: 'image/png',
        fileSize: 1000,
        ...fields,
      },
    ],
  } as unknown as ImagePicker.ImagePickerResult);

describe('ChildProfileStep', () => {
  it('lists every missing field', () => {
    const onContinue = setup();
    fireEvent.press(screen.getByLabelText('Continue'));
    expect(screen.getByText('Name is required')).toBeTruthy();
    expect(screen.getByText('Age is required')).toBeTruthy();
    expect(screen.getByText('Please select a gender')).toBeTruthy();
    expect(
      screen.getByText('Please upload a photo or pick an avatar'),
    ).toBeTruthy();
    expect(onContinue).not.toHaveBeenCalled();
  });

  it.each(['7', '26', 'ten'])('refuses an age of %s', age => {
    setup();
    fillIn({ age });
    fireEvent.press(screen.getByLabelText('Continue'));
    expect(screen.getByText('Age must be between 8 and 25')).toBeTruthy();
  });

  it('clears a field’s error once it is edited', () => {
    setup();
    fireEvent.press(screen.getByLabelText('Continue'));
    fireEvent.changeText(screen.getByLabelText("Child's name"), 'A');
    expect(screen.queryByText('Name is required')).toBeNull();
  });

  it('sends the form with a picked avatar', async () => {
    const onContinue = setup();
    fillIn();
    fireEvent.changeText(
      screen.getByLabelText('School (optional)'),
      'Greenfield',
    );
    fireEvent.press(screen.getByLabelText('girl avatars'));
    fireEvent.press(screen.getByLabelText('Braid avatar'));
    await act(async () => {
      fireEvent.press(screen.getByLabelText('Continue'));
    });
    expect(onContinue).toHaveBeenCalledWith(
      {
        name: 'Arjun',
        age: '10',
        gender: 'Male',
        school: 'Greenfield',
        avatarId: 'braid-girl',
      },
      undefined,
    );
  });

  it('ignores a second tap while the first is still saving', async () => {
    let finish: () => void = () => {};
    const onContinue = jest.fn(() => new Promise<void>(r => (finish = r)));
    setup({ onContinue });
    fillIn();
    fireEvent.press(screen.getByLabelText('Capper avatar'));
    fireEvent.press(screen.getByLabelText('Continue'));
    expect(screen.getByText('Saving…')).toBeTruthy();
    fireEvent.press(screen.getByLabelText('Saving'));
    expect(onContinue).toHaveBeenCalledTimes(1);
    await act(async () => finish());
    expect(screen.getByLabelText('Continue')).toBeTruthy();
  });

  it('lets the error of a throwing onContinue through, and can be tapped again', () => {
    const onContinue = jest.fn(() => {
      throw new Error('boom');
    });
    setup({ onContinue });
    fillIn();
    fireEvent.press(screen.getByLabelText('Capper avatar'));
    expect(() => fireEvent.press(screen.getByLabelText('Continue'))).toThrow(
      'boom',
    );
    expect(() => fireEvent.press(screen.getByLabelText('Continue'))).toThrow(
      'boom',
    );
    expect(onContinue).toHaveBeenCalledTimes(2);
  });

  it('does nothing while the parent is loading', () => {
    const onContinue = setup({ isLoading: true });
    fillIn();
    fireEvent.press(screen.getByLabelText('Saving'));
    expect(onContinue).not.toHaveBeenCalled();
  });

  it('uses a photo from the library instead of an avatar', async () => {
    picker.launchImageLibraryAsync.mockResolvedValueOnce(asset());
    const onContinue = setup();
    fillIn();
    fireEvent.press(screen.getByLabelText('Capper avatar'));
    await choose('Choose from Library');
    expect(screen.getByLabelText('Profile photo')).toBeTruthy();
    await act(async () => {
      fireEvent.press(screen.getByLabelText('Continue'));
    });
    expect(onContinue).toHaveBeenCalledWith(
      expect.objectContaining({ avatarId: '' }),
      { uri: 'file://me.png', mimeType: 'image/png' },
    );
  });

  it('takes a photo with the camera', async () => {
    picker.launchCameraAsync.mockResolvedValueOnce(
      asset({ uri: 'file://cam.jpg' }),
    );
    setup();
    await choose('Take Photo');
    expect(screen.getByLabelText('Change profile photo')).toBeTruthy();
  });

  it('refuses a photo that is too big', async () => {
    picker.launchImageLibraryAsync.mockResolvedValueOnce(
      asset({ fileSize: 6 * 1024 * 1024 }),
    );
    setup();
    await choose('Choose from Library');
    expect(
      screen.getByText('That photo is over 5 MB. Please pick a smaller one.'),
    ).toBeTruthy();
    expect(screen.queryByLabelText('Profile photo')).toBeNull();
  });

  it('keeps things as they were when the pick is cancelled', async () => {
    picker.launchImageLibraryAsync.mockResolvedValueOnce({
      canceled: true,
      assets: null,
    });
    setup();
    await choose('Choose from Library');
    expect(screen.getByLabelText('Add photo')).toBeTruthy();
  });

  it.each([
    [
      'Choose from Library',
      'Photo library access is required to upload a profile photo.',
    ],
    ['Take Photo', 'Camera access is required to take a profile photo.'],
  ] as const)('explains a refused permission (%s)', async (option, message) => {
    picker.requestMediaLibraryPermissionsAsync.mockResolvedValueOnce({
      status: 'denied',
    } as never);
    picker.requestCameraPermissionsAsync.mockResolvedValueOnce({
      status: 'denied',
    } as never);
    setup();
    await choose(option);
    expect(alert).toHaveBeenLastCalledWith('Permission needed', message);
  });

  it('starts from the child being edited, and picks the girl tab for a girl avatar', async () => {
    const initialData: Partial<ChildFormData> = {
      name: 'Mia',
      age: '9',
      gender: 'Female',
      school: 'Oak',
      avatarId: 'curls-girl',
    };
    const onContinue = setup({ initialData, submitLabel: 'Save changes' });
    expect(
      screen.getByLabelText('girl avatars').props.accessibilityState,
    ).toEqual(expect.objectContaining({ selected: true }));
    await act(async () => {
      fireEvent.press(screen.getByLabelText('Save changes'));
    });
    expect(onContinue).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'Mia', avatarId: 'curls-girl' }),
      undefined,
    );
  });

  it('a stored photo counts as the picture, and wins over an avatar id', async () => {
    const onContinue = setup({
      initialData: {
        name: 'Mia',
        age: '9',
        gender: 'Female',
        avatarId: 'curls-girl',
        avatarUrl: 'https://s3.test/mia.png',
      },
    });
    expect(screen.getByLabelText('Profile photo')).toBeTruthy();
    await act(async () => {
      fireEvent.press(screen.getByLabelText('Continue'));
    });
    expect(onContinue).toHaveBeenCalledWith(
      expect.objectContaining({ avatarId: '' }),
      undefined,
    );
  });

  it('fills in a child that arrives after the first render', () => {
    const onContinue = jest.fn();
    const { rerender } = render(<ChildProfileStep onContinue={onContinue} />);
    rerender(
      <ChildProfileStep
        onContinue={onContinue}
        initialData={{ name: 'Late', avatarId: 'braid-girl' }}
      />,
    );
    expect(screen.getByLabelText("Child's name").props.value).toBe('Late');
    expect(
      screen.getByLabelText('girl avatars').props.accessibilityState,
    ).toEqual(expect.objectContaining({ selected: true }));
    // Applied once: a later prop doesn't overwrite what the parent typed.
    fireEvent.changeText(screen.getByLabelText("Child's name"), 'Typed');
    rerender(
      <ChildProfileStep
        onContinue={onContinue}
        initialData={{ name: 'Other', avatarUrl: 'https://s3.test/x.png' }}
      />,
    );
    expect(screen.getByLabelText("Child's name").props.value).toBe('Typed');
  });

  it('a late stored photo shows as the preview', () => {
    const onContinue = jest.fn();
    const { rerender } = render(<ChildProfileStep onContinue={onContinue} />);
    rerender(
      <ChildProfileStep
        onContinue={onContinue}
        initialData={{ name: 'Late', avatarUrl: 'https://s3.test/late.png' }}
      />,
    );
    expect(screen.getByLabelText('Profile photo')).toBeTruthy();
  });

  it('offers the finished chat’s answers when editing', () => {
    const onViewAnswers = jest.fn();
    setup({ onViewAnswers });
    fireEvent.press(screen.getByLabelText('See chat answers'));
    expect(onViewAnswers).toHaveBeenCalled();
  });
});
