import type { SchreibStufe } from '../models/anmeldung.model';

/** The three write levels of a Google connection (Teil 7.9), with what each one means. */
export const WRITE_LEVELS: ReadonlyArray<{ value: SchreibStufe; label: string; effect: string }> = [
  { value: 'aus', label: 'Off', effect: 'Kennel runs only read from your Drive.' },
  {
    value: 'nur_ich',
    label: 'Only me',
    effect: 'Your own runs may save files into SlopDogs/<kennel> in your Drive — only in kennels whose dogs are all yours. Others never write.',
  },
  {
    value: 'auch_andere',
    label: 'Also others',
    effect:
      'Anyone running a kennel of yours that you allowed for visitors — even anonymous — saves files into your Drive, up to the daily limit, only while all its dogs are yours. What they write lands in your Drive and uses its storage.',
  },
];

export const WRITE_LIMIT = { files: { min: 1, max: 1000 }, mb: { min: 1, max: 1024 } } as const;

/** A whole number in range, or null. */
export function wholeIn(raw: string, range: { min: number; max: number }): number | null {
  const t = raw.trim();
  if (!/^\d+$/.test(t)) return null;
  const n = Number(t);
  return n >= range.min && n <= range.max ? n : null;
}

/** The message for a bad daily limit, or null. */
export function writeLimitProblem(files: string, mb: string): string | null {
  if (wholeIn(files, WRITE_LIMIT.files) === null) return `Files per day: a whole number from ${WRITE_LIMIT.files.min} to ${WRITE_LIMIT.files.max}.`;
  if (wholeIn(mb, WRITE_LIMIT.mb) === null) return `MB per day: a whole number from ${WRITE_LIMIT.mb.min} to ${WRITE_LIMIT.mb.max}.`;
  return null;
}
