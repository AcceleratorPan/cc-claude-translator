import type { Register } from 'claude-code'
import { registerTranslator } from './core/translator'

export const register: Register = (on, rawOptions) => registerTranslator(on, rawOptions)
