// Contract tests that predate upload scanning model an account that does not require it.
// Answering the policy lookup here keeps each test's own request sequence exact.
import { MediaRuntime as BaseMediaRuntime } from "../../dist/index.js";

export * from "../../dist/index.js";

export class MediaRuntime extends BaseMediaRuntime {
  constructor(options = {}) {
    const fetch = options.fetch;
    super(fetch ? {
      ...options,
      fetch: async (url, init = {}) => String(url).includes("/uploads/policy")
        ? Response.json({ scan_required: false, max_bytes: null, input_prefix: "db-accounts/acc_test/uploads/" })
        : fetch(url, init),
    } : options);
  }
}
