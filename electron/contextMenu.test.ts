import { EventEmitter } from 'node:events'
import type {
  BaseWindow,
  ContextMenuParams,
  Menu,
  MenuItemConstructorOptions,
  PopupOptions,
  WebContents,
  WebFrameMain,
} from 'electron'
import { describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  BrowserWindow: { fromWebContents: vi.fn() },
  Menu: { buildFromTemplate: vi.fn() },
}))

import { buildContextMenuTemplate, installContextMenu, type ContextMenuActions } from './contextMenu'

interface MockFrame {
  detached: boolean
  url: string
}

function makeEditFlags(patch: Partial<ContextMenuParams['editFlags']> = {}): ContextMenuParams['editFlags'] {
  return {
    canUndo: false,
    canRedo: false,
    canCut: true,
    canCopy: true,
    canPaste: true,
    canDelete: false,
    canSelectAll: true,
    canEditRichly: false,
    ...patch,
  }
}

function makeParams(patch: Partial<ContextMenuParams> = {}, frame: MockFrame | null = { detached: false, url: 'app://app/' }): ContextMenuParams {
  return {
    x: 40,
    y: 60,
    frame: frame as unknown as WebFrameMain | null,
    linkURL: '',
    linkText: '',
    pageURL: 'app://app/',
    frameURL: frame?.url ?? '',
    srcURL: '',
    mediaType: 'none',
    hasImageContents: false,
    isEditable: true,
    selectionText: '',
    titleText: '',
    altText: '',
    suggestedFilename: '',
    selectionRect: { x: 0, y: 0, width: 0, height: 0 },
    selectionStartOffset: 0,
    referrerPolicy: { url: '', policy: 'default' },
    misspelledWord: '',
    dictionarySuggestions: [],
    frameCharset: 'utf-8',
    formControlType: 'input-text',
    spellcheckEnabled: false,
    menuSourceType: 'mouse',
    mediaFlags: {
      inError: false,
      isPaused: false,
      isMuted: false,
      hasAudio: false,
      isLooping: false,
      isControlsVisible: false,
      canToggleControls: false,
      canPrint: false,
      canSave: false,
      canShowPictureInPicture: false,
      isShowingPictureInPicture: false,
      canRotate: false,
      canLoop: false,
    },
    editFlags: makeEditFlags(),
    ...patch,
  }
}

function createHarness(options: {
  platform?: NodeJS.Platform
  explicitWindow?: boolean
  getViewOffset?: () => { x: number; y: number } | null
  isViewVisible?: () => boolean
} = {}) {
  const frame: MockFrame = { detached: false, url: 'app://app/' }
  let windowDestroyed = false
  let windowFocused = true
  let contentsDestroyed = false
  let contentsFocused = true
  let focusedFrame: MockFrame | null = frame

  const winEmitter = new EventEmitter()
  const win = Object.assign(winEmitter, {
    isDestroyed: () => windowDestroyed,
    isFocused: () => windowFocused,
  }) as unknown as BaseWindow & EventEmitter

  const emitter = new EventEmitter()
  const contents = Object.assign(emitter, {
    isDestroyed: () => contentsDestroyed,
    isFocused: () => contentsFocused,
    cut: vi.fn(),
    copy: vi.fn(),
    paste: vi.fn(),
    pasteAndMatchStyle: vi.fn(),
    selectAll: vi.fn(),
  }) as EventEmitter & {
    isDestroyed: () => boolean
    isFocused: () => boolean
    readonly focusedFrame: WebFrameMain | null
    cut: ReturnType<typeof vi.fn>
    copy: ReturnType<typeof vi.fn>
    paste: ReturnType<typeof vi.fn>
    pasteAndMatchStyle: ReturnType<typeof vi.fn>
    selectAll: ReturnType<typeof vi.fn>
  }
  Object.defineProperty(contents, 'focusedFrame', {
    configurable: true,
    get: () => focusedFrame as unknown as WebFrameMain | null,
  })

  const popups: Array<{
    template: MenuItemConstructorOptions[]
    popupOptions?: PopupOptions
    closePopup: ReturnType<typeof vi.fn>
  }> = []

  const buildMenu = vi.fn((template: MenuItemConstructorOptions[]) => {
    const closePopup = vi.fn()
    const record: { template: MenuItemConstructorOptions[]; popupOptions?: PopupOptions; closePopup: ReturnType<typeof vi.fn> } = {
      template,
      closePopup,
    }
    const menu: Pick<Menu, 'popup' | 'closePopup'> = {
      popup: vi.fn((popupOptions?: PopupOptions) => {
        record.popupOptions = popupOptions
        popups.push(record)
      }),
      closePopup,
    }
    return menu
  })

  const handle = installContextMenu(contents as unknown as WebContents, {
    ...(options.explicitWindow === false ? {} : { window: win }),
    ...(options.getViewOffset ? { getViewOffset: options.getViewOffset } : {}),
    ...(options.isViewVisible ? { isViewVisible: options.isViewVisible } : {}),
    platform: options.platform ?? 'win32',
    buildMenu,
    windowFromContents: () => win,
  })

  const emitContextMenu = (patch: Partial<ContextMenuParams> = {}, targetFrame: MockFrame | null = frame) => {
    contents.emit('context-menu', {}, makeParams(patch, targetFrame))
  }

  return {
    frame,
    win,
    contents,
    popups,
    buildMenu,
    handle,
    emitContextMenu,
    setWindowDestroyed: (value: boolean) => { windowDestroyed = value },
    setWindowFocused: (value: boolean) => { windowFocused = value },
    setContentsDestroyed: (value: boolean) => { contentsDestroyed = value },
    setContentsFocused: (value: boolean) => { contentsFocused = value },
    setFocusedFrame: (value: MockFrame | null) => { focusedFrame = value },
  }
}

