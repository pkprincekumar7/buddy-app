import { forgetExports, writeExport } from '@/lib/exportFile';

// The account export's file (lib/exportFile.ts): written to the cache for the share sheet, and
// removed at the next export or sign-out, not as the sheet closes (Android's target app may read
// it after).

type Entry = { name: string; text?: string; deleted: boolean };
const mockCache: Entry[] = [];
jest.mock('expo-file-system', () => {
  class File {
    entry: Entry;
    constructor(_dir: unknown, name: string) {
      const found = mockCache.find(e => e.name === name && !e.deleted);
      this.entry = found ?? { name, deleted: false };
      if (!found) mockCache.push(this.entry);
    }
    get name() {
      return this.entry.name;
    }
    get uri() {
      return `file:///cache/${this.entry.name}`;
    }
    create() {}
    write(text: string) {
      this.entry.text = text;
    }
    delete() {
      this.entry.deleted = true;
    }
  }
  class Directory {}
  return {
    File,
    Paths: {
      cache: {
        list: () =>
          mockCache
            .filter(e => !e.deleted)
            .map(e =>
              e.name.endsWith('/') ? new Directory() : new File(null, e.name),
            ),
      },
    },
  };
});

beforeEach(() => {
  mockCache.length = 0;
  jest.spyOn(console, 'warn').mockImplementation(() => {});
});

const live = () => mockCache.filter(e => !e.deleted).map(e => e.name);

it('writes the copy as a dated .json file in the cache', () => {
  const file = writeExport(
    { account: { id: 'u1' } },
    new Date('2026-12-30T10:00:00Z'),
  );
  expect(file.name).toBe('superpower-export-2026-12-30.json');
  expect(file.uri).toBe('file:///cache/superpower-export-2026-12-30.json');
  expect(JSON.parse(mockCache[0]?.text ?? '')).toEqual({
    account: { id: 'u1' },
  });
});

it('removes the copies left before, and nothing else in the cache', () => {
  mockCache.push(
    { name: 'superpower-export-2026-12-01.json', deleted: false },
    { name: 'avatar.jpg', deleted: false },
    { name: 'subdir/', deleted: false },
  );
  writeExport({}, new Date('2026-12-30T10:00:00Z'));
  expect(live()).toEqual([
    'avatar.jpg',
    'subdir/',
    'superpower-export-2026-12-30.json',
  ]);
  forgetExports();
  expect(live()).toEqual(['avatar.jpg', 'subdir/']);
});

it("a cache it can't read only warns", () => {
  const { Paths } = jest.requireMock('expo-file-system') as {
    Paths: { cache: { list: () => unknown[] } };
  };
  const list = jest.spyOn(Paths.cache, 'list').mockImplementation(() => {
    throw new Error('no cache');
  });
  expect(() => forgetExports()).not.toThrow();
  expect(console.warn).toHaveBeenCalled();
  list.mockRestore();
});
