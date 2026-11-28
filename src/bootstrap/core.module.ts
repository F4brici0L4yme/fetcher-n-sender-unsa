import { DynamicModule, Logger, Module, OnApplicationShutdown, OnModuleInit, type Provider } from '@nestjs/common';
import { resolve } from 'node:path';
import { Pool } from 'pg';
import {
  AnalizarComandoEntrega, AutorizarPropuestaAgente, ConsultarCapturaEntrega, ListarPropuestasAgente,
  PoliticaAutomatizacion, PrepararEntregaAgente, RechazarPropuestaAgente,
} from '../core/application/agent';
import { AssignmentFetcher, AssignmentSender, ASSIGNMENT_FETCHER, ASSIGNMENT_SENDER } from '../core/application/ports/academic';
import { AUTO_SYNC_MONITOR, type AutoSyncMonitor } from '../core/application/ports/agent';
import { PERSONAL_SESSION, type PersonalSession } from '../core/application/ports/browser-session';
import {
  BorrarEntregaPortal, BuscarTareas, CargarPdf, ConsultarTrabajo, ConsultarUltimaBusqueda,
  DescartarIntentoEntrega, ListarTareas, SolicitarEntrega, VerificarEntrega, VerTarea,
} from '../core/application/tasks';
import { ConsultarRevisionCuenta, ConsultarRevisionTareas } from '../core/application/assignment-import';
import { PersonalNotes } from '../core/application/notes';
import { AcademicWorker } from '../core/application/worker';
import { type AutoSyncStatus } from '../core/domain/agent-automation';
import { ContainerLoginViewer } from '../adapters/browser/login-viewer';
import { PersonalBrowser } from '../adapters/browser/personal-browser';
import { PostgresAgentAutomationRepository } from '../adapters/persistence/agent-repository';
import { LocalPdfStore, LocalProofStore } from '../adapters/persistence/files';
import { PostgresNoteRepository } from '../adapters/persistence/note-repository';
import {
  postgresDatabase, PostgresAccountRevisionRepository, PostgresAssignmentImportRepository, PostgresJobRepository, PostgresTaskRepository, PostgresWorkerRepository,
} from '../adapters/persistence/repositories';
import { RuntimeConfig } from './config';
import { createSimulatedAcademic } from './dev-demo/simulated-academic';

const unavailableFetcher: AssignmentFetcher = { async fetch() { return { kind: 'unavailable' }; } };
const unavailableSender: AssignmentSender = {
  async submit() { return { state: 'failed' }; },
  async verify() { return { state: 'needs_verification' }; },
};

export const ACCOUNT_ID = Symbol('AccountId');

class WorkerLoop implements OnModuleInit, OnApplicationShutdown, AutoSyncMonitor {
  private readonly logger = new Logger('AcademicWorker');
  private stopped = false;
  private timer?: ReturnType<typeof setTimeout>;
  private pending?: Promise<void>;
  private lastConnectedAccount: string | null = null;
  private lastSyncAt: string | null = null;
  private nextSyncMs = 0;
  private syncRunning = false;
  private consecutiveSyncFailures = 0;
  private lastSyncError: string | null = null;
  private lastActivityMs = Date.now();
  private unsubscribeConnected?: () => void;

  constructor(
    private readonly worker: AcademicWorker,
    private readonly pool: Pool,
    private readonly account: string | PersonalSession,
    private readonly enabled: boolean,
    private readonly search: BuscarTareas,
    private readonly latestSearch: ConsultarUltimaBusqueda,
    private readonly autoSyncIntervalSeconds: number,
    private readonly browser?: PersonalBrowser,
  ) {
    pool.on('error', () => this.logger.warn('Se perdió una conexión de PostgreSQL.'));
  }

  touchActivity(): void {
    this.lastActivityMs = Date.now();
    if (this.nextSyncMs > 0 && this.autoSyncIntervalSeconds > 0) {
      const activeTarget = this.lastActivityMs + this.autoSyncIntervalSeconds * 1000;
      if (activeTarget < this.nextSyncMs) this.nextSyncMs = activeTarget;
    }
  }

  private effectiveIntervalSeconds(): number {
    if (this.autoSyncIntervalSeconds <= 0) return 0;
    const active = Date.now() - this.lastActivityMs < 180_000;
    return active ? this.autoSyncIntervalSeconds : Math.max(this.autoSyncIntervalSeconds * 3, 180);
  }

