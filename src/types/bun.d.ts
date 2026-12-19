declare module "bun:sqlite" {
  export interface Changes {
    changes: number;
    lastInsertRowid: number | bigint;
  }

  export interface Statement<ReturnType = Record<string, unknown>, ParamsType extends unknown[] = unknown[]> {
    get(...params: ParamsType): ReturnType | null;
    all(...params: ParamsType): ReturnType[];
    run(...params: ParamsType): Changes;
    finalize(): void;
  }

  export interface DatabaseOptions {
    readonly?: boolean;
    create?: boolean;
    readwrite?: boolean;
    strict?: boolean;
  }

  export class Database {
    constructor(filename?: string, options?: DatabaseOptions | number);
    exec(sql: string): this;
    query<ReturnType = Record<string, unknown>, ParamsType extends unknown[] = unknown[]>(
      sql: string
    ): Statement<ReturnType, ParamsType>;
    prepare<ReturnType = Record<string, unknown>, ParamsType extends unknown[] = unknown[]>(
      sql: string
    ): Statement<ReturnType, ParamsType>;
    transaction<Args extends unknown[], Result>(fn: (...args: Args) => Result): (...args: Args) => Result;
    close(throwOnError?: boolean): void;
  }
}

declare namespace Bun {
  interface ImportScanResult {
    kind: string;
    path: string;
  }

  class Transpiler {
    constructor(options?: { loader?: "js" | "jsx" | "ts" | "tsx" });
    scanImports(code: string): ImportScanResult[];
  }
}
