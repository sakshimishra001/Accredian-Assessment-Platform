export type DatabaseTarget = "postgresql" | "mysql";
export declare const DATABASE_TARGETS: readonly DatabaseTarget[];
export declare const GENERATED_CLIENT_MODULES: readonly string[];
export declare function databaseTarget(env?: Record<string, string | undefined>): DatabaseTarget;
export declare function databaseTargetAliases(target: DatabaseTarget): Record<string, string>;
export declare function databaseTargetTsconfig(target: DatabaseTarget): "tsconfig.json" | "tsconfig.mysql.json";
export declare function databaseTargetBuildTsconfig(target: DatabaseTarget): "tsconfig.json" | "tsconfig.mysql.build.json";
export declare function absoluteDatabaseTargetAliases(target: DatabaseTarget, root: string): Record<string, string>;
