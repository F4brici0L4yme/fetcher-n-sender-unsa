import assert from 'node:assert/strict';
import test from 'node:test';
import { BorrarEntregaPortal, CargarPdf, MAX_PDF_BYTES } from './tasks';
import { AssignmentSender } from './ports/academic';
import { JobRepository, PdfStore, ProofStore, TaskRepository } from './ports/persistence';
import { ApplicationError, TaskView } from '../domain/model';

test('rechaza archivos inválidos y nombres con rutas antes de tocar el almacén', async () => {
  const files: PdfStore = {
    write: async () => assert.fail('No debe guardar un archivo inválido'),
    discard: async () => assert.fail(), path: () => assert.fail(), verifiedPath: async () => assert.fail(),
  };
  const tasks: TaskRepository = {
    attachPdf: async () => assert.fail(), find: async () => null, list: async () => [],
  };
  const useCase = new CargarPdf(tasks, files);
  const base = { accountId: 'test', taskId: 'one', originalName: 'informe.pdf' };
  for (const content of [new Uint8Array(), new Uint8Array(MAX_PDF_BYTES + 1), Buffer.from('%PDF-1.4\ncorrupto')]) {
    await assert.rejects(useCase.execute({ ...base, content }), { code: 'invalid_pdf' });
  }
  await assert.rejects(useCase.execute({
    ...base, originalName: '../informe.pdf', content: Buffer.from('%PDF-1.4\n%%EOF\n'),
  }), { code: 'invalid_pdf' });
});

test('descarta una carga rechazada sin eliminar archivos de otras cargas', async () => {
  const discarded: string[] = [];
  const files: PdfStore = {
    write: async () => ({ pdfId: 'new', storageKey: 'new.pdf', sizeBytes: 15, sha256: 'hash' }),
    discard: async (key) => { discarded.push(key); },
    path: () => assert.fail(), verifiedPath: async () => assert.fail(),
  };
  const tasks: TaskRepository = {
    attachPdf: async () => { throw new ApplicationError('not_found', 'No existe.'); },
    find: async () => null, list: async () => [],
  };
  await assert.rejects(new CargarPdf(tasks, files).execute({
    accountId: 'test', taskId: 'one', originalName: 'informe.pdf', content: Buffer.from('%PDF-1.4\n%%EOF\n'),
  }), { code: 'not_found' });
  assert.deepEqual(discarded, ['new.pdf']);
});

test('normalizes accented and mojibake PDF filenames to ASCII before storing', async () => {
  let savedName = '';
  const files: PdfStore = {
    write: async () => ({ pdfId: 'pdf-1', storageKey: 'pdf1.pdf', sizeBytes: 15, sha256: 'hash-1' }),
    discard: async () => undefined,
    path: () => '/tmp/pdf1.pdf',
    verifiedPath: async () => '/tmp/pdf1.pdf',
  };
  const tasks: TaskRepository = {
    attachPdf: async (_accountId, _taskId, pdf) => { savedName = pdf.originalName; },
    find: async () => null,
    list: async () => [],
  };
  const summary = await new CargarPdf(tasks, files).execute({
    accountId: 'test',
    taskId: 'one',
    originalName: 'GU\u00c3\u008dA DE LABORATORIO - 08 (Ñandú).pdf',
    content: Buffer.from('%PDF-1.4\n%%EOF\n'),
  });
  assert.equal(savedName, 'GUIA DE LABORATORIO - 08 (Nandu).pdf');
  assert.equal(summary.originalName, 'GUIA DE LABORATORIO - 08 (Nandu).pdf');
});

test('BorrarEntregaPortal removes submission in sender, clears task submission, and discards proof', async () => {
  const task: TaskView = {
    taskId: 't-1',
    externalId: '364974',
    course: 'SO',
    title: 'Threads',
    activityUrl: 'https://aula.example.invalid/mod/assign/view.php?id=364974',
    deadline: null,
    destination: 'aula_virtual',
    currentPdf: null,
    delivery: null,
    portalSubmitted: true,
  };
  const discardedProofs: string[] = [];
  let clearedTask = '';
  const tasks: TaskRepository = {
    list: async () => [task],
    find: async () => task,
    attachPdf: async () => undefined,
  };
  const jobs: JobRepository = {
    queueSearch: async () => 's-1',
    authorizeDelivery: async () => 'd-1',
    requestVerification: async () => undefined,
    discardDelivery: async () => ({ proofStorageKey: null }),
    clearTaskSubmission: async (_acc, taskId) => {
      clearedTask = taskId;
      return { proofStorageKeys: ['proof123.png'] };
    },
    find: async () => null,
  };
  const sender: AssignmentSender = {
    submit: async () => ({ state: 'failed' }),
    verify: async () => ({ state: 'needs_verification' }),
    remove: async () => ({ state: 'removed', visibleStatus: 'Todavía no se han realizado envíos' }),
  };
  const proofs: ProofStore = {
    writePng: async () => 'x.png',
    readPng: async () => null,
    discard: async (k) => { discardedProofs.push(k); },
  };

  const result = await new BorrarEntregaPortal(tasks, jobs, sender, proofs).execute('acc-1', 't-1');
  assert.equal(result.taskId, 't-1');
  assert.equal(clearedTask, 't-1');
  assert.deepEqual(discardedProofs, ['proof123.png']);
});
