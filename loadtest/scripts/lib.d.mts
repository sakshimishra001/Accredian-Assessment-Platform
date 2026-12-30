export declare const SESSION_COOKIES: string[];
export declare function encodeArgs(args: unknown): string;
export declare function parseActionResult(text: string): { ok: boolean; data?: unknown; error?: string } | null;
export declare class CookieJar {
  cookies: Map<string, string>;
  absorb(res: Response): void;
  header(): string;
  hasSession(): boolean;
}
export declare class Client {
  constructor(baseUrl: string);
  base: string;
  jar: CookieJar;
  request(path: string, init?: RequestInit): Promise<Response>;
  page(path: string): Promise<{ status: number; html: string }>;
  action(path: string, actionId: string, args: unknown[]): Promise<{ status: number; result: { ok: boolean; data?: unknown; error?: string } | null; text: string }>;
  login(path: string, actionId: string, fields: Record<string, string>): Promise<{ status: number; ok: boolean; result: unknown }>;
}
export declare function chunkPaths(html: string): string[];
export declare function actionRefs(js: string): Record<string, string>;
export declare function propActionIds(html: string): string[];
export declare function discoverActions(client: Client, html: string): Promise<Record<string, string>>;
export declare function sleep(ms: number): Promise<void>;
