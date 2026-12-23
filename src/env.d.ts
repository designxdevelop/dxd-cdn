declare module '*.html' {
	const html: string;
	export default html;
}

declare module '*.woff2' {
	const font: ArrayBuffer;
	export default font;
}

declare module 'cloudflare:workers' {
	export class WorkerEntrypoint<Env = Record<string, any>> {
		protected readonly ctx: ExecutionContext;
		protected readonly env: Env;
		constructor(ctx: ExecutionContext, env: Env);
	}
	export class RpcTarget {}
	export const cache:
		| {
				purge?: (options: { tags?: string[]; urls?: string[] }) => Promise<{ success?: boolean; errors?: unknown[] }>;
		  }
		| undefined;
}
