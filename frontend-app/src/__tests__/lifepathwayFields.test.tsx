import React from 'react';
import { Platform } from 'react-native';
import { act, fireEvent, render, screen } from '@testing-library/react-native';
import * as ImagePicker from 'expo-image-picker';

// The calendar's props, so a test can pick a day the way the native picker would.
let mockPicker: { onChange: (e: { type: string }, d?: Date) => void } | null =
  null;
const mockAndroidOpen = jest.fn();
jest.mock('@react-native-community/datetimepicker', () => ({
  __esModule: true,
  default: (props: { onChange: (e: { type: string }, d?: Date) => void }) => {
    mockPicker = props;
    return null;
  },
  DateTimePickerAndroid: { open: (...a: unknown[]) => mockAndroidOpen(...a) },
}));

import {
  DateInput,
  PhotoGrid,
  SelectField,
  TextAreaField,
  TextField,
  dateToIso,
  pickPhotos,
} from '@/components/lifepathway/fields';

const picker = ImagePicker as jest.Mocked<typeof ImagePicker>;

beforeEach(() => {
  mockPicker = null;
  mockAndroidOpen.mockReset();
  Platform.OS = 'ios';
});
afterEach(() => {
  Platform.OS = 'ios';
});

describe('dateToIso', () => {
  it('writes the local day, zero-padded', () => {
    expect(dateToIso(new Date(2027, 0, 5))).toBe('2027-01-05');
  });
});

describe('TextField and TextAreaField', () => {
  it('edit their value', () => {
    const onChange = jest.fn();
    render(
      <>
        <TextField
          id="a"
          label="Name"
          value=""
          onChange={onChange}
          placeholder="Type"
        />
        <TextField
          id="b"
          label="Email"
          type="email"
          value=""
          onChange={onChange}
        />
        <TextAreaField
          id="c"
          label="Notes"
          value=""
          onChange={onChange}
          rows={2}
        />
      </>,
    );
    fireEvent.changeText(screen.getByLabelText('Name'), 'x');
    fireEvent.changeText(screen.getByLabelText('Notes'), 'y');
    expect(onChange.mock.calls).toEqual([['x'], ['y']]);
    expect(screen.getByLabelText('Email').props.autoCapitalize).toBe('none');
  });

  it('a date field shows the day picked', () => {
    render(
      <TextField
        id="d"
        label="When"
        type="date"
        value="2027-03-09"
        onChange={jest.fn()}
      />,
    );
    expect(screen.getByText('09/03/2027')).toBeTruthy();
  });
});

describe('DateInput', () => {
  it('on iOS, opens a calendar to pick, clear or close', () => {
    const onChange = jest.fn();
    render(
      <DateInput
        label="When"
        value="2027-03-09"
        onChange={onChange}
        style={{}}
      />,
    );
    fireEvent.press(screen.getByLabelText('When'));
    act(() => mockPicker!.onChange({ type: 'set' }, new Date(2027, 4, 1)));
    expect(onChange).toHaveBeenLastCalledWith('2027-05-01');
    act(() => mockPicker!.onChange({ type: 'dismissed' }));
    expect(onChange).toHaveBeenCalledTimes(1);
    fireEvent.press(screen.getByLabelText('Clear When'));
    expect(onChange).toHaveBeenLastCalledWith('');
    fireEvent.press(screen.getByLabelText('When'));
    fireEvent.press(screen.getByLabelText('Done'));
    fireEvent.press(screen.getByLabelText('When'));
    fireEvent.press(screen.getByLabelText('Close the calendar'));
  });

  it('with no day set, shows a placeholder and offers no Clear', () => {
    render(<DateInput label="When" value="" onChange={jest.fn()} style={{}} />);
    expect(screen.getByText('dd/mm/yyyy')).toBeTruthy();
    fireEvent.press(screen.getByLabelText('When'));
    expect(screen.queryByLabelText('Clear When')).toBeNull();
  });

  it("on Android, opens the system's date dialog", () => {
    Platform.OS = 'android';
    const onChange = jest.fn();
    render(<DateInput label="When" value="" onChange={onChange} style={{}} />);
    fireEvent.press(screen.getByLabelText('When'));
    const { onChange: picked } = mockAndroidOpen.mock.calls[0]![0] as {
      onChange: (e: { type: string }, d?: Date) => void;
    };
    picked({ type: 'set' }, new Date(2027, 11, 25));
    picked({ type: 'dismissed' });
    expect(onChange.mock.calls).toEqual([['2027-12-25']]);
  });
});

describe('SelectField', () => {
  it('opens its options and picks one', () => {
    const onChange = jest.fn();
    const options = [
      { value: 'IN', label: 'India' },
      { value: 'GB', label: 'United Kingdom' },
    ];
    render(
      <SelectField
        id="s"
        label="Country"
        value="IN"
        options={options}
        onChange={onChange}
      />,
    );
    fireEvent.press(screen.getByLabelText('Country: India'));
    fireEvent.press(screen.getByLabelText('United Kingdom'));
    expect(onChange).toHaveBeenCalledWith('GB');
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('shows nothing for a value not in the list', () => {
    render(
      <SelectField
        id="s"
        label="Country"
        value="XX"
        options={[]}
        onChange={jest.fn()}
      />,
    );
    expect(screen.getByLabelText('Country: ')).toBeTruthy();
  });
});

describe('photos', () => {
  it('pickPhotos hands back the picked photos, or null', async () => {
    picker.launchImageLibraryAsync.mockResolvedValueOnce({
      canceled: false,
      assets: [{ uri: 'file://a.heic', mimeType: 'image/heic' }],
    } as never);
    expect(await pickPhotos()).toEqual([
      expect.objectContaining({ uri: 'file://a.heic' }),
    ]);
    picker.launchImageLibraryAsync.mockResolvedValueOnce({
      canceled: true,
      assets: null,
    });
    expect(await pickPhotos()).toBeNull();
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const error = jest.spyOn(console, 'error').mockImplementation(() => {});
    picker.launchImageLibraryAsync.mockRejectedValueOnce(
      new Error('no access'),
    );
    expect(await pickPhotos()).toBeNull();
    warn.mockRestore();
    error.mockRestore();
  });

  it('PhotoGrid removes a photo and adds what is picked', async () => {
    const onAdd = jest.fn();
    const onRemove = jest.fn();
    picker.launchImageLibraryAsync.mockResolvedValueOnce({
      canceled: true,
      assets: null,
    });
    render(
      <PhotoGrid
        label="Photos"
        files={[{ url: 'https://s3.test/a' }]}
        onAdd={onAdd}
        onRemove={onRemove}
        size={58}
        radius={10}
        dashedAlpha={0.2}
        plusSize={14}
      />,
    );
    fireEvent.press(screen.getByLabelText('Remove photo 1 from Photos'));
    expect(onRemove).toHaveBeenCalledWith(0);
    await act(async () => fireEvent.press(screen.getByLabelText('Photos')));
    expect(onAdd).toHaveBeenCalledWith(null);
  });
});
