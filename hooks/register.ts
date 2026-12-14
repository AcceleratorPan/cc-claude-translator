import type { Register } from 'claude-code'
import { registerTranslator } from './core/session-display'

export const register: Register = (on, rawOptions) => registerTranslator(on, rawOptions)
