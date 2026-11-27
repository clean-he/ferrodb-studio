import { invoke } from '@tauri-apps/api/core';
import { open, save } from '@tauri-apps/plugin-dialog';
import type {
  CellValue,
  ColumnDef,
  ConnectionConfig,
  ConnectionInput,
  DbDriver,
  ExportResult,
  ImportResult,
  IndexDef,
  ObjectTree,
  QueryHistoryEntry,
  QueryResult,
  RedisCommandResult,
  RedisKeyDetail,
  RedisKeyItem,
  RowMutation,
  TableObject,
  TableSchema,
  TestConnectionResult,
  TransferFormat,
} from '../types/ferro';

export const api = {
  listConnections: () => invoke<ConnectionConfig[]>('list_connections'),
  saveConnection: (input: ConnectionInput) => invoke<ConnectionConfig>('save_connection', { input }),
  deleteConnection: (connectionId: string) => invoke<void>('delete_connection', { connectionId }),
  testConnection: (input: ConnectionInput) => invoke<TestConnectionResult>('test_connection', { input }),
  connectSession: (connectionId: string) => invoke<ObjectTree>('connect_session', { connectionId }),
  disconnectSession: (connectionId: string) => invoke<void>('disconnect_session', { connectionId }),
  listObjectTree: (connectionId: string) => invoke<ObjectTree>('list_object_tree', { connectionId }),
  listDatabaseTables: (connectionId: string, database: string) =>
    invoke<TableObject[]>('list_database_tables', { connectionId, database }),

  fetchTablePage: (req: {
    connectionId: string;
    database?: string;
    tableName: string;
    page: number;
    pageSize: number;
    sortColumn?: string | null;
    sortDir?: string | null;
    whereClause?: string | null;
  }) => invoke<QueryResult>('fetch_table_page', { req }),

  getTableSchema: (connectionId: string, database: string | undefined, tableName: string) =>
    invoke<TableSchema>('get_table_schema', { connectionId, database: database ?? null, tableName }),

  applyTableMutations: (req: {
    connectionId: string;
    database?: string;
    tableName: string;
    mutations: RowMutation[];
  }) => invoke<number>('apply_table_mutations', { req }),

  executeSql: (req: { connectionId: string; database?: string; sql: string }) =>
    invoke<QueryResult>('execute_sql', { req }),

  getQueryHistory: () => invoke<QueryHistoryEntry[]>('get_query_history'),
  clearQueryHistory: () => invoke<void>('clear_query_history'),

  generateDdlPreview: (req: {
    driver: DbDriver;
    database?: string;
    tableName: string;
    isNewTable: boolean;
    originalColumns: ColumnDef[];
    desiredColumns: ColumnDef[];
    originalIndexes: IndexDef[];
    desiredIndexes: IndexDef[];
  }) => invoke<string>('generate_ddl_preview', { req }),

  applyDdl: (req: { connectionId: string; database?: string; ddlSql: string }) =>
    invoke<number>('apply_ddl', { req }),

  redisScanKeys: (connectionId: string, pattern: string, count?: number) =>
    invoke<RedisKeyItem[]>('redis_scan_keys', { connectionId, pattern, count: count ?? 120 }),

  redisGetKey: (connectionId: string, key: string) =>
    invoke<RedisKeyDetail>('redis_get_key', { connectionId, key }),

  redisSetKey: (connectionId: string, key: string, value: string, ttl?: number | null) =>
    invoke<void>('redis_set_key', { connectionId, key, value, ttl: ttl ?? null }),

  redisDeleteKey: (connectionId: string, key: string) =>
    invoke<number>('redis_delete_key', { connectionId, key }),

  redisExecCommand: (connectionId: string, command: string) =>
    invoke<RedisCommandResult>('redis_exec_command', { connectionId, command }),

  exportData: (req: {
    connectionId: string;
    database?: string;
    tableName?: string;
    customSql?: string;
    format: TransferFormat;
    outputPath: string;
  }) => invoke<ExportResult>('export_data', { req }),

  importData: (req: {
    connectionId: string;
    database?: string;
    tableName?: string;
    format: TransferFormat;
    inputPath: string;
  }) => invoke<ImportResult>('import_data', { req }),

  pickOpenFile: async (title: string, filters?: { name: string; extensions: string[] }[]) => {
    const selected = await open({
      title,
      multiple: false,
      directory: false,
      filters,
    });
    return typeof selected === 'string' ? selected : null;
  },

  pickSaveFile: async (title: string, defaultPath: string, filters?: { name: string; extensions: string[] }[]) => {
    const selected = await save({
      title,
      defaultPath,
      filters,
    });
    return selected ?? null;
  },
};

