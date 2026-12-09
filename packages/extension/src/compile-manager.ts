import {
  type EventActor,
  type LatexEngine,
  type RenderPdfMode,
  type RenderPdfOptions,
  type RenderPdfResult,
  acquireViewerLease,
  engineOfCommand,
  isEngineOption,
  releaseViewerLease,
  renderPdfAsync,
  renewViewerLease,
  sanitizeLatexArgs,
} from '@palimtex/core';

export interface LatexWorkshopToolConfig {
  name?: string;
  command?: string;
  args?: unknown[];
}

export interface LatexWorkshopRecipeConfig {
  name?: string;
  tools?: unknown[];
}

export interface LatexWorkshopConfigInput {
  recipes?: LatexWorkshopRecipeConfig[];
  tools?: LatexWorkshopToolConfig[];
}

export interface DetectedCompileRecipe {
  source: 'latex-workshop' | 'fallback';
  recipeName?: string;
  command: string;
  args: string[];
  engine?: LatexEngine;
  strippedShellEscape: boolean;
}

const DEFAULT_FALLBACK_ARGS = [
  '-pdf',
  '-f',
  '-synctex=1',
  '-interaction=nonstopmode',
  '-file-line-error',
  '%DOC_EXT%',
];

/**
 * Inspect `latex-workshop.latex` recipes/tools and extract a safe compile command.
 * Strips `-shell-escape` / `-enable-write18` unless `allowShellEscape === true`.
 */
export function detectLatexWorkshopRecipe(
  lwConfig: LatexWorkshopConfigInput | undefined,
  allowShellEscape = false,
): DetectedCompileRecipe {
  const recipes = Array.isArray(lwConfig?.recipes) ? lwConfig.recipes : [];
  const tools = Array.isArray(lwConfig?.tools) ? lwConfig.tools : [];

  if (recipes.length > 0 && tools.length > 0) {
    const toolMap = new Map<string, LatexWorkshopToolConfig>();
    for (const t of tools) {
      if (t && typeof t.name === 'string' && t.name.trim()) {
        toolMap.set(t.name.trim(), t);
      }
    }

    for (const recipe of recipes) {
      const toolNames = Array.isArray(recipe?.tools) ? recipe.tools : [];
      for (const rawName of toolNames) {
        if (typeof rawName !== 'string') continue;
        const tool = toolMap.get(rawName);
        if (!tool || typeof tool.command !== 'string' || !tool.command.trim()) continue;
        const cmd = tool.command.trim();
        if (!/(?:latexmk|pdflatex|xelatex|lualatex)/i.test(cmd)) continue;

        const rawArgs = Array.isArray(tool.args)
          ? tool.args.filter((a): a is string => typeof a === 'string')
          : [];
        const sanitized = sanitizeLatexArgs(rawArgs, allowShellEscape);
        const strippedShellEscape = sanitized.length !== rawArgs.length;
        // Core's reading of a command's engine: the one the engine resolver gives a recipe.
        const engine = engineOfCommand(cmd, sanitized);

        // Ensure synctex & nonstopmode are present for dual-surface sync.
        const args = [...sanitized];
        if (!args.some((a) => a.includes('synctex'))) {
          args.unshift('-synctex=1');
        }
        if (/latexmk/i.test(cmd) && !args.includes('-f')) {
          args.unshift('-f');
        }
        if (!args.some((a) => a.includes('interaction='))) {
          args.unshift('-interaction=nonstopmode');
        }

        return {
          source: 'latex-workshop',
          recipeName: typeof recipe.name === 'string' ? recipe.name : rawName,
          command: cmd,
          args,
          ...(engine ? { engine } : {}),
          strippedShellEscape,
        };
      }
    }
  }

  return {
    source: 'fallback',
    command: 'latexmk',
    args: [...DEFAULT_FALLBACK_ARGS],
    strippedShellEscape: false,
  };
}

/**
 * Enforce VS Code Workspace Trust and safe `-shell-escape` defaults before running TeX compilers.
 */