  status(): AutoSyncStatus {
    const enabled = this.enabled && Boolean(this.browser) && this.autoSyncIntervalSeconds > 0;
    return {
      enabled,
      intervalSeconds: enabled ? this.effectiveIntervalSeconds() : 0,
      lastSyncAt: this.lastSyncAt,
      nextSyncAt: enabled && this.nextSyncMs > 0 ? new Date(this.nextSyncMs).toISOString() : null,
      running: this.syncRunning,
      lastError: this.lastSyncError,
    };
  }

  async onModuleInit() {
    if (this.browser) {
      await this.browser.initialize();
      this.unsubscribeConnected = this.browser.onConnected(() => {
        this.touchActivity();
        this.consecutiveSyncFailures = 0;
        this.lastSyncError = null;
        this.syncRunning = false;
        this.lastConnectedAccount = null;
        this.nextSyncMs = 0;
        clearTimeout(this.timer);
        if (!this.stopped && this.enabled) {
          this.timer = setTimeout(() => this.poll(), 10);
        }
      });
    }
    if (this.enabled) this.poll();
  }

  private async maybeScheduleAutoSync() {
    if (!this.enabled || !this.browser || this.autoSyncIntervalSeconds <= 0) return;
    if (this.syncRunning) return;
    const state = await this.browser.status();
    if (state.state !== 'connected') {
      this.lastConnectedAccount = null;
      this.nextSyncMs = 0;
      this.syncRunning = false;
      this.consecutiveSyncFailures = 0;
      this.lastSyncError = null;
      return;
    }
    if (state.busy) return;

    const now = Date.now();
    const justConnected = this.lastConnectedAccount !== state.accountId;
    const due = this.nextSyncMs > 0 && now >= this.nextSyncMs;
    if (!justConnected && !due) return;

    const latest = await this.latestSearch.execute(state.accountId);
    if (latest && (latest.state === 'queued' || latest.state === 'running')) {
      this.lastConnectedAccount = state.accountId;
      this.nextSyncMs = 0;
      this.syncRunning = true;
      return;
    }

    this.lastConnectedAccount = state.accountId;
    this.syncRunning = true;
    this.nextSyncMs = 0;
    await this.search.execute(state.accountId);
  }

  private poll() {
    const accountId = typeof this.account === 'string' ? this.account : this.account.current();
    this.pending = (async () => {
      await this.maybeScheduleAutoSync();
      await this.worker.tick(accountId);
      if (this.syncRunning) {
        const latest = await this.latestSearch.execute(accountId).catch(() => null);
        if (!latest || (latest.state !== 'queued' && latest.state !== 'running')) {
          this.syncRunning = false;
          const now = Date.now();
          const baseSec = this.effectiveIntervalSeconds();
          if (latest?.state === 'completed') {
            this.consecutiveSyncFailures = 0;
            this.lastSyncError = null;
            this.lastSyncAt = new Date(now).toISOString();
            this.nextSyncMs = now + baseSec * 1000;
          } else if (latest?.state === 'failed') {
            this.consecutiveSyncFailures += 1;
            this.lastSyncError = latest.summary || 'No se pudieron consultar las tareas.';
            const backoffSec = Math.min(Math.max(30, baseSec) * Math.pow(2, Math.min(this.consecutiveSyncFailures - 1, 2)), 300);
            this.nextSyncMs = now + backoffSec * 1000;
          } else {
            this.nextSyncMs = 0;
          }
        }
      }
    })()
      .catch(() => this.logger.error('No se pudo procesar la cola. Se revisará en el siguiente ciclo.'))
      .then(() => {
        if (!this.stopped) this.timer = setTimeout(() => this.poll(), 400);
      });
  }

  async onApplicationShutdown() {
    this.stopped = true;
    clearTimeout(this.timer);
    this.unsubscribeConnected?.();
    await this.pending;
    await this.browser?.close();
    await this.pool.end();
  }
}

