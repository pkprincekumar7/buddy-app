import {
  formatObservationSources,
  normalizeObservations,
} from '@/lib/observationsData';

const item = (fields: Record<string, unknown> = {}) => ({
  title: 'Gives up quickly',
  summary: 'Stops when it does not work first time.',
  notes: ['Stops after one try'],
  icon: 'focus',
  sources: ['onboarding'],
  ...fields,
});

describe('formatObservationSources', () => {
  it('says nothing for no sources', () => {
    expect(formatObservationSources([])).toBe('');
  });

  it('names one source', () => {
    expect(formatObservationSources(['grow'])).toBe('From your Grow answers');
    expect(formatObservationSources(['child'], 'Arjun')).toBe(
      'From Arjun’s games',
    );
    expect(formatObservationSources(['child'])).toBe('From your child’s games');
  });

  it('shares "your … answers" for onboarding and Grow', () => {
    expect(formatObservationSources(['onboarding', 'grow'])).toBe(
      'From your onboarding and Grow answers',
    );
  });

  it('lists the others in full', () => {
    expect(formatObservationSources(['onboarding', 'child'], 'Mia')).toBe(
      'From your onboarding answers and Mia’s games',
    );
    expect(
      formatObservationSources(['onboarding', 'grow', 'child'], 'Mia'),
    ).toBe('From your onboarding answers, your Grow answers and Mia’s games');
  });
});

describe('normalizeObservations', () => {
  it('reads a bare list or one under "observations", and nothing else', () => {
    expect(normalizeObservations([item()])).toHaveLength(1);
    expect(normalizeObservations({ observations: [item()] })).toHaveLength(1);
    expect(normalizeObservations({ other: [] })).toEqual([]);
    expect(normalizeObservations('nope')).toEqual([]);
    expect(normalizeObservations(null)).toEqual([]);
  });

  it('gives each a stable id from its title, unique within the set', () => {
    const out = normalizeObservations([item(), item(), item({ title: '!!!' })]);
    expect(out.map(o => o.id)).toEqual([
      'gives_up_quickly',
      'gives_up_quickly_2',
      'observation_3',
    ]);
  });

  it('drops items with no title, summary, evidence or source', () => {
    expect(
      normalizeObservations([
        'text',
        null,
        item({ title: '  ' }),
        item({ summary: '' }),
        item({ notes: [] }),
        item({ notes: 'not a list' }),
        item({ notes: ['""', '…'] }),
        item({ sources: ['made up'] }),
        item({ sources: 'onboarding' }),
      ]),
    ).toEqual([]);
  });

  it('tidies notes: wrapping quotes off, inner quotes curly, at most three', () => {
    const [out] = normalizeObservations([
      item({
        notes: ['“Wrapped”', "'single'", 'Said "no" twice', 'four', 'five'],
      }),
    ]);
    expect(out!.notes).toEqual(['Wrapped', 'single', 'Said “no” twice']);
  });

  it('keeps known icons and sources once each, and falls back to a plain icon', () => {
    const [known, unknown] = normalizeObservations([
      item({ sources: ['grow', 'grow', 'child'] }),
      item({ title: 'Other', icon: 'mealtimes' }),
    ]);
    expect(known!.icon).toBe('focus');
    expect(known!.sources).toEqual(['grow', 'child']);
    expect(unknown!.icon).toBe('note');
  });

  it('caps long titles, summaries and notes with an ellipsis', () => {
    const words = (n: number) =>
      Array.from({ length: n }, (_, i) => `w${i}`).join(' ');
    const [out] = normalizeObservations([
      item({ title: words(12), summary: words(30), notes: [words(25)] }),
    ]);
    expect(out!.title.split(' ')).toHaveLength(10);
    expect(out!.title.endsWith('…')).toBe(true);
    expect(out!.summary.split(' ')).toHaveLength(28);
    expect(out!.notes[0]!.split(' ')).toHaveLength(22);
  });

  it('keeps at most eight', () => {
    const many = Array.from({ length: 10 }, (_, i) => item({ title: `T${i}` }));
    expect(normalizeObservations(many)).toHaveLength(8);
  });

  it('drops a child game result that was never given, when the given lines are known', () => {
    const real = 'Played Sort It (Habits): 80 of 100, Super strong';
    const [out] = normalizeObservations(
      [
        item({
          notes: [
            'played sort it (habits):  80 of 100, super strong.',
            'Played Sort It (Habits): 99 of 100, Super strong',
            'A parent note',
          ],
        }),
      ],
      { allowedChildLines: [real] },
    );
    expect(out!.notes).toEqual([
      'played sort it (habits):  80 of 100, super strong.',
      'A parent note',
    ]);
  });

  it('keeps every game line when the given lines are not known', () => {
    const [out] = normalizeObservations([
      item({ notes: ['Played Anything (X): 1 of 100, Low'] }),
    ]);
    expect(out!.notes).toHaveLength(1);
  });
});
