// Worker tests use host mocks, never the real host's CLI shim.
delete process.env.ORCA_USER_DATA_PATH

// Conversation lookup must never inspect the user's real profile directories.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
const isolatedHome = mkdtempSync(join(tmpdir(), 'supervisar-home-'))
process.env.HOME = isolatedHome
process.on('exit', () => rmSync(isolatedHome, { recursive: true, force: true }))
