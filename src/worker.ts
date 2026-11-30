/// <reference lib="webworker" />
/** Worker entry. Bundlers pick this up from `new URL('./worker.js', import.meta.url)` in client.ts (the built file next to it). */
import { createHost, type Request } from './host.ts';

const scope = self as unknown as DedicatedWorkerGlobalScope;
const handle = createHost((msg, transfer) => scope.postMessage(msg, transfer ?? []));
scope.onmessage = (e: MessageEvent<Request>) => { void handle(e.data); };