export function checkCompileTrust(
  isTrusted: boolean,
  allowShellEscapeSetting: boolean,
): { allowed: boolean; allowShellEscape: boolean; reason?: string } {
  if (!isTrusted) {
    return {
      allowed: false,
      allowShellEscape: false,
      reason: 'Workspace is untrusted. Trust this workspace before running LaTeX compilation.',
    };
  }
  return {
    allowed: true,
    allowShellEscape: allowShellEscapeSetting === true,
  };
}

/** The part of `vscode.workspace` the compile settings are read from (a fake in tests). */
export interface CompileSettingsSource {
  readonly isTrusted: boolean;
  getConfiguration(section: string): {
    get<T>(key: string): T | undefined;
    get<T>(key: string, defaultValue: T): T;
  };
}

/** What a compile may run with; `allowed: false` carries the reason to show. */
export interface CompileConfig {
  allowed: boolean;
  reason?: string;
  allowShellEscape: boolean;
  customCommand?: { command: string; args: string[] };
  /**
   * The `palimtex.engine` setting when it names an engine (absent for `auto`): the explicit
   * engine of every build. The engine resolver otherwise decides from the document, and a
   * recipe is made to run the engine chosen (core's `buildCompilerInvocation`).
   */
  engine?: LatexEngine;
}

/** The `palimtex.engine` setting as a build's explicit engine; undefined for `auto` (or unset). */
export function engineSetting(workspace: CompileSettingsSource): LatexEngine | undefined {
  const value = workspace.getConfiguration('palimtex').get<string>('engine', 'auto');
  return isEngineOption(value) && value !== 'auto' ? value : undefined;
}

/**
 * The settings builds read when their caller passed no engine (PDF View's builds run through
 * {@link ShadowBuildManager}); activation points this at VS Code's workspace settings.
 */
let buildSettings: CompileSettingsSource | undefined;

export function useCompileSettings(source: CompileSettingsSource | undefined): void {
  buildSettings = source;
}

/**
 * Who VS Code's own builds are recorded as (PDF View, Render PDF), so a build history tells them
 * from the CLI's `system:palimtex-render` (KF D39: an agent took PDF View's build for its own).
 */
export const VSCODE_BUILD_ACTOR: EventActor = { kind: 'system', name: 'palimtex-vscode' };

/** A build VS Code runs: recorded as `VSCODE_BUILD_ACTOR` unless the caller names someone. */
export function asVscodeBuild(opts: RenderPdfOptions): RenderPdfOptions {
  return { actor: VSCODE_BUILD_ACTOR, ...withEngineSetting(opts) };
}

/** `opts` with the `palimtex.engine` setting as its engine, unless the caller chose one. */
export function withEngineSetting(opts: RenderPdfOptions): RenderPdfOptions {
  if (opts.engine && opts.engine !== 'auto') return opts;
  const engine = buildSettings ? engineSetting(buildSettings) : undefined;
  return engine ? { ...opts, engine } : opts;
}

/**
 * Settle a compile before it runs: Workspace Trust and the allowShellEscape setting
 * (`checkCompileTrust`), then the LaTeX Workshop recipe, if any, as the command to run
 * (`detectLatexWorkshopRecipe`), and the `palimtex.engine` setting. Render PDF and PDF View
 * builds both call this.
 */
export function resolveCompileConfig(workspace: CompileSettingsSource): CompileConfig {
  const allowShellSetting = workspace
    .getConfiguration('palimtex')
    .get<boolean>('allowShellEscape', false);
  const trust = checkCompileTrust(workspace.isTrusted, allowShellSetting);
  if (!trust.allowed) {
    return { allowed: false, reason: trust.reason, allowShellEscape: false };
  }
  const lwCfg = workspace.getConfiguration('latex-workshop.latex');
  const detected = detectLatexWorkshopRecipe(
    {
      recipes: lwCfg.get<LatexWorkshopRecipeConfig[]>('recipes'),
      tools: lwCfg.get<LatexWorkshopToolConfig[]>('tools'),
    },
    trust.allowShellEscape,
  );
  const engine = engineSetting(workspace);
  return {
    allowed: true,
    allowShellEscape: trust.allowShellEscape,
    ...(detected.source === 'latex-workshop'
      ? { customCommand: { command: detected.command, args: detected.args } }
      : {}),
    ...(engine ? { engine } : {}),
  };
}

