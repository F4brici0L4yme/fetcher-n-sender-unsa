const UTF8_MOJIBAKE_SEQUENCE = /[\u00c2-\u00f4][\u0080-\u00bf]{1,3}/g;
const DIACRITICS_PATTERN = /[\u0300-\u036f]/g;
const CONTROL_OR_PATH_PATTERN = /[/\\\u0000-\u001f\u007f]/;
const MAX_STEM_LENGTH = 116;

const TRANSLITERATIONS: Readonly<Record<string, string>> = {
  ß: 'ss',
  æ: 'ae',
  Æ: 'AE',
  œ: 'oe',
  Œ: 'OE',
  ø: 'o',
  Ø: 'O',
  ł: 'l',
  Ł: 'L',
  đ: 'd',
  Đ: 'D',
};

const utf8FatalDecoder = new TextDecoder('utf-8', { fatal: true });

export function repairMultipartFilename(raw: string): string {
  if (!raw) return raw;
  return raw.replace(UTF8_MOJIBAKE_SEQUENCE, (chunk) => {
    try {
      const bytes = new Uint8Array(chunk.length);
      for (let i = 0; i < chunk.length; i += 1) {
        bytes[i] = chunk.charCodeAt(i);
      }
      return utf8FatalDecoder.decode(bytes);
    } catch {
      return chunk;
    }
  });
}

function transliterateSpecial(value: string): string {
  return value.replace(/[ßæÆœŒøØłŁđĐ]/g, (ch) => TRANSLITERATIONS[ch] ?? ch);
}

export function normalizeAsciiPdfFilename(raw: string): string {
  const repaired = repairMultipartFilename(raw);
  if (typeof repaired !== 'string' || repaired.length > 255 || !repaired.trim() || CONTROL_OR_PATH_PATTERN.test(repaired)) {
    throw new Error('Invalid PDF filename.');
  }

  const ascii = transliterateSpecial(repaired.normalize('NFKD').replace(DIACRITICS_PATTERN, ''));
  const rawStem = ascii.replace(/\.pdf$/i, '');
  const cleanedStem = rawStem
    .replace(/[^A-Za-z0-9._ ()-]/g, '_')
    .replace(/_+/g, '_')
    .replace(/\s+/g, ' ')
    .replace(/^[._\s-]+|[._\s-]+$/g, '');

  const stem = (cleanedStem || 'documento').slice(0, MAX_STEM_LENGTH).trim() || 'documento';
  return `${stem}.pdf`;
}

function canonicalComparisonStem(raw: string): string {
  let decoded = raw;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    decoded = raw;
  }
  const repaired = repairMultipartFilename(decoded);
  const ascii = transliterateSpecial(repaired.normalize('NFKD').replace(DIACRITICS_PATTERN, ''));
  return ascii
    .toLowerCase()
    .replace(/\.pdf$/i, '')
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

export function pdfFileNamesMatch(observed: string | undefined, expected: string): boolean {
  if (!observed?.trim() || !expected.trim()) return false;
  const left = canonicalComparisonStem(observed);
  const right = canonicalComparisonStem(expected);
  return left.length > 0 && left === right;
}
