import { describe, expect, it, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type * as ChildrenApi from '@/api/children';
import { ApiError } from '@/api/errors';

const { reportAi, toast } = vi.hoisted(() => ({
  reportAi: vi.fn<(id: string, report: ChildrenApi.AiReport) => Promise<void>>(),
  toast: { success: vi.fn(), error: vi.fn() },
}));
vi.mock('@/api/children', async (importActual) => ({
  ...(await importActual<typeof ChildrenApi>()),
  children: { reportAi: (id: string, r: ChildrenApi.AiReport) => reportAi(id, r) },
}));
vi.mock('sonner', () => ({ toast }));

import AiNotice from '@/components/shared/AiNotice';

beforeEach(() => {
  reportAi.mockReset().mockResolvedValue(undefined);
  toast.success.mockReset();
  toast.error.mockReset();
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

const open = async () => {
  const user = userEvent.setup();
  await user.click(screen.getByRole('button', { name: 'Report AI content' }));
  return user;
};

describe('AiNotice', () => {
  it('labels the content as made by AI', () => {
    render(<AiNotice childId="c1" section="observations" item="o1" />);
    expect(screen.getByText('Made by AI. It can be wrong.')).toBeInTheDocument();
  });

  it('sends where it was shown and the reason, never the text', async () => {
    render(<AiNotice childId="c1" section="growth_questions" areaId="focus" item="q2" />);
    const user = await open();
    const send = screen.getByRole('button', { name: 'Send report' });
    expect(send).toBeDisabled();
    await user.click(screen.getByRole('radio', { name: 'It could harm my child' }));
    await user.click(send);
    expect(reportAi).toHaveBeenCalledWith('c1', {
      section: 'growth_questions',
      reason: 'harmful',
      area_id: 'focus',
      item: 'q2',
    });
    expect(toast.success).toHaveBeenCalledWith('Thank you. We review every report.');
    await waitFor(() => expect(screen.queryByText('Report this content')).toBeNull());
  });

  it('sends null for what it was not given', async () => {
    render(<AiNotice childId="c1" section="ninety_day_plan" />);
    const user = await open();
    await user.click(screen.getByRole('radio', { name: 'Something else' }));
    await user.click(screen.getByRole('button', { name: 'Send report' }));
    expect(reportAi).toHaveBeenCalledWith('c1', {
      section: 'ninety_day_plan',
      reason: 'other',
      area_id: null,
      item: null,
    });
  });

  it('keeps the dialog and says so when the report fails', async () => {
    reportAi.mockRejectedValueOnce(new ApiError(429, 'Too many requests'));
    render(<AiNotice childId="c1" section="personality_profile" />);
    const user = await open();
    await user.click(screen.getByRole('radio', { name: "It's offensive or inappropriate" }));
    await user.click(screen.getByRole('button', { name: 'Send report' }));
    expect(toast.error).toHaveBeenCalledWith(
      "You've sent a lot of reports. Please try again later.",
    );
    expect(screen.getByText('Report this content')).toBeInTheDocument();
  });

  it('sends nothing when cancelled', async () => {
    render(<AiNotice childId="c1" section="life_pathway" />);
    const user = await open();
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(reportAi).not.toHaveBeenCalled();
  });
});
