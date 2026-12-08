import type { Command, LocalScriptExecutor, ScriptMetadata } from './script-loader'
import type { BundledScript, ScriptName } from './scripts'
import { ScriptLoader, ScriptLoaderError } from './script-loader'
import { BUNDLED_SCRIPTS } from './scripts'

export { BUNDLED_SCRIPTS, ScriptLoader, ScriptLoaderError }
export type { BundledScript, Command, LocalScriptExecutor, ScriptMetadata, ScriptName }

const scriptLoader: ScriptLoader = new ScriptLoader()

export { scriptLoader }