@Module({})
export class CoreModule {
  static register(config: RuntimeConfig): DynamicModule {
    const demo = config.demoMode ? createSimulatedAcademic(config.accountId) : undefined;
    const hasPersonalBrowser = Boolean(config.personalBrowser);
    const proofDir = config.proofDir ?? resolve(config.uploadDir, 'proofs');
    const autoSyncSeconds = config.autoSyncIntervalSeconds ?? (hasPersonalBrowser ? 45 : 0);
    const exported = [
      ACCOUNT_ID, ASSIGNMENT_FETCHER, ASSIGNMENT_SENDER, AUTO_SYNC_MONITOR,
      BuscarTareas, ListarTareas, VerTarea, CargarPdf, SolicitarEntrega,
      ConsultarTrabajo, ConsultarUltimaBusqueda, ConsultarRevisionTareas, ConsultarRevisionCuenta,
      VerificarEntrega, DescartarIntentoEntrega, BorrarEntregaPortal, PersonalNotes,
      PoliticaAutomatizacion, ListarPropuestasAgente, AnalizarComandoEntrega,
      PrepararEntregaAgente, AutorizarPropuestaAgente, RechazarPropuestaAgente, ConsultarCapturaEntrega,
      ...(hasPersonalBrowser ? [PERSONAL_SESSION] : []),
    ];

    const browserProviders: Provider[] = config.personalBrowser ? [
      {
        provide: PersonalBrowser, inject: [Pool, LocalProofStore],
        useFactory: (pool: Pool, proofStore: LocalProofStore) => new PersonalBrowser(pool, {
          portalUrl: config.personalBrowser!.portalUrl,
          profileDir: config.personalBrowser!.profileDir,
          accountNamespace: config.personalBrowser!.accountNamespace,
          initialAccountId: config.accountId,
          initialPortalAccount: config.personalBrowser!.portalAccount,
          executablePath: config.personalBrowser!.executablePath,
          proofStore,
          viewer: new ContainerLoginViewer({
            display: config.personalBrowser!.display,
            port: 6080,
            hostPort: config.personalBrowser!.viewerPort,
          }),
        }),
      },
      { provide: PERSONAL_SESSION, useExisting: PersonalBrowser },
      { provide: ACCOUNT_ID, useExisting: PersonalBrowser },
      { provide: ASSIGNMENT_FETCHER, useExisting: PersonalBrowser },
      { provide: ASSIGNMENT_SENDER, useExisting: PersonalBrowser },
    ] : [
      { provide: ACCOUNT_ID, useValue: config.accountId },
      { provide: ASSIGNMENT_FETCHER, useValue: demo?.fetcher ?? unavailableFetcher },
      { provide: ASSIGNMENT_SENDER, useValue: demo?.sender ?? unavailableSender },
    ];

    return {
      module: CoreModule,
      providers: [
        { provide: Pool, useFactory: () => new Pool({ connectionString: config.databaseUrl }) },
        { provide: LocalPdfStore, useFactory: () => new LocalPdfStore(config.uploadDir) },
        { provide: LocalProofStore, useFactory: () => new LocalProofStore(proofDir) },
        ...browserProviders,
        {
          provide: PostgresTaskRepository, inject: [Pool],
          useFactory: (pool: Pool) => new PostgresTaskRepository(postgresDatabase(pool)),
        },
        {
          provide: PostgresJobRepository, inject: [Pool],
          useFactory: (pool: Pool) => new PostgresJobRepository(postgresDatabase(pool)),
        },
        {
          provide: PostgresNoteRepository, inject: [Pool],
          useFactory: (pool: Pool) => new PostgresNoteRepository(postgresDatabase(pool)),
        },
        {
          provide: PostgresAgentAutomationRepository, inject: [Pool],
          useFactory: (pool: Pool) => new PostgresAgentAutomationRepository(postgresDatabase(pool)),
        },
        {
          provide: PersonalNotes, inject: [PostgresNoteRepository],
          useFactory: (notes: PostgresNoteRepository) => new PersonalNotes(notes),
        },
        {
          provide: ConsultarRevisionTareas, inject: [Pool],
          useFactory: (pool: Pool) => new ConsultarRevisionTareas(new PostgresAssignmentImportRepository(postgresDatabase(pool))),
        },
        {
          provide: ConsultarRevisionCuenta, inject: [Pool],
          useFactory: (pool: Pool) => new ConsultarRevisionCuenta(new PostgresAccountRevisionRepository(postgresDatabase(pool))),
        },
        { provide: BuscarTareas, inject: [PostgresJobRepository], useFactory: (jobs: PostgresJobRepository) => new BuscarTareas(jobs) },
        { provide: ListarTareas, inject: [PostgresTaskRepository], useFactory: (tasks: PostgresTaskRepository) => new ListarTareas(tasks) },
        { provide: VerTarea, inject: [PostgresTaskRepository], useFactory: (tasks: PostgresTaskRepository) => new VerTarea(tasks) },
        {
          provide: CargarPdf, inject: [PostgresTaskRepository, LocalPdfStore],
          useFactory: (tasks: PostgresTaskRepository, files: LocalPdfStore) => new CargarPdf(tasks, files),
        },
        { provide: SolicitarEntrega, inject: [PostgresJobRepository], useFactory: (jobs: PostgresJobRepository) => new SolicitarEntrega(jobs) },
        {
          provide: ConsultarUltimaBusqueda, inject: [PostgresJobRepository],
          useFactory: (jobs: PostgresJobRepository) => new ConsultarUltimaBusqueda(jobs),
        },
        { provide: ConsultarTrabajo, inject: [PostgresJobRepository], useFactory: (jobs: PostgresJobRepository) => new ConsultarTrabajo(jobs) },
        { provide: VerificarEntrega, inject: [PostgresJobRepository], useFactory: (jobs: PostgresJobRepository) => new VerificarEntrega(jobs) },
        {
          provide: DescartarIntentoEntrega, inject: [PostgresJobRepository, LocalProofStore],
          useFactory: (jobs: PostgresJobRepository, proofs: LocalProofStore) => new DescartarIntentoEntrega(jobs, proofs),
        },
        {
          provide: BorrarEntregaPortal, inject: [PostgresTaskRepository, PostgresJobRepository, ASSIGNMENT_SENDER, LocalProofStore],
          useFactory: (tasks: PostgresTaskRepository, jobs: PostgresJobRepository, sender: AssignmentSender, proofs: LocalProofStore) =>
            new BorrarEntregaPortal(tasks, jobs, sender, proofs),
        },
        {
          provide: PoliticaAutomatizacion, inject: [PostgresAgentAutomationRepository],
          useFactory: (repo: PostgresAgentAutomationRepository) => new PoliticaAutomatizacion(repo),
        },
        {
          provide: ListarPropuestasAgente, inject: [PostgresAgentAutomationRepository],
          useFactory: (repo: PostgresAgentAutomationRepository) => new ListarPropuestasAgente(repo),
        },
        {
          provide: AnalizarComandoEntrega, inject: [ListarTareas],
          useFactory: (list: ListarTareas) => new AnalizarComandoEntrega(list),
        },
        {
          provide: PrepararEntregaAgente, inject: [ListarTareas, CargarPdf, SolicitarEntrega, PostgresAgentAutomationRepository],
          useFactory: (list: ListarTareas, loadPdf: CargarPdf, deliver: SolicitarEntrega, repo: PostgresAgentAutomationRepository) =>
            new PrepararEntregaAgente(list, loadPdf, deliver, repo),
        },
        {
          provide: AutorizarPropuestaAgente, inject: [PostgresAgentAutomationRepository, SolicitarEntrega],
          useFactory: (repo: PostgresAgentAutomationRepository, deliver: SolicitarEntrega) =>
            new AutorizarPropuestaAgente(repo, deliver),
        },
        {
          provide: RechazarPropuestaAgente, inject: [PostgresAgentAutomationRepository],
          useFactory: (repo: PostgresAgentAutomationRepository) => new RechazarPropuestaAgente(repo),
        },
        {
          provide: ConsultarCapturaEntrega, inject: [ConsultarTrabajo, LocalProofStore],
          useFactory: (jobs: ConsultarTrabajo, proofs: LocalProofStore) => new ConsultarCapturaEntrega(jobs, proofs),
        },
        {
          provide: WorkerLoop,
          inject: hasPersonalBrowser
            ? [Pool, ASSIGNMENT_FETCHER, ASSIGNMENT_SENDER, LocalPdfStore, LocalProofStore, ACCOUNT_ID, BuscarTareas, ConsultarUltimaBusqueda, PersonalBrowser]
            : [Pool, ASSIGNMENT_FETCHER, ASSIGNMENT_SENDER, LocalPdfStore, LocalProofStore, ACCOUNT_ID, BuscarTareas, ConsultarUltimaBusqueda],
          useFactory: (
            pool: Pool, fetcher: AssignmentFetcher, sender: AssignmentSender, files: LocalPdfStore, proofs: LocalProofStore,
            account: string | PersonalSession, search: BuscarTareas, latestSearch: ConsultarUltimaBusqueda,
            browser?: PersonalBrowser,
          ) => new WorkerLoop(
            new AcademicWorker(new PostgresWorkerRepository(pool), fetcher, sender, files, () => new Date(), proofs),
            pool, account, !config.assistedCapture, search, latestSearch, autoSyncSeconds, browser,
          ),
        },
        { provide: AUTO_SYNC_MONITOR, useExisting: WorkerLoop },
      ],
      exports: exported,
    };
  }
}
