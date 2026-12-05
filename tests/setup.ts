import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// every test file gets its own database directory (vitest isolates modules per file)
process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), "hivemind-test-"));
