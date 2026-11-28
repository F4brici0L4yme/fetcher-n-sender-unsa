import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeAsciiPdfFilename, pdfFileNamesMatch, repairMultipartFilename } from './filename';

test('repairMultipartFilename recovers UTF-8 mojibake from Latin-1 multipart headers', () => {
  const mojibake = 'GU\u00c3\u008dA DE LABORATORIO - 08.pdf';
  assert.equal(repairMultipartFilename(mojibake), 'GUÍA DE LABORATORIO - 08.pdf');
  assert.equal(repairMultipartFilename('Practica06.pdf'), 'Practica06.pdf');
  assert.equal(repairMultipartFilename('Cálculo_Ñandú.pdf'), 'Cálculo_Ñandú.pdf');
});

test('normalizeAsciiPdfFilename converts accents, mojibake, and symbols into clean ASCII .pdf names', () => {
  assert.equal(
    normalizeAsciiPdfFilename('GU\u00c3\u008dA DE LABORATORIO - 08.pdf'),
    'GUIA DE LABORATORIO - 08.pdf',
  );
  assert.equal(
    normalizeAsciiPdfFilename('Práctica_Ñandú_2026 (1).PDF'),
    'Practica_Nandu_2026 (1).pdf',
  );
  assert.equal(normalizeAsciiPdfFilename('📄 Informe Final — §2.pdf'), 'Informe Final _ _2.pdf');
  assert.equal(normalizeAsciiPdfFilename('   ...   .pdf'), 'documento.pdf');
});

test('normalizeAsciiPdfFilename rejects traversal, NUL, empty, and oversized filenames', () => {
  for (const invalid of ['', '   ', '../secret.pdf', 'a/b.pdf', 'a\\b.pdf', 'bad\x00.pdf', 'x'.repeat(256)]) {
    assert.throws(() => normalizeAsciiPdfFilename(invalid));
  }
});

test('pdfFileNamesMatch matches accented, ASCII, mojibake, and URL-encoded Moodle names while rejecting different files', () => {
  assert.equal(pdfFileNamesMatch('GUIA_DE_LABORATORIO_-_08.pdf', 'GUÍA DE LABORATORIO - 08.pdf'), true);
  assert.equal(pdfFileNamesMatch('GUIA%20DE%20LABORATORIO%20-%2008.pdf', 'GU\u00c3\u008dA DE LABORATORIO - 08.pdf'), true);
  assert.equal(pdfFileNamesMatch('Practica_Nandu.pdf', 'Práctica Ñandú.pdf'), true);
  assert.equal(pdfFileNamesMatch('otro.pdf', 'entregable.pdf'), false);
  assert.equal(pdfFileNamesMatch(undefined, 'entregable.pdf'), false);
});
