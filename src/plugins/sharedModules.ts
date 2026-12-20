/**
 * Exposes Fy1Sync's single React 19 & ReactDOM instances on a well-known global
 * registry so dynamically loaded external plugin frontend bundles share the exact
 * same React hook dispatcher with zero duplicate React copies.
 */

import * as React from 'react'
import * as ReactDOM from 'react-dom'
import * as ReactDOMClient from 'react-dom/client'
import * as JsxRuntime from 'react/jsx-runtime'

export interface Fy1SharedModulesRegistry {
  'react': typeof React
  'react-dom': typeof ReactDOM
  'react-dom/client': typeof ReactDOMClient
  'react/jsx-runtime': typeof JsxRuntime
  'react/jsx-dev-runtime': typeof JsxRuntime
}

const GLOBAL_KEY = '__FY1_SHARED_MODULES__'

export function installSharedPluginModules(): Fy1SharedModulesRegistry {
  const registry: Fy1SharedModulesRegistry = {
    'react': React,
    'react-dom': ReactDOM,
    'react-dom/client': ReactDOMClient,
    'react/jsx-runtime': JsxRuntime,
    'react/jsx-dev-runtime': JsxRuntime,
  }
  ;(globalThis as unknown as Record<string, unknown>)[GLOBAL_KEY] = registry
  return registry
}
