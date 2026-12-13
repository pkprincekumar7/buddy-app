import { describe, expect, it } from 'vitest';
import { askHasChip, toggleAskChip } from '@/lib/startJourneyPlans';

describe('toggleAskChip', () => {
  it('adds a chip to an empty answer, and after what is there', () => {
    expect(toggleAskChip('', 'Drawing')).toBe('Drawing');
    expect(toggleAskChip('   ', 'Drawing')).toBe('Drawing');
    expect(toggleAskChip('Drawing,  ', 'Music')).toBe('Drawing, Music');
    expect(toggleAskChip('likes robots', 'Music')).toBe('likes robots, Music');
  });

  it('takes a chip out from the start, the middle or the end, with its comma', () => {
    expect(toggleAskChip('Drawing, Music', 'Drawing')).toBe('Music');
    expect(toggleAskChip('Drawing, Music, Space', 'Music')).toBe('Drawing, Space');
    expect(toggleAskChip('Drawing,Music,Space', 'Music')).toBe('Drawing,Space');
    expect(toggleAskChip('Drawing, Music', 'Music')).toBe('Drawing');
    expect(toggleAskChip('Music', 'Music')).toBe('');
  });
  it('leaves typed text that only contains a chip label alone', () => {
    expect(toggleAskChip('Spaceships', 'Space')).toBe('Spaceships, Space');
    expect(toggleAskChip('Spaceships, Space', 'Space')).toBe('Spaceships');
    expect(toggleAskChip('I like Music a lot, Drawing', 'Drawing')).toBe('I like Music a lot');
  });

  it('matches a chip in any case, and keeps the rest of the answer as typed', () => {
    expect(toggleAskChip('music', 'Music')).toBe('');
    expect(toggleAskChip('Drawing, MUSIC', 'Music')).toBe('Drawing');
    expect(toggleAskChip('Loves Lego,\nand reading, Space', 'Space')).toBe(
      'Loves Lego,\nand reading',
    );
    expect(toggleAskChip('Loves Lego,\nand reading', 'Space')).toBe(
      'Loves Lego,\nand reading, Space',
    );
  });
});

describe('askHasChip', () => {
  it('counts a chip only as a whole entry', () => {
    expect(askHasChip('Drawing, Music', 'Music')).toBe(true);
    expect(askHasChip(' Music ', 'Music')).toBe(true);
    expect(askHasChip('Spaceships', 'Space')).toBe(false);
    expect(askHasChip('I like Music a lot', 'Music')).toBe(false);
    expect(askHasChip('', 'Music')).toBe(false);
    expect(askHasChip('Drawing, music', 'Music')).toBe(true);
  });
});
