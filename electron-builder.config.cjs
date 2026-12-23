/** Only a generated minimal application and verified tool resources enter the release. */
const path = require('node:path')
const hasMacSigningCertificate = [process.env.CSC_LINK, process.env.CSC_NAME, process.env.CSC_KEYCHAIN]
  .some(value => typeof value === 'string' && value.trim().length > 0)
const hasMacNotarization = hasMacSigningCertificate && [
  process.env.APPLE_ID,
  process.env.APPLE_API_KEY,
  process.env.APPLE_KEYCHAIN_PROFILE,
].some(value => typeof value === 'string' && value.trim().length > 0)

module.exports = {
  appId: 'cn.fy1ng.fy1sync',
  productName: 'Fy1Sync',
  electronVersion: '44.9.3',
  electronDist: 'node_modules/electron/dist',
  directories: { app: '.packaging/app', output: '.release', buildResources: 'packaging' },
  asar: true,
  asarUnpack: ['electron/network-runtime.cjs'],
  npmRebuild: false,
  files: [
    'package.json', 'electron/main.cjs', 'electron/preload.cjs', 'electron/login-card-preload.cjs', 'electron/network-runtime.cjs', 'electron/plugin-worker.cjs', 'electron/icon.png', 'client/index.html',
    'client/assets/**/*.js', 'client/assets/**/*.css', 'client/assets/**/*.wasm', 'client/assets/**/*.woff2', 'client/assets/live-action-span-*.bin',
    'plugins/manifest.json', 'plugins/*.fy',
    '!node_modules', '!node_modules/**/*',
  ],
  extraResources: [
    ...(process.platform === 'win32' ? [
      { from: '.packaging/native', to: 'native', filter: ['browser-credentials.exe', 'browser-credentials.json', 'licenses/**/*.txt', 'licenses/index.json'] },
      { from: 'packaging/fy-plugin.ico', to: 'icons/fy-plugin.ico' },
    ] : []),
    { from: '.packaging/team-logos', to: 'team-logos', filter: ['manifest.json', 'events/logos/*.png', 'events/logos/*.jpg', 'events/logos/*.webp'] },
    { from: '.packaging/tools', to: 'tools', filter: ['**/*', '!**/*.map', '!**/test/**', '!**/tests/**', '!**/.cache/**', '!**/*.tsbuildinfo'] },
  ],
  copyright: 'Copyright (C) 2026 Fy1ng',
  // Empty metadata clears Electron's upstream company field without inventing an owner/publisher.
  extraMetadata: { author: { name: '' } },
  // OS and installer icons use the supplied artwork; the in-app title-bar mark stays unchanged.
  win: { target: [{ target: 'nsis', arch: ['x64'] }, { target: 'zip', arch: ['x64'] }], signExecutable: false, icon: 'packaging/icon.ico' },
  mac: {
    minimumSystemVersion: require('./packaging/tools-mac-lock.json').minimumSystemVersion,
    target: ['dmg', 'zip'],
    artifactName: 'Fy1Sync-${version}-mac-${arch}.${ext}',
    icon: 'packaging/icon-source.png', category: 'public.app-category.entertainment',
    fileAssociations: [
      {
        ext: 'fy',
        name: 'Fy1Sync 插件包',
        description: 'Fy1Sync 插件包',
        icon: 'packaging/fy.icns',
        mimeType: 'application/x-fy1sync-plugin',
        role: 'Editor',
      },
    ],
    extendInfo: {
      NSLocalNetworkUsageDescription: 'Fy1Sync 需要访问局域网以发现并向同一局域网内的电视/DLNA 播放设备投屏。',
    },
    // Fall back to offline ad-hoc bundle signing so modified Electron bundles never keep a broken seal,
    // while preserving normal Developer ID + Hardened Runtime signing when CSC_* credentials are supplied.
    ...(hasMacSigningCertificate ? { hardenedRuntime: true } : { identity: '-', hardenedRuntime: false, timestamp: 'none' }),
    // Resources are sealed into CodeResources when signing Fy1Sync.app; sign nested yt-dlp and FFmpeg Mach-O
    // binaries when a real certificate is configured (required for Apple notarization), while skipping
    // per-file extended-attribute signatures on static assets and preserving ad-hoc tool hashes otherwise.
    signIgnore: [hasMacSigningCertificate ? '\\.app/Contents/Resources/(?!tools/(?:yt-dlp$|ffmpeg/))' : '\\.app/Contents/Resources/'],
    // Keep Electron/Chromium license files under Contents/Resources/ rather than Contents/,
    // because macOS codesign rejects loose non-code files placed directly inside Contents/.
    extraResources: [
      { from: 'node_modules/electron/dist/LICENSE', to: 'LICENSE.electron.txt' },
      { from: 'node_modules/electron/dist/LICENSES.chromium.html', to: 'LICENSES.chromium.html' },
    ],
  },
  dmg: {
    ...(hasMacNotarization ? {} : { background: 'packaging/dmg-background.png' }),
    contents: [
      { x: 140, y: 110, type: 'file', name: 'Fy1Sync.app' },
      { x: 400, y: 110, type: 'link', path: '/Applications' },
    ],
  },
  linux: {
    target: ['deb', 'AppImage', 'tar.gz'],
    // Keep one CPU label across targets; builder maps ${arch} to amd64/x86_64 for DEB/AppImage.
    artifactName: 'Fy1Sync-${version}-linux-' + process.arch + '.${ext}',
    executableName: 'fy1sync', icon: 'packaging/icon-source.png', category: 'AudioVideo',
    fileAssociations: [
      {
        ext: 'fy',
        name: 'Fy1Sync 插件包',
        description: 'Fy1Sync 插件包',
        icon: 'packaging/fy-plugin-source.png',
        mimeType: 'application/x-fy1sync-plugin',
      },
    ],
    maintainer: 'Fy1ng <dev@fy1ng.com>',
    synopsis: '电竞双路视频对齐播放器',
    description: '同步观看电竞赛事视频, 解说和弹幕.',
  },
  deb: {
    depends: ['libgtk-3-0', 'libnotify4', 'libnss3', 'libxss1', 'libxtst6', 'xdg-utils', 'libatspi2.0-0', 'libuuid1', 'libsecret-1-0', 'libgbm1', 'libasound2', 'libgnutls30', 'ca-certificates'],
    // Install custom hicolor MIME icon and override electron-builder's hardcoded x-office-document icon
    // so GNOME/KDE file managers display Fy1Sync's dedicated .fy plugin icon.
    fpm: [
      `${path.join(__dirname, 'packaging', 'fy-plugin-512.png')}=/usr/share/icons/hicolor/512x512/mimetypes/application-x-fy1sync-plugin.png`,
      `${path.join(__dirname, 'packaging', 'fy-mime.xml')}=/usr/share/mime/packages/z-fy1sync-plugin.xml`,
    ],
  },
  nsis: {
    artifactName: 'Fy1Sync-${version}-win-x64-nsis.${ext}',
    oneClick: false, perMachine: false, allowElevation: false,
    allowToChangeInstallationDirectory: true, runAfterFinish: false,
    include: 'packaging/installer.nsh', packElevateHelper: false,
    installerIcon: 'packaging/icon.ico', uninstallerIcon: 'packaging/icon.ico',
    // Chinese only, so the finish page's own label (desktop shortcut) reads as written.
    installerLanguages: ['zh_CN'], multiLanguageInstaller: false,
    // Start menu always; the desktop shortcut is asked on the finish page.
    createDesktopShortcut: false, createStartMenuShortcut: true, shortcutName: 'Fy1Sync',
    deleteAppDataOnUninstall: false,
  },
  artifactName: 'Fy1Sync-${version}-win-x64-portable.${ext}',
  compression: 'normal',
  publish: null,
}
