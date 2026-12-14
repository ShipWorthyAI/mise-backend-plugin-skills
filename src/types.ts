export interface BackendOptions {
  bundle?: boolean | string;
  cli?: string;
  repository_url?: string;
  agents?: string | string[];
}

export interface BackendRequest {
  tool: string;
  options?: BackendOptions;
}

export interface InstallRequest extends BackendRequest {
  version: string;
  install_path: string;
}

export interface Repository {
  cache: string;
  root: string;
  branch: string;
  repository: string;
  selector: string;
  options: BackendOptions;
  url: string;
}

export interface SkillDefinition {
  name: string;
  file: string;
  directory: string;
}

export interface ResolvedSkill extends SkillDefinition {
  commit: string;
}

export interface AvailableVersion {
  version: string;
  created_at: string;
}

export interface InstallManifest {
  schema: 1;
  tool: string;
  version: string;
  canonical_version: string;
  commit: string;
  repository: string;
  repository_url: string;
  skill: string;
  skill_path: string;
  tree: string;
  cli: string;
  agents: string[] | null;
  source: string;
  digest: string;
}

export interface BundleManifest {
  schema: 2;
  tool: string;
  version: string;
  members: InstallManifest[];
}

export interface Scope {
  root: string;
  global: boolean;
}

export type TargetSnapshot = { kind: "link"; link: string } | { kind: "directory"; digest: string };

export interface OwnedSkill {
  tool: string;
  skill: string;
  commit: string;
  payload_digest?: string;
  cli: string;
  agents: string[];
  targets: Record<string, TargetSnapshot>;
}

export interface ScopeState extends Scope {
  schema: 1;
  skills: Record<string, OwnedSkill>;
}

export interface AgentSelection {
  agents?: string[] | null;
}

export interface EffectSelection extends AgentSelection {
  skill: string;
}

export interface SkillAdapter {
  add(scope: Scope, manifest: InstallManifest, previous?: OwnedSkill): OwnedSkill;
  remove(scope: Scope, previous: OwnedSkill): void;
  unchanged(scope: Scope, manifest: InstallManifest, previous?: OwnedSkill): boolean;
  validate(scope: Scope, manifest: EffectSelection, previous?: OwnedSkill): void;
  effects(scope: Scope, manifest: EffectSelection, previous?: OwnedSkill): string[];
}

export interface NativeToolRecord {
  version: string;
  requested_version?: string;
  install_path?: string;
  source?: { type: string; path: string };
  installed: boolean;
  active?: boolean;
}

export interface InstalledToolRecord extends NativeToolRecord {
  installed: true;
  install_path: string;
}

export interface NamedToolRecord extends NativeToolRecord {
  tool: string;
}

export type NativeToolset = Record<string, NativeToolRecord[]>;

export interface NativeConfig {
  path: string;
}

export interface SourceOptions {
  bundle?: boolean;
  exclude?: string;
  cli?: string;
  agents?: string | string[];
}

export interface LegacySkill {
  source: string;
  sourceType: string;
  skillPath?: string;
  skillFolderHash?: string;
  commit?: string;
  computedHash?: string;
}

export interface LegacyLock {
  skills?: Record<string, LegacySkill>;
}

export interface MigrationSkill {
  repository: string;
  skill_path: string;
  tree: string;
  legacy_tree?: string;
  agents: string[];
  targets: Record<string, TargetSnapshot>;
  commit?: string;
}

export interface MigrationInventory {
  schema: 1;
  scope?: Scope;
  skills: Record<string, MigrationSkill>;
  missing: string[];
  errors: string[];
}
