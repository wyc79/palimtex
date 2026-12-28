/** Messages between the PalimTeX Settings page and the extension host. */
import type {
  ChosenColors,
  HeldTally,
  ReferenceList,
  ReferenceProgram,
  SubmissionProfile,
  TidyReport,
} from '@palimtex/core';
import type { AgentLaunchMode } from '../agent-launch.js';

export type { SubmissionProfile };

export type DocumentRoleChoice = 'main' | 'supplement' | 'none';
export type PdfHistoryChoice = 'archive' | 'latest-only';

export interface SettingsDocumentRow {
  /** Project-relative `.tex` path. */
  path: string;
  role: DocumentRoleChoice;
  history: PdfHistoryChoice;
  /** `.bib` files connected to this document. */
  bib: string[];
  /** The project's primary document (the first main one). */
  primary: boolean;
  /** Why an untracked file was not suggested (e.g. "backup or archive folder"). */
  note?: string;
}

/** One checkpoint on the Settings page's Text Versions section. */
export interface SettingsCheckpointRow {
  checkpointId: string;
  name: string;
  note?: string;
  /** `automatic` ones are removed past the number to keep; Keep makes one `manual`. */
  kind: 'manual' | 'automatic';
  /** ISO 8601. */
  createdAt: string;
  /** Each document it holds, and whether its Original PDF is kept yet. */
  documents: Array<{ rootTex: string; pdf: 'ready' | 'pending' | 'failed' | 'missing' | 'none' }>;
}

/**
 * What the PDF archive holds and what Clean Up Now would remove, counted only when the person asks
 * on this page (KF D124): empty until then.
 */
export interface SettingsArchiveCounts {
  /** Being counted; the numbers so far are given. */
  counting?: true;
  /** Why counting stopped. */
  countError?: string;
  /** PDFs kept and what the archive takes on disk: known first. */
  keptBuilds?: number;
  keptBytes?: number;
  /** PDFs Clean Up Now removes: known last. */
  removableBuilds?: number;
  removableBytes?: number;
  /**
   * What Clean Up Now removes besides PDFs (leftover build folders, stored versions nothing
   * uses), in words; empty when nothing.
   */
  removableOther?: string;
  /** What is kept for a reason of its own (could not be checked, another git branch), in words. */
  keptFor?: string;
  /** What cleanups removed and is not deleted yet, when anything; its size on disk. */
  held?: HeldTally;
}

/** A tab of the desktop app's right side. */
export interface SettingsSideTab {
  id: string;
  label: string;
  on: boolean;
  /** Cannot be turned off (Review). */
  always?: true;
}

/** Saving by itself in the desktop app: whether it is on, and after how many minutes at the most. */
export interface SettingsSaving {
  on: boolean;
  minutes: number;
}

/** A speech model of the desktop app's own dictation, and what there is of it here. */
export interface SettingsSpeechModel {
  id: string;
  name: string;
  /** In one line. */
  goodFor: string;
  licence: string;
  state: 'none' | 'part' | 'downloading' | 'here';
  /** Of the whole model, and of what is on the disk now, in words. */
  size: string;
  onDisk: string;
  percent: number;
  /** Why the last download did not work. */
  problem?: string;
}

/** The Dictation section (experimental): how the person dictates in the desktop app. */
export interface SettingsDictation {
  use: 'system' | 'own';
  models: SettingsSpeechModel[];
  /** The one Dictate uses. */
  model: string;
  /** `auto`, or one of `languages`. */
  language: string;
  languages: Array<{ id: string; name: string }>;
  putsRight: boolean;
  /** The person's own. */
  words: string[];
  /** Where the models are, the room they take together, and Show in Finder as it is called here. */
  folder: string;
  room: string;
  showLabel: string;
}

/** What the page asks of that section. */
export type SettingsDictationMessage =
  | {
      type: 'settings.dictation';
      change: Partial<Pick<SettingsDictation, 'use' | 'language' | 'putsRight' | 'words'>>;
    }
  | { type: 'settings.speechModel'; do: 'choose' | 'download' | 'cancel' | 'delete'; id: string }
  | { type: 'settings.speechFolder' };

/** The Reference PDFs section: for the person on this computer, but for the paper's own folder. */
export interface SettingsReferences {
  sharedFolders: string[];
  /** The reference managers whose own folder of PDFs is here and is not among them. */
  offers?: ReferenceProgram[];
  /** Only the desktop app looks which references have a PDF: in VS Code an agent's command does. */
  looks?: true;
  /** There is a folder to look in. */
  hasFolder?: boolean;
  /** The answer as last seen. */
  list?: ReferenceList;
  looking?: true;
  /** Why the last thing asked for was not done. */
  problem?: string;
}

