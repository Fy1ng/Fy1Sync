/** Windows x64 A/B core layout: minimal immutable outer bootstrapper ASAR + versioned core slot A. */
const base = require('./electron-builder.config.cjs')

module.exports = {
  ...base,
  directories: { ...base.directories, app: '.packaging/bootstrap-app' },
  asar: true,
  asarUnpack: [],
  files: ['package.json', 'bootstrap.cjs', '!node_modules', '!node_modules/**/*'],
  extraResources: [
    { from: '.packaging/core', to: 'core', filter: ['state.json', 'a/slot.json', 'a/app.asar', 'a/network-runtime.cjs'] },
    ...base.extraResources,
  ],
}
