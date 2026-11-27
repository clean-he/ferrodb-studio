export type DbDriver = 'sqlite' | 'mysql' | 'postgres' | 'redis' | 'mssql';
export type EnvKind = 'dev' | 'staging' | 'prod';
export type ThemePolarity = 'dark' | 'light';
export type TransferFormat = 'csv' | 'json' | 'sql';

export interface SshConfig {
  enabled: boolean;
  host: string;
  port: number;
  username: string;
  authType: 'password' | 'key';
  password?: string | null;
  privateKeyPath?: string | null;
  passphrase?: string | null;
}

export interface ConnectionConfig {
  id: string;
  name: string;
  group: string;
  driver: DbDriver;
  env: EnvKind;
  host?: string | null;
  port?: number | null;
  database?: string | null;
  username?: string | null;
  password?: string | null;
  filePath?: string | null;
  useTls: boolean;
  ssh?: SshConfig | null;
  createdAt: string;
}

export interface ConnectionInput {
  id?: string | null;
  name: string;
  group: string;
  driver: DbDriver;
  env: EnvKind;
  host?: string | null;
  port?: number | null;
  database?: string | null;
  username?: string | null;
  password?: string | null;
  filePath?: string | null;
  useTls: boolean;
  ssh?: SshConfig | null;
}

export interface TestConnectionResult {
  success: boolean;
  latencyMs: number;
  serverVersion: string;
  message: string;
}

export interface TableObject {
  name: string;
  kind: 'table' | 'view' | string;
  rowEstimate?: number | null;
}

export interface DatabaseNode {
  name: string;
  tables: TableObject[];
  tablesLoaded?: boolean;
}

export interface ObjectTree {
  connectionId: string;
  driver: DbDriver;
  databases: DatabaseNode[];
}

export interface ColumnDef {
  name: string;
  dataType: string;
  length?: string | null;
  nullable: boolean;
  isPrimaryKey: boolean;
  defaultValue?: string | null;
  comment?: string | null;
}

export interface IndexDef {
  name: string;
  columns: string[];
  isUnique: boolean;
  method: string;
}

export interface TableSchema {
  database: string;
  tableName: string;
  columns: ColumnDef[];
  indexes: IndexDef[];
  ddl: string;
}

export interface QueryColumnMeta {
  name: string;
  dataType: string;
  isPrimaryKey: boolean;
}

export type CellValue = string | number | boolean | null | Record<string, unknown> | unknown[];

export interface QueryResult {
  columns: QueryColumnMeta[];
  rows: CellValue[][];
  totalCount?: number | null;
  affectedRows: number;
  executionMs: number;
  message: string;
}

export type RowMutation =
  | {
      kind: 'update';
      primaryKeys: Record<string, CellValue>;
      changes: Record<string, CellValue>;
    }
  | {
      kind: 'insert';
      values: Record<string, CellValue>;
    }
  | {
      kind: 'delete';
      primaryKeys: Record<string, CellValue>;
    };

export interface QueryHistoryEntry {
  id: string;
  connectionId: string;
  connectionName: string;
  driver: DbDriver;
  database?: string | null;
  sql: string;
  executionMs: number;
  rowCount: number;
  success: boolean;
  error?: string | null;
  executedAt: string;
}

export interface RedisKeyItem {
  key: string;
  keyType: string;
  ttl: number;
}

export interface RedisKeyDetail {
  key: string;
  keyType: string;
  ttl: number;
  value: CellValue;
}

export interface RedisCommandResult {
  output: string;
  executionMs: number;
}

export interface ExportResult {
  rowsExported: number;
  outputPath: string;
}

export interface ImportResult {
  rowsImported: number;
  executionMs: number;
  message: string;
}

export type WorkspaceTabKind = 'data' | 'sql' | 'designer' | 'redis';

export interface WorkspaceTab {
  id: string;
  kind: WorkspaceTabKind;
  title: string;
  connectionId: string;
  driver: DbDriver;
  database?: string;
  tableName?: string;
  isNewTable?: boolean;
  initialSql?: string;
}

export interface CapsuleMetrics {
  rowLabel: string;
  latencyMs: number;
  statusText: string;
  pendingCount: number;
  onPreviewPending?: () => void;
}