/** What the page asks of that section. */
export type SettingsReferenceMessage =
  | { type: 'settings.addReferenceFolder' }
  /** One of the offers; which folder that is, the host works out itself. */
  | { type: 'settings.useProgramFolder'; program: ReferenceProgram }
  | { type: 'settings.removeReferenceFolder'; folder: string }
  /** Made when it is not there, and shown in Finder. */
  | { type: 'settings.openBibPdfs' }
  | { type: 'settings.lookForReferences' }
  /**
   * The person's answer: which PDF it is; without `pdf`, none of those shown, also the one found;
   * `takeBack`, what they said is not it may be it after all.
   */
  | { type: 'settings.confirmReference'; key: string; pdf?: string; takeBack?: true }
  | { type: 'settings.openReferencePdf'; path: string };

/** Whether agents may decide on this paper when a person tells them to; shared with the paper. */
export interface SettingsAgentDecisions {
  /** What a person chose; none: nobody did, or it cannot be told, and it holds as off. */
  chosen?: 'allowed' | 'off';
  /** Why it is off though nobody chose that, and what goes from the file with a choice, in words. */
  why?: string;
  /** The entries `why` names that go when agents are allowed; sent back with that choice. */
  removes?: string[];
}

export interface SettingsState {
  projectName: string;
  /** This is the desktop app, not VS Code. */
  inApp?: true;
  documents: SettingsDocumentRow[];
  /** Project-relative render folder. */
  renderDir: string;
  /** When the project's folders were last tidied (ISO 8601), if what was moved is known (KF D129). */
  tidiedAt?: string;
  /** Where new notes go, '' for none; only in the desktop app, which makes them (KF D134). */
  notesFolder?: string;
  archive: {
    recentBuilds: number;
    /** One Original PDF per day, for PDFs built before daily text versions (CLI only now). */
    dailyCanonicalDays: number;
    /** Days each document keeps its daily text versions. */
    dailyTextVersionDays: number;
    cleanup: 'automatic' | 'manual';
    /**
     * The rules were lost and these are the usual ones, or they are lower than the ones last set
     * here: nothing is removed until a person says.
     */
    rulesInDoubt?: 'lost' | 'lower';
    /** For lower ones: what they keep now, and what was last set, when and by whom, in sentences. */
    rulesFound?: string;
  } & SettingsArchiveCounts;
  /** Checkpoints and the automatic return checkpoint (`checkpoints` in the project config). */
  checkpoints: {
    list: SettingsCheckpointRow[];
    /** Days away before the text as left is saved; 0: never. */
    automaticAfterDays: number;
    /** Automatic checkpoints kept. */
    automaticKept: number;
  };
  /** Venues' requirements (`submission.profiles`); the default one until any is recorded. */
  submission: { profiles: SubmissionProfile[]; recorded: boolean };
  agentDecisions: SettingsAgentDecisions;
  /** Chosen when the project was set up. */
  fixed: { gitPolicy: string };
  personal: {
    /** The name on what the person writes, in every paper; empty until one was set. */
    displayName: string;
    /** Used while none is set: the user's name on this computer. */
    usualName: string;
    /** Another name chosen for this paper only, as somebody in it has the usual one. */
    nameHere?: string;
    /** Somebody in this paper has the name the person has, or just asked for, and a free one. */
    nameProblem?: { say: string; free: string };
    pdfOpenMode: 'builtin' | 'external';
    autoRefreshProposedPdf: boolean;
    allowShellEscape: boolean;
  };
  /** Where Send to Agent goes, for the person on this computer (KF D128). */
  agent: {
    launch: AgentLaunchMode;
    /** Where it can go here, by name. */
    choices: Array<{ id: AgentLaunchMode; name: string }>;
    /** Where else a single send can go, as Send to Agent's list names them. */
    forOneSend: string[];
    /** It is to go to Claude Code, which this window does not have: the Terminal takes it. */
    claudeCodeMissing?: true;
    /** What starts the agent in the Terminal. */
    command: string;
    /** Each send starts a new session; asked only in the desktop app, which has one to go on with. */
    newSession?: boolean;
  };
  /** The colours the person chose for changes, comments and to-dos; the others are the usual ones. */
  colors: ChosenColors;
  /**
   * TeX is not installed, so PDFs cannot be rendered: what to install and where to get it. Only
   * the desktop app says (KF D119); VS Code's page never has it.
   */
  tex?: { name: string; url: string };
  /** The tabs of the right side, in order (the Layout section). Only the desktop app has them. */
  sideTabs?: SettingsSideTab[];
  /** Only in the desktop app: VS Code has its own setting for this. */
  saving?: SettingsSaving;
  /** Only in the desktop app. */
  dictation?: SettingsDictation;
  references?: SettingsReferences;
  /** Why the last change was not saved. */
  error?: string;
  /** What the last action did. */
  notice?: string;
}

