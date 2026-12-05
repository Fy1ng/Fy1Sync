import {
  BrowserWindow,
  Menu,
  type BaseWindow,
  type BrowserWindow as ElectronBrowserWindow,
  type ContextMenuParams,
  type Event,
  type MenuItemConstructorOptions,
  type MouseInputEvent,
  type PopupOptions,
  type WebContents,
  type WebContentsDidStartNavigationEventParams,
} from 'electron'

export interface ContextMenuHandle {
  dispose(): void
  closePopup(): void
}

export interface ContextMenuInstallOptions {
  /** Explicit owning window. When provided and destroyed, menus are cancelled rather than falling back. */
  window?: BaseWindow
  /** Offset of a child WebContentsView in owning-window content coordinates, used for non-mouse popups. */
  getViewOffset?: () => { x: number; y: number } | null
  /** Visibility check for child WebContentsView surfaces that can stay alive while hidden. */
  isViewVisible?: () => boolean
  platform?: NodeJS.Platform
  buildMenu?: (template: MenuItemConstructorOptions[]) => Pick<Menu, 'popup' | 'closePopup'>
  windowFromContents?: (contents: WebContents) => BaseWindow | null
}

export type ContextMenuInstaller = (
  contents: WebContents,
  options: {
    window: ElectronBrowserWindow
    getViewOffset?: () => { x: number; y: number } | null
    isViewVisible?: () => boolean
  },
) => ContextMenuHandle

export interface ContextMenuActions {
  cut(): void
  copy(): void
  paste(): void
  pasteAndMatchStyle(): void
  selectAll(): void
}

export type ContextMenuTemplateParams = Pick<
  ContextMenuParams,
  'isEditable' | 'selectionText' | 'editFlags' | 'formControlType'
>

/**
 * Build a native context menu template for editable inputs and selectable read-only text.
 * Electron populates `editFlags.canPaste` in C++ from Blink's `kCanPaste` and OS clipboard
 * availability (`!availableTypes.empty()`) before emitting `context-menu`, so popup stays
 * synchronous with zero pre-popup async window and zero main-process clipboard text reads.
 */
export function buildContextMenuTemplate(
  params: ContextMenuTemplateParams,
  actions: ContextMenuActions,
  platform: NodeJS.Platform = process.platform,
): MenuItemConstructorOptions[] | null {
  const isPassword = params.formControlType === 'input-password'
  const canCut = !isPassword && params.editFlags.canCut
  const canCopy = !isPassword && params.editFlags.canCopy
  const canPaste = params.editFlags.canPaste
  const canSelectAll = params.editFlags.canSelectAll
  const pasteAction = params.editFlags.canEditRichly ? actions.pasteAndMatchStyle : actions.paste

  const makeItem = (
    label: string,
    accelerator: string,
    enabled: boolean,
    click: () => void,
  ): MenuItemConstructorOptions => (
    platform === 'darwin'
      ? { label, enabled, click }
      : { label, accelerator, registerAccelerator: false, enabled, click }
  )

  if (params.isEditable) {
    if (params.selectionText.length > 0) {
      return [
        makeItem('剪切', 'CommandOrControl+X', canCut, actions.cut),
        makeItem('复制', 'CommandOrControl+C', canCopy, actions.copy),
        makeItem('粘贴', 'CommandOrControl+V', canPaste, pasteAction),
        { type: 'separator' },
        makeItem('全选', 'CommandOrControl+A', canSelectAll, actions.selectAll),
      ]
    }
    return [
      makeItem('粘贴', 'CommandOrControl+V', canPaste, pasteAction),
      { type: 'separator' },
      makeItem('全选', 'CommandOrControl+A', canSelectAll, actions.selectAll),
    ]
  }

  if (params.selectionText.length > 0 && canCopy) {
    return [makeItem('复制', 'CommandOrControl+C', true, actions.copy)]
  }

  return null
}

/**
 * Attach a synchronous native context menu handler to a single WebContents.
 * Runs synchronously inside `context-menu` (before Electron's `NotifyContextMenuClosed`)
 * and never reads clipboard text contents or exposes clipboard read permission to renderers.
 */
