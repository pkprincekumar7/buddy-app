import { jobProgressMessage, type GenerationKind } from '@/lib/jobProgress';

describe('jobProgressMessage', () => {
  it('says nothing for the first three seconds', () => {
    expect(jobProgressMessage(2999, 'plan')).toBe('');
  });

  it.each<[GenerationKind, string, string]>([
    [
      'recommendations',
      "Analysing your child's growth areas…",
      'Personalising recommendations…',
    ],
    [
      'personality',
      'Shaping personality insights…',
      "Finalising your child's personality profile…",
    ],
    [
      'life_pathway',
      'Mapping a personalised journey…',
      'Tailoring milestones for your child…',
    ],
    [
      'parent_questions',
      'Reading your child’s profile…',
      'Writing questions just for them…',
    ],
    [
      'observations',
      'Reading back what you have told us…',
      'Grouping it into patterns…',
    ],
    [
      'plan',
      'Generating activity ideas…',
      'Personalising activities for your child…',
    ],
    [
      'event_tracker',
      'Generating activity ideas…',
      'Personalising activities for your child…',
    ],
  ])('%s: its own two notes, then the shared ones', (kind, early, later) => {
    expect(jobProgressMessage(4000, kind)).toBe(early);
    expect(jobProgressMessage(10_000, kind)).toBe(later);
    expect(jobProgressMessage(16_000, kind)).toBe('Almost there…');
    expect(jobProgressMessage(60_000, kind)).toMatch(
      /^This is taking a little longer/,
    );
    expect(jobProgressMessage(130_000, kind)).toMatch(/^Still working on this/);
  });
});