export type SettingsHostToWebviewMessage =
  | { type: 'settings.state'; state: SettingsState }
  /** The paper's settings cannot be read, so there is nothing to show or change: why. */
  | { type: 'settings.notRead'; projectName: string; why: string }
  /** What was counted so far; everything else on the page stays as it is. */
  | { type: 'settings.archiveCounts'; counts: SettingsArchiveCounts }
  /** That section alone, as looking goes on. */
  | { type: 'settings.references'; references: SettingsReferences }
  /** That section alone, as a download goes on. */
  | { type: 'settings.dictation'; dictation: SettingsDictation }
  /** Bring a section into view: the Agent tab points to its own. */
  | { type: 'settings.goTo'; section: SettingsSection };

export type SettingsSection = 'agent';

export type ArchiveSettingKey =
  'recentBuilds' | 'dailyCanonicalDays' | 'dailyTextVersionDays' | 'cleanup';
export type CheckpointSettingKey = 'automaticAfterDays' | 'automaticKept';
export type PersonalSettingKey =
  | 'pdfOpenMode'
  | 'autoRefreshProposedPdf'
  | 'allowShellEscape'
  | 'agentLaunch'
  | 'agentCommand'
  | 'app.agentRounds';

export type SettingsWebviewToHostMessage =
  | SettingsReferenceMessage
  | SettingsDictationMessage
  | { type: 'settings.ready' }
  | { type: 'settings.documentRole'; path: string; role: DocumentRoleChoice }
  | { type: 'settings.documentHistory'; path: string; history: PdfHistoryChoice }
  | { type: 'settings.connectBib'; path: string }
  | { type: 'settings.archive'; key: ArchiveSettingKey; value: number | string }
  | { type: 'settings.checkpointSetting'; key: CheckpointSettingKey; value: number }
  | { type: 'settings.renameCheckpoint'; checkpointId: string; name: string }
  | { type: 'settings.keepCheckpoint'; checkpointId: string }
  | { type: 'settings.deleteCheckpoint'; checkpointId: string }
  /** Count what the archive holds: nothing stored is looked at before (KF D124). */
  | { type: 'settings.countArchive' }
  | { type: 'settings.cleanUpNow' }
  /** Put Back…: choose from what cleanups removed. */
  | { type: 'settings.putBack' }
  /** Empty Now: delete it for good, after asking. */
  | { type: 'settings.emptyHeld' }
  /** The whole list as edited (each change sends it). */
  | { type: 'settings.submissionProfiles'; profiles: SubmissionProfile[] }
  | { type: 'settings.addSubmissionProfile' }
  /** Export Submission Copy… for this project with that profile. */
  | { type: 'settings.exportSubmission'; profile: string }
  | { type: 'settings.changeRenderFolder' }
  /** Open the page of what the last tidying moved. */
  | { type: 'settings.showTidied' }
  | { type: 'settings.notesFolder'; folder: string }
  | { type: 'settings.personal'; key: PersonalSettingKey; value: string | boolean }
  /** The display name; `onlyHere`: in this paper only. */
  | { type: 'settings.displayName'; name: string; onlyHere?: true }
  /** The colours of changes, comments and to-dos: all that are not the usual ones. */
  | { type: 'settings.colors'; colors: ChosenColors }
  /** Which tabs the desktop app's right side has: all of them, in order. */
  | { type: 'settings.sideTabs'; tabs: Array<Pick<SettingsSideTab, 'id' | 'on'>> }
  | { type: 'settings.saving'; saving: SettingsSaving }
  | { type: 'settings.agentDecisions'; value: 'allowed' | 'off'; removes?: string[] }
  | { type: 'settings.openVsCodeSettings' }
  /** Open the page where TeX is downloaded (`tex.url`). */
  | { type: 'settings.openTexDownload' };

/** The page after tidying, What Tidying Moved (KF D129). */
export interface TidiedState {
  projectName: string;
  report: TidyReport;
  /** What the system calls showing a file in its folder: Show in Finder. */
  showLabel: string;
}

export type TidiedHostToWebviewMessage = { type: 'tidied.state'; state: TidiedState };

export type TidiedWebviewToHostMessage =
  | { type: 'tidied.ready' }
  /** Show a file or folder of the project (its path there) in the system's file manager. */
  | { type: 'tidied.show'; path: string };