describe('buildContextMenuTemplate', () => {
  const actions: ContextMenuActions = {
    cut: vi.fn(),
    copy: vi.fn(),
    paste: vi.fn(),
    pasteAndMatchStyle: vi.fn(),
    selectAll: vi.fn(),
  }

  it('builds Cut/Copy/Paste/Select All for editable controls with selected text', () => {
    const template = buildContextMenuTemplate(
      makeParams({ isEditable: true, selectionText: 'hello', editFlags: makeEditFlags() }),
      actions,
      'win32',
    )
    expect(template?.map(item => item.type === 'separator' ? '---' : `${item.label}:${item.enabled}`)).toEqual([
      '剪切:true',
      '复制:true',
      '粘贴:true',
      '---',
      '全选:true',
    ])
    expect(template?.[0]).toMatchObject({ accelerator: 'CommandOrControl+X', registerAccelerator: false })
  })

  it('builds Paste/Select All for editable controls without selection and disables Paste when editFlags.canPaste is false', () => {
    const template = buildContextMenuTemplate(
      makeParams({ isEditable: true, selectionText: '', editFlags: makeEditFlags({ canPaste: false }) }),
      actions,
      'win32',
    )
    expect(template?.map(item => item.type === 'separator' ? '---' : `${item.label}:${item.enabled}`)).toEqual([
      '粘贴:false',
      '---',
      '全选:true',
    ])
  })

  it('disables Cut and Copy on input-password controls while preserving Paste', () => {
    const template = buildContextMenuTemplate(
      makeParams({
        isEditable: true,
        selectionText: 'secret',
        formControlType: 'input-password',
        editFlags: makeEditFlags({ canCut: true, canCopy: true, canPaste: true }),
      }),
      actions,
      'win32',
    )
    expect(template?.map(item => item.type === 'separator' ? '---' : `${item.label}:${item.enabled}`)).toEqual([
      '剪切:false',
      '复制:false',
      '粘贴:true',
      '---',
      '全选:true',
    ])
  })

  it('routes Paste to pasteAndMatchStyle for rich-text editors and paste for plain text', () => {
    const richActions: ContextMenuActions = {
      cut: vi.fn(), copy: vi.fn(), paste: vi.fn(), pasteAndMatchStyle: vi.fn(), selectAll: vi.fn(),
    }
    const rich = buildContextMenuTemplate(
      makeParams({ isEditable: true, selectionText: '', editFlags: makeEditFlags({ canEditRichly: true }) }),
      richActions,
      'win32',
    )
    ;(rich?.[0]?.click as () => void)()
    expect(richActions.pasteAndMatchStyle).toHaveBeenCalledOnce()
    expect(richActions.paste).not.toHaveBeenCalled()

    const plainActions: ContextMenuActions = {
      cut: vi.fn(), copy: vi.fn(), paste: vi.fn(), pasteAndMatchStyle: vi.fn(), selectAll: vi.fn(),
    }
    const plain = buildContextMenuTemplate(
      makeParams({ isEditable: true, selectionText: '', editFlags: makeEditFlags({ canEditRichly: false }) }),
      plainActions,
      'win32',
    )
    ;(plain?.[0]?.click as () => void)()
    expect(plainActions.paste).toHaveBeenCalledOnce()
    expect(plainActions.pasteAndMatchStyle).not.toHaveBeenCalled()
  })

  it('shows only Copy for read-only selectable text and omits menu when unselected or non-copyable', () => {
    const copyOnly = buildContextMenuTemplate(
      makeParams({ isEditable: false, selectionText: '房间号 288016', editFlags: makeEditFlags({ canCopy: true }) }),
      actions,
      'win32',
    )
    expect(copyOnly?.map(item => `${item.label}:${item.enabled}`)).toEqual(['复制:true'])

    expect(buildContextMenuTemplate(makeParams({ isEditable: false, selectionText: '' }), actions, 'win32')).toBeNull()
    expect(buildContextMenuTemplate(
      makeParams({ isEditable: false, selectionText: 'blocked', editFlags: makeEditFlags({ canCopy: false }) }),
      actions,
      'win32',
    )).toBeNull()
    expect(buildContextMenuTemplate(
      makeParams({ isEditable: false, selectionText: 'secret', formControlType: 'input-password' }),
      actions,
      'win32',
    )).toBeNull()
  })

  it('omits accelerators and registerAccelerator on darwin', () => {
    const template = buildContextMenuTemplate(
      makeParams({ isEditable: false, selectionText: 'copy me' }),
      actions,
      'darwin',
    )
    expect(template?.[0]).toMatchObject({ label: '复制', enabled: true })
    expect(template?.[0]?.accelerator).toBeUndefined()
    expect(template?.[0]?.registerAccelerator).toBeUndefined()
  })
})