export type ShadowBuildRunner = (
  projectRoot: string,
  opts: RenderPdfOptions,
) => Promise<RenderPdfResult>;

export interface ShadowBuildListener {
  onStart?: (key: { projectRoot: string; mode: RenderPdfMode }) => void;
  onFinish?: (result: RenderPdfResult) => void;
  onError?: (err: unknown, key: { projectRoot: string; mode: RenderPdfMode }) => void;
}

/**
 * Coordinates debounced (`800ms`), cancellable shadow builds per `(projectRoot, mode)`
 * and retains the latest build result per mode so Document View and PDF View stay responsive.
 */
export class ShadowBuildManager {
  private readonly timers = new Map<
    string,
    { timer: ReturnType<typeof setTimeout>; cancelResolve: () => void }
  >();
  private readonly controllers = new Map<string, AbortController>();
  private readonly latestResults = new Map<string, RenderPdfResult>();

  constructor(
    private readonly runner: ShadowBuildRunner = renderPdfAsync,
    private readonly defaultDebounceMs = 800,
  ) {}

  private key(projectRoot: string, mode: RenderPdfMode): string {
    return `${projectRoot}::${mode}`;
  }

  getLatestResult(projectRoot: string, mode: RenderPdfMode): RenderPdfResult | undefined {
    return this.latestResults.get(this.key(projectRoot, mode));
  }

  setLatestResult(result: RenderPdfResult, projectRoot: string): void {
    this.latestResults.set(this.key(projectRoot, result.mode), result);
  }

  cancel(projectRoot: string, mode?: RenderPdfMode): void {
    const modes: RenderPdfMode[] = mode ? [mode] : ['canonical', 'proposed', 'redline'];
    for (const m of modes) {
      const k = this.key(projectRoot, m);
      const pending = this.timers.get(k);
      if (pending) {
        clearTimeout(pending.timer);
        this.timers.delete(k);
        pending.cancelResolve();
      }
      const ctrl = this.controllers.get(k);
      if (ctrl) {
        ctrl.abort();
        this.controllers.delete(k);
      }
    }
  }

  async runImmediate(
    projectRoot: string,
    opts: RenderPdfOptions,
    listener?: ShadowBuildListener,
  ): Promise<RenderPdfResult> {
    const mode: RenderPdfMode = opts.mode ?? 'proposed';
    const k = this.key(projectRoot, mode);
    this.cancel(projectRoot, mode);

    const ctrl = new AbortController();
    this.controllers.set(k, ctrl);
    // A caller's signal (Cancel on the progress notification) stops this build too.
    if (opts.signal?.aborted) ctrl.abort();
    opts.signal?.addEventListener('abort', () => ctrl.abort(), { once: true });
    listener?.onStart?.({ projectRoot, mode });

    try {
      const res = await this.runner(projectRoot, {
        ...asVscodeBuild(opts),
        mode,
        signal: ctrl.signal,
      });
      if (this.controllers.get(k) === ctrl) {
        this.controllers.delete(k);
      }
      if (!res.cancelled) {
        this.latestResults.set(k, res);
      }
      listener?.onFinish?.(res);
      return res;
    } catch (err) {
      if (this.controllers.get(k) === ctrl) {
        this.controllers.delete(k);
      }
      listener?.onError?.(err, { projectRoot, mode });
      throw err;
    }
  }

  /**
   * Run one build outside the per-mode queue: it cancels no build and is not remembered as the
   * mode's latest result (a rebuilt stored version is not the latest PDF).
   */
  runApart(projectRoot: string, opts: RenderPdfOptions): Promise<RenderPdfResult> {
    return this.runner(projectRoot, asVscodeBuild(opts));
  }

