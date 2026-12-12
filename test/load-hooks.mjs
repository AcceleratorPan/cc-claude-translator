import { registerHooks } from 'node:module'

// Claude resolves extensionless TypeScript imports in the hook sandbox.
registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.endsWith('.ts') && specifier.startsWith('.')) specifier += '.ts'
    return next(specifier, context)
  },
})
