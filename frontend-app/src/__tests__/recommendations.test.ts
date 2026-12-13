import { copyTokensFor, normalizeRecommendations } from '@/lib/growthAreaData';

describe('copyTokensFor', () => {
  it('picks the voice by gender, neutral otherwise', () => {
    expect(copyTokensFor(' Male ')).toEqual(copyTokensFor('male'));
    expect(copyTokensFor('Female')).not.toEqual(copyTokensFor('Male'));
    expect(copyTokensFor('Other')).toEqual(copyTokensFor(null));
    expect(copyTokensFor(undefined)).toEqual(copyTokensFor(''));
  });
});

describe('normalizeRecommendations', () => {
  it('reads nothing from a non-list', () => {
    expect(normalizeRecommendations({ title: 'x' })).toEqual([]);
  });

  it('keeps legacy strings whole, without a word cap', () => {
    const long = Array.from({ length: 40 }, () => 'word').join(' ');
    expect(normalizeRecommendations(['  Read together  ', '', long])).toEqual([
      { title: 'Read together', detail: '' },
      { title: long, detail: '' },
    ]);
  });

  it('reads title/detail or the t/b shorthand, with a known source', () => {
    expect(
      normalizeRecommendations([
        { title: 'Walk', detail: 'Every day', source: 'kid' },
        { t: 'Draw', b: 'Weekly', source: 'nobody' },
        { title: 5, detail: 'Detail only' },
        { title: ' ', detail: ' ' },
        null,
        7,
      ]),
    ).toEqual([
      { title: 'Walk', detail: 'Every day', source: 'kid' },
      { title: 'Draw', detail: 'Weekly' },
      { title: '', detail: 'Detail only' },
    ]);
  });

  it('caps the title at 10 words and the detail at 25', () => {
    const words = (n: number) =>
      Array.from({ length: n }, (_, i) => `w${i}`).join(' ');
    const [out] = normalizeRecommendations([
      { title: words(11), detail: words(26) },
    ]);
    expect(out!.title).toBe(`${words(10)}…`);
    expect(out!.detail).toBe(`${words(25)}…`);
  });
});