export function formatSqlLiteralFrontend(driver: DbDriver, val: CellValue): string {
  if (val === null || val === undefined) return 'NULL';
  if (typeof val === 'boolean') {
    return driver === 'postgres' ? (val ? 'TRUE' : 'FALSE') : val ? '1' : '0';
  }
  if (typeof val === 'number') return String(val);
  if (typeof val === 'object') {
    return `'${JSON.stringify(val).replace(/'/g, "''")}'`;
  }
  const s = String(val).replace(/'/g, "''");
  return driver === 'mssql' ? `N'${s}'` : `'${s}'`;
}

export function quoteSingleIdent(driver: DbDriver, ident: string): string {
  if (driver === 'mysql') {
    return `\`${ident.replace(/`/g, '``')}\``;
  }
  if (driver === 'mssql') {
    return `[${ident.replace(/]/g, ']]')}]`;
  }
  return `"${ident.replace(/"/g, '""')}"`;
}

export function quoteTableTarget(
  driver: DbDriver,
  database: string | undefined,
  tableName: string,
): string {
  if (driver === 'mysql') {
    const db = database?.trim();
    return db
      ? `${quoteSingleIdent('mysql', db)}.${quoteSingleIdent('mysql', tableName)}`
      : quoteSingleIdent('mysql', tableName);
  }
  if (driver === 'postgres' || driver === 'mssql') {
    return tableName
      .split('.')
      .map((part) => quoteSingleIdent(driver, part))
      .join('.');
  }
  return quoteSingleIdent('sqlite', tableName);
}

export function buildCreateDatabaseSql(
  driver: DbDriver,
  opts: {
    name: string;
    charset?: string;
    collation?: string;
    encoding?: string;
    template?: string;
  },
): string {
  const dbName = opts.name.trim();
  if (driver === 'mysql') {
    const parts = [`CREATE DATABASE ${quoteSingleIdent('mysql', dbName)}`];
    if (opts.charset?.trim()) {
      parts.push(`DEFAULT CHARACTER SET ${opts.charset.trim()}`);
    }
    if (opts.collation?.trim()) {
      parts.push(`COLLATE ${opts.collation.trim()}`);
    }
    return `${parts.join(' ')};`;
  }
  if (driver === 'postgres') {
    const withParts: string[] = [];
    if (opts.encoding?.trim()) {
      withParts.push(`ENCODING '${opts.encoding.trim().replace(/'/g, "''")}'`);
    }
    if (opts.template?.trim()) {
      withParts.push(`TEMPLATE ${quoteSingleIdent('postgres', opts.template.trim())}`);
    }
    const withClause = withParts.length > 0 ? ` WITH ${withParts.join(' ')}` : '';
    return `CREATE DATABASE ${quoteSingleIdent('postgres', dbName)}${withClause};`;
  }
  if (driver === 'mssql') {
    const collate = opts.collation?.trim() ? ` COLLATE ${opts.collation.trim()}` : '';
    return `CREATE DATABASE ${quoteSingleIdent('mssql', dbName)}${collate};`;
  }
  return `CREATE DATABASE ${quoteSingleIdent(driver, dbName)};`;
}

export function buildDropDatabaseSql(driver: DbDriver, database: string): string {
  return `DROP DATABASE ${quoteSingleIdent(driver, database)};`;
}

export function buildDropTableSql(
  driver: DbDriver,
  database: string | undefined,
  tableName: string,
  kind: 'table' | 'view',
): string {
  const stmt = kind === 'view' ? 'DROP VIEW' : 'DROP TABLE';
  return `${stmt} ${quoteTableTarget(driver, database, tableName)};`;
}
