import { anonymizationErrorCode } from "./anonymization-errors";
import config from "../config";
import { parentPort } from "worker_threads";
import { ContentAnonimizer } from "./anonymize-utils";

// Anonymizes the form's preview snippets off the API's main thread. A term
// that backtracks only stalls this worker; the pool terminates it on its
// deadline. Only outputs or a fixed error code cross the boundary.
parentPort!.on("message", ({ id, contents, options, context }: {
  id: number; contents: string[]; options: ConstructorParameters<typeof ContentAnonimizer>[0];
  context: { mask: string; hostname: string };
}) => {
  try {
    config.ANONYMIZATION_MASK = context.mask;
    config.APP_HOSTNAME = context.hostname;
    const outputs = contents.map(content => new ContentAnonimizer(options).anonymize(content));
    parentPort!.postMessage({ id, outputs });
  } catch (error) {
    parentPort!.postMessage({ id, error: anonymizationErrorCode(error) });
  }
});
// Startup (module loading) does not count against a preview's deadline.
parentPort!.postMessage({ ready: true });
