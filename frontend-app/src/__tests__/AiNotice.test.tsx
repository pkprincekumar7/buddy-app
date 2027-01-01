import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react-native';
import { ApiError } from '@/api/errors';
import AiNotice from '@/components/shared/AiNotice';

// The AI label and its report (docs/compliance.md C-22, C-23), as the web's
// (frontend/src/components/shared/AiNotice.test.tsx).

const mockReportAi = jest.fn();
jest.mock('@/api/children', () => ({
  children: {
    reportAi: (...args: unknown[]) => mockReportAi(...args),
  },
}));
const mockToast = { success: jest.fn(), error: jest.fn() };
jest.mock('@/lib/toast', () => ({
  get toast() {
    return mockToast;
  },
}));

beforeEach(() => {
  mockReportAi.mockReset().mockResolvedValue(undefined);
  mockToast.success.mockReset();
  mockToast.error.mockReset();
  jest.spyOn(console, 'error').mockImplementation(() => {});
});

const open = () => fireEvent.press(screen.getByLabelText('Report AI content'));
const send = () => screen.getByText('Send report');

describe('AiNotice', () => {
  it('labels the content as made by AI', () => {
    render(<AiNotice childId="c1" section="observations" item="o1" />);
    expect(screen.getByText('Made by AI. It can be wrong.')).toBeTruthy();
  });

  it('sends where it was shown and the reason, never the text', async () => {
    render(
      <AiNotice
        childId="c1"
        section="growth_questions"
        areaId="focus"
        item="q2"
      />,
    );
    open();
    // No reason yet: nothing to send.
    await act(async () => fireEvent.press(send()));
    expect(mockReportAi).not.toHaveBeenCalled();
    fireEvent.press(screen.getByLabelText('It could harm my child'));
    await act(async () => fireEvent.press(send()));
    expect(mockReportAi).toHaveBeenCalledWith('c1', {
      section: 'growth_questions',
      reason: 'harmful',
      area_id: 'focus',
      item: 'q2',
    });
    expect(mockToast.success).toHaveBeenCalledWith(
      'Thank you. We review every report.',
    );
  });

  it('sends null for what it was not given', async () => {
    render(<AiNotice childId="c1" section="ninety_day_plan" />);
    open();
    fireEvent.press(screen.getByLabelText('Something else'));
    await act(async () => fireEvent.press(send()));
    expect(mockReportAi).toHaveBeenCalledWith('c1', {
      section: 'ninety_day_plan',
      reason: 'other',
      area_id: null,
      item: null,
    });
  });

  it('says so when the report fails', async () => {
    mockReportAi.mockRejectedValueOnce(new ApiError(429, 'Too many requests'));
    render(<AiNotice childId="c1" section="personality_profile" />);
    open();
    fireEvent.press(screen.getByLabelText("It's offensive or inappropriate"));
    await act(async () => fireEvent.press(send()));
    expect(mockToast.error).toHaveBeenCalledWith(
      "You've sent a lot of reports. Please try again later.",
    );
    expect(mockToast.success).not.toHaveBeenCalled();
  });

  it('sends nothing when cancelled', () => {
    render(<AiNotice childId="c1" section="life_pathway" />);
    open();
    fireEvent.press(screen.getByText('Cancel'));
    expect(mockReportAi).not.toHaveBeenCalled();
  });
});