export function installContextMenu(
  contents: WebContents,
  options: ContextMenuInstallOptions = {},
): ContextMenuHandle {
  const hasExplicitWindow = Object.prototype.hasOwnProperty.call(options, 'window')
  const platform = options.platform ?? process.platform
  const buildMenu = options.buildMenu ?? (template => Menu.buildFromTemplate(template))
  const windowFromContents = options.windowFromContents ?? (target => BrowserWindow.fromWebContents(target))

  let disposed = false
  let requestSeq = 0
  let activeMenu: Pick<Menu, 'popup' | 'closePopup'> | null = null
  let activeWindow: BaseWindow | undefined
  let watchedWindow: BaseWindow | null = null

  const closeActiveMenu = (): void => {
    const menu = activeMenu
    const win = activeWindow
    activeMenu = null
    activeWindow = undefined
    if (!menu) return
    try {
      menu.closePopup(win && !win.isDestroyed() ? win : undefined)
    } catch {
      /* Ignore popup close errors during teardown. */
    }
  }

  const invalidate = (): void => {
    requestSeq += 1
    closeActiveMenu()
  }

  const onWindowHidden = (): void => {
    invalidate()
  }

  const unwatchWindow = (): void => {
    const win = watchedWindow
    watchedWindow = null
    if (!win) return
    try {
      if (typeof win.removeListener === 'function') {
        win.removeListener('hide', onWindowHidden)
        win.removeListener('minimize', onWindowHidden)
      }
    } catch {
      /* Ignore listener removal errors when window is already destroyed. */
    }
  }

  const watchWindow = (win: BaseWindow | undefined | null): void => {
    if (!win || win === watchedWindow) return
    unwatchWindow()
    if (win.isDestroyed() || typeof win.on !== 'function') return
    watchedWindow = win
    win.on('hide', onWindowHidden)
    win.on('minimize', onWindowHidden)
  }

  const onDidStartNavigation = (
    details: Event<WebContentsDidStartNavigationEventParams>,
    _url?: string,
    isInPlace?: boolean,
  ): void => {
    const sameDocument = typeof details?.isSameDocument === 'boolean'
      ? details.isSameDocument
      : Boolean(isInPlace)
    if (!sameDocument) invalidate()
  }

  const onRenderProcessGone = (): void => {
    invalidate()
  }

  const onBeforeMouseEvent = (_event: Event, mouse: MouseInputEvent): void => {
    if (activeMenu !== null && mouse.type === 'mouseDown') invalidate()
  }

  const onDestroyed = (): void => {
    dispose()
  }

  const onContextMenu = (_event: Event, params: ContextMenuParams): void => {
    if (disposed || contents.isDestroyed()) return
    if (typeof params.pageURL === 'string' && params.pageURL.startsWith('devtools://')) return

    const sourceFrame = params.frame
    if (!sourceFrame) return

    const targetWindow = hasExplicitWindow ? options.window : windowFromContents(contents)
    if (!targetWindow || targetWindow.isDestroyed()) return
    watchWindow(targetWindow)

    const seq = ++requestSeq
    closeActiveMenu()

    const isTargetActive = (): boolean => {
      if (disposed || seq !== requestSeq) return false
      if (contents.isDestroyed() || targetWindow.isDestroyed()) return false
      if (!targetWindow.isFocused() || !contents.isFocused()) return false
      if (options.isViewVisible && !options.isViewVisible()) return false
      try {
        if (sourceFrame.detached || contents.focusedFrame !== sourceFrame) return false
      } catch {
        return false
      }
      return true
    }

    if (!isTargetActive()) return

    const run = (action: () => void): void => {
      if (!isTargetActive()) return
      try {
        action()
      } catch {
        /* Ignore if the target renderer exited concurrently. */
      }
    }

    const template = buildContextMenuTemplate(
      params,
      {
        cut: () => run(() => contents.cut()),
        copy: () => run(() => contents.copy()),
        paste: () => run(() => contents.paste()),
        pasteAndMatchStyle: () => run(() => contents.pasteAndMatchStyle()),
        selectAll: () => run(() => contents.selectAll()),
      },
      platform,
    )
    if (!template) return

    const popupOptions: PopupOptions = {
      window: targetWindow,
      callback: () => {
        if (activeMenu === menu) {
          activeMenu = null
          activeWindow = undefined
        }
      },
    }
    if (platform !== 'darwin') {
      popupOptions.sourceType = params.menuSourceType
      popupOptions.frame = sourceFrame
    }
    if (params.menuSourceType !== 'mouse') {
      const offset = options.getViewOffset ? options.getViewOffset() : { x: 0, y: 0 }
      if (!offset) return
      popupOptions.x = Math.round(offset.x + params.x)
      popupOptions.y = Math.round(offset.y + params.y)
    }

    const menu = buildMenu(template)
    activeMenu = menu
    activeWindow = targetWindow
    menu.popup(popupOptions)
  }

  if (hasExplicitWindow) watchWindow(options.window)

  contents.on('context-menu', onContextMenu)
  contents.on('did-start-navigation', onDidStartNavigation)
  contents.on('render-process-gone', onRenderProcessGone)
  contents.on('before-mouse-event', onBeforeMouseEvent)
  contents.once('destroyed', onDestroyed)

  const dispose = (): void => {
    if (disposed) return
    disposed = true
    invalidate()
    unwatchWindow()
    try {
      contents.removeListener('context-menu', onContextMenu)
      contents.removeListener('did-start-navigation', onDidStartNavigation)
      contents.removeListener('render-process-gone', onRenderProcessGone)
      contents.removeListener('before-mouse-event', onBeforeMouseEvent)
      contents.removeListener('destroyed', onDestroyed)
    } catch {
      /* Ignore listener removal errors when WebContents is already torn down. */
    }
  }

  return {
    dispose,
    closePopup: invalidate,
  }
}