describe('installContextMenu', () => {
  it('pops up synchronously inside context-menu with no async gap', () => {
    const h = createHarness()
    h.emitContextMenu({ isEditable: true, selectionText: '', editFlags: makeEditFlags({ canPaste: true }) })
    expect(h.popups).toHaveLength(1)
    expect(h.popups[0]!.template[0]).toMatchObject({ label: '粘贴', enabled: true })

    h.emitContextMenu({ isEditable: true, selectionText: '', editFlags: makeEditFlags({ canPaste: false }) })
    expect(h.popups).toHaveLength(2)
    expect(h.popups[0]!.closePopup).toHaveBeenCalledOnce()
    expect(h.popups[1]!.template[0]).toMatchObject({ label: '粘贴', enabled: false })
  })

  it('suppresses devtools URLs, missing/detached/unfocused frames, hidden views, and destroyed explicit windows', () => {
    let visible = true
    const h = createHarness({ isViewVisible: () => visible })

    h.emitContextMenu({ pageURL: 'devtools://devtools/bundled/inspector.html', isEditable: true })
    h.emitContextMenu({ isEditable: true }, null)

    h.frame.detached = true
    h.emitContextMenu({ isEditable: true })
    h.frame.detached = false

    h.setFocusedFrame({ detached: false, url: 'https://other.example' })
    h.emitContextMenu({ isEditable: true })
    h.setFocusedFrame(h.frame)

    h.setWindowFocused(false)
    h.emitContextMenu({ isEditable: true })
    h.setWindowFocused(true)

    h.setContentsFocused(false)
    h.emitContextMenu({ isEditable: true })
    h.setContentsFocused(true)

    visible = false
    h.emitContextMenu({ isEditable: true })
    visible = true

    h.setWindowDestroyed(true)
    h.emitContextMenu({ isEditable: true })

    expect(h.popups).toHaveLength(0)
  })

  it('closes active menus on cross-document navigation and render-process-gone, but ignores same-document navigation', () => {
    const h = createHarness()
    h.emitContextMenu({ isEditable: true, selectionText: 'abc' })
    expect(h.popups).toHaveLength(1)

    // Same-document hash/history change keeps the popup alive.
    h.contents.emit('did-start-navigation', { isSameDocument: true, isMainFrame: true }, 'app://app/#hash', true, true)
    expect(h.popups[0]!.closePopup).not.toHaveBeenCalled()

    // Non-same-document subframe reload closes and invalidates the popup.
    const cutItem = h.popups[0]!.template.find(item => item.label === '剪切')
    h.contents.emit('did-start-navigation', { isSameDocument: false, isMainFrame: false }, 'https://sub.example', false, false)
    expect(h.popups[0]!.closePopup).toHaveBeenCalledOnce()
    ;(cutItem!.click as () => void)()
    expect(h.contents.cut).not.toHaveBeenCalled()

    // render-process-gone closes and invalidates too.
    h.emitContextMenu({ isEditable: true, selectionText: '' })
    expect(h.popups).toHaveLength(2)
    const pasteItem = h.popups[1]!.template.find(item => item.label === '粘贴')
    h.contents.emit('render-process-gone', {}, { reason: 'crashed' })
    expect(h.popups[1]!.closePopup).toHaveBeenCalledOnce()
    ;(pasteItem!.click as () => void)()
    expect(h.contents.paste).not.toHaveBeenCalled()
  })

  it('re-verifies focus, visibility, and source frame inside menu click handlers before executing commands', () => {
    let visible = true
    const h = createHarness({ isViewVisible: () => visible })
    h.emitContextMenu({ isEditable: true, selectionText: 'abc' })
    expect(h.popups).toHaveLength(1)

    const selectAllItem = h.popups[0]!.template.find(item => item.label === '全选')
    expect(selectAllItem).toBeDefined()

    h.setWindowFocused(false)
    ;(selectAllItem!.click as () => void)()
    expect(h.contents.selectAll).not.toHaveBeenCalled()
    h.setWindowFocused(true)

    h.setContentsFocused(false)
    ;(selectAllItem!.click as () => void)()
    expect(h.contents.selectAll).not.toHaveBeenCalled()
    h.setContentsFocused(true)

    visible = false
    ;(selectAllItem!.click as () => void)()
    expect(h.contents.selectAll).not.toHaveBeenCalled()
    visible = true

    h.frame.detached = true
    ;(selectAllItem!.click as () => void)()
    expect(h.contents.selectAll).not.toHaveBeenCalled()
    h.frame.detached = false

    ;(selectAllItem!.click as () => void)()
    expect(h.contents.selectAll).toHaveBeenCalledOnce()
  })

  it('positions mouse menus by cursor and offsets keyboard menus by view bounds, with platform-specific popup options', () => {
    const winHarness = createHarness({
      platform: 'win32',
      getViewOffset: () => ({ x: 120, y: -30 }),
    })

    winHarness.emitContextMenu({ isEditable: true, selectionText: '', menuSourceType: 'mouse', x: 50, y: 70 })
    expect(winHarness.popups[0]!.popupOptions).toMatchObject({
      window: winHarness.win,
      sourceType: 'mouse',
      frame: winHarness.frame,
    })
    expect(winHarness.popups[0]!.popupOptions?.x).toBeUndefined()
    expect(winHarness.popups[0]!.popupOptions?.y).toBeUndefined()

    winHarness.emitContextMenu({ isEditable: true, selectionText: '', menuSourceType: 'keyboard', x: 50, y: 70 })
    expect(winHarness.popups[1]!.popupOptions).toMatchObject({
      window: winHarness.win,
      sourceType: 'keyboard',
      frame: winHarness.frame,
      x: 170,
      y: 40,
    })

    const macHarness = createHarness({ platform: 'darwin' })
    macHarness.emitContextMenu({ isEditable: true, selectionText: '', menuSourceType: 'mouse' })
    expect(macHarness.popups[0]!.popupOptions?.sourceType).toBeUndefined()
    expect(macHarness.popups[0]!.popupOptions?.frame).toBeUndefined()
  })

  it('closes and invalidates active popups on mouseDown or owning window hide/minimize', () => {
    const h = createHarness()

    h.emitContextMenu({ isEditable: true, selectionText: '' })
    expect(h.popups).toHaveLength(1)
    const pasteItem = h.popups[0]!.template.find(item => item.label === '粘贴')
    h.contents.emit('before-mouse-event', {}, { type: 'mouseDown' })
    expect(h.popups[0]!.closePopup).toHaveBeenCalledOnce()
    ;(pasteItem!.click as () => void)()
    expect(h.contents.paste).not.toHaveBeenCalled()

    h.emitContextMenu({ isEditable: true, selectionText: '' })
    expect(h.popups).toHaveLength(2)
    const secondPaste = h.popups[1]!.template.find(item => item.label === '粘贴')
    h.win.emit('hide')
    expect(h.popups[1]!.closePopup).toHaveBeenCalledOnce()
    ;(secondPaste!.click as () => void)()
    expect(h.contents.paste).not.toHaveBeenCalled()

    h.emitContextMenu({ isEditable: true, selectionText: '' })
    expect(h.popups).toHaveLength(3)
    const thirdPaste = h.popups[2]!.template.find(item => item.label === '粘贴')
    h.win.emit('minimize')
    expect(h.popups[2]!.closePopup).toHaveBeenCalledOnce()
    ;(thirdPaste!.click as () => void)()
    expect(h.contents.paste).not.toHaveBeenCalled()
  })

  it('disposes idempotently, closes active popups, and removes every listener', () => {
    const h = createHarness()
    h.emitContextMenu({ isEditable: true, selectionText: '' })
    expect(h.popups).toHaveLength(1)
    h.popups[0]!.closePopup.mockImplementationOnce(() => { throw new Error('already closed') })

    expect(() => h.handle.dispose()).not.toThrow()
    expect(() => h.handle.dispose()).not.toThrow()
    expect(h.popups[0]!.closePopup).toHaveBeenCalledOnce()
    expect(h.contents.listenerCount('context-menu')).toBe(0)
    expect(h.contents.listenerCount('did-start-navigation')).toBe(0)
    expect(h.contents.listenerCount('render-process-gone')).toBe(0)
    expect(h.contents.listenerCount('before-mouse-event')).toBe(0)
    expect(h.contents.listenerCount('destroyed')).toBe(0)
    expect(h.win.listenerCount('hide')).toBe(0)
    expect(h.win.listenerCount('minimize')).toBe(0)
  })
})