  scheduleBuild(
    projectRoot: string,
    opts: RenderPdfOptions,
    listener?: ShadowBuildListener,
    debounceMs = this.defaultDebounceMs,
  ): Promise<RenderPdfResult> {
    const mode: RenderPdfMode = opts.mode ?? 'proposed';
    const k = this.key(projectRoot, mode);
    this.cancel(projectRoot, mode);

    return new Promise((resolve, reject) => {
      const cancelResolve = () => {
        resolve({
          ok: false,
          hasWarnings: false,
          compileRoot: opts.compileRoot ?? projectRoot,
          rootTex: opts.rootTex ?? 'main.tex',
          mode,
          engine: opts.engine && opts.engine !== 'auto' ? opts.engine : 'pdflatex',
          outputDir: opts.outputDir ?? opts.outDir ?? `${projectRoot}/rendered_pdfs`,
          outDir: opts.outputDir ?? opts.outDir ?? `${projectRoot}/rendered_pdfs`,
          exitCode: 1,
          durationMs: 0,
          logTail: 'Debounced build superseded.',
          cancelled: true,
        });
      };
      const timer = setTimeout(() => {
        this.timers.delete(k);
        this.runImmediate(projectRoot, opts, listener).then(resolve, reject);
      }, debounceMs);
      this.timers.set(k, { timer, cancelResolve });
    });
  }

  dispose(): void {
    for (const pending of this.timers.values()) {
      clearTimeout(pending.timer);
      pending.cancelResolve();
    }
    this.timers.clear();
    for (const ctrl of this.controllers.values()) {
      ctrl.abort();
    }
    this.controllers.clear();
  }
}

/** Viewer-lease operations a PDF panel needs; leases keep displayed builds out of cleanup. */
export interface ViewerLeaseClient {
  acquire(buildId: string): string;
  renew(leaseId: string): void;
  release(leaseId: string): void;
}

export function coreViewerLeaseClient(projectRoot: string): ViewerLeaseClient {
  return {
    acquire: (buildId) => acquireViewerLease(projectRoot, buildId).leaseId,
    renew: (leaseId) => {
      renewViewerLease(projectRoot, leaseId);
    },
    release: (leaseId) => {
      releaseViewerLease(projectRoot, leaseId);
    },
  };
}

/**
 * Per-panel build selection. Each mode stream follows its latest build until the user opens a
 * historical one; later publications then leave the view alone until Open Latest. The build on
 * screen holds one viewer lease. Lease failures never interrupt viewing: an unleased build is only
 * unprotected from an explicit cleanup.
 */
export class PdfBuildSelection {
  private readonly historical = new Map<RenderPdfMode, string>();
  private lease: { buildId: string; leaseId?: string } | undefined;
  private disposed = false;

  constructor(private readonly leases: ViewerLeaseClient) {}

  followsLatest(mode: RenderPdfMode): boolean {
    return !this.historical.has(mode);
  }

  historicalBuildId(mode: RenderPdfMode): string | undefined {
    return this.historical.get(mode);
  }

  openHistorical(mode: RenderPdfMode, buildId: string): void {
    this.historical.set(mode, buildId);
  }

  openLatest(mode: RenderPdfMode): void {
    this.historical.delete(mode);
  }

  /** Whether a newly published build for `mode` should replace what the panel shows. */
  shouldDisplayPublished(mode: RenderPdfMode): boolean {
    return this.followsLatest(mode);
  }

  setDisplayedBuild(buildId: string | undefined): void {
    if (this.disposed || this.lease?.buildId === buildId) return;
    this.releaseLease();
    if (!buildId) return;
    this.lease = { buildId };
    try {
      this.lease.leaseId = this.leases.acquire(buildId);
    } catch {
      // Viewing continues without cleanup protection.
    }
  }

  renewLease(): void {
    if (this.disposed || !this.lease) return;
    const { buildId, leaseId } = this.lease;
    try {
      if (leaseId) {
        this.leases.renew(leaseId);
      } else {
        this.lease.leaseId = this.leases.acquire(buildId);
      }
    } catch {
      this.lease.leaseId = undefined;
    }
  }

  dispose(): void {
    this.releaseLease();
    this.disposed = true;
  }

  private releaseLease(): void {
    const leaseId = this.lease?.leaseId;
    this.lease = undefined;
    if (!leaseId) return;
    try {
      this.leases.release(leaseId);
    } catch {
      // An expired or already-removed lease no longer protects anything.
    }
  }
}
