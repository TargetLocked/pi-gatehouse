import { completeSimple } from "@earendil-works/pi-ai/compat";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { createGatehouse } from "./extension";
import type { CompleteFn } from "./reviewer/review";

/** Permission rules, auto review and a sandbox for Pi. */
export default function gatehouse(pi: ExtensionAPI): void {
  createGatehouse(pi, { complete: completeSimple as CompleteFn });
}
