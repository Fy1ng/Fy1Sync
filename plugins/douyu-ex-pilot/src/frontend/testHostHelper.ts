import type { PluginCallResult, PluginFrontendContext } from '../../../../packages/plugin-sdk'
import { apiClient } from '../../../../src/app/apiClient'
import { remember, useRemembered } from '../../../../src/app/remembered'
import { displayError, errorDetails } from '../../../../src/core/errorDetails'
import { ErrorDetailsButton, ErrorText, useErrorState } from '../../../../src/ui/ErrorDetails'
import { InlineConfirm, InlineConfirmButtons } from '../../../../src/studio/InlineConfirm'
import { Icon, Segmented, Switch, useSlidingIndicator } from '../../../../src/studio/kit'
import { ReadError } from '../../../../src/studio/ReadError'
import { useTaskActions } from '../../../../src/studio/douyu/taskActions'
import { LaneLine, TaskFormButtons, startsOnSubmit } from '../../../../src/studio/douyu/taskUi'
import { accountName, douyuLiveStore, roomTaskStartBlock, useDouyu } from '../../../../src/studio/douyu/useDouyu'
import { colorForIndex } from '../../../../server/danmaku/douyuProtocol'
import { isDouyuActivityKind } from '../../../../server/douyu/types'
import { readMessageSchedule } from '../../../../server/douyu/taskConfig'
import { composeMessage, LOCAL_MESSAGE_TEMPLATES, MessageCompositionError } from '../../../../src/core/messageComposition'
import {
  applyScrollOffsets,
  canAnimateElement,
  cancelSlotGhost,
  cloneVisualSubtree,
  EASE_EXIT,
  EASE_OUT,
  scheduleSlotGhost,
} from '../../../../src/studio/motion'
import { setActivePluginContext } from './hostBridge'

export const PILOT_PLUGIN_ID = 'fy1.douyu-ex-pilot'

/**
 * Installs a real `PluginFrontendContext` backed by Fy1Sync's shared UI kit and
 * forwarding `invoke` / `subscribe` through `window.streamSyncer`'s generic plugin tunnel.
 */
export function installTestPluginContext(): () => void {
  const ctx: PluginFrontendContext = {
    pluginId: PILOT_PLUGIN_ID,
    version: '0.1.0',
    generation: 1,
    invoke: <TResult = unknown>(method: string, args?: unknown): Promise<PluginCallResult<TResult>> =>
      apiClient.feature('pluginInvoke', { pluginId: PILOT_PLUGIN_ID, method, args }) as Promise<PluginCallResult<TResult>>,
    subscribe: (topic: string, listener: (data: unknown) => void) =>
      apiClient.subscribeFeatures((event) => {
        if (event.topic !== 'plugin-event' || !event.data || typeof event.data !== 'object') return
        const payload = event.data as { pluginId?: unknown; topic?: unknown; data?: unknown }
        if (payload.pluginId === PILOT_PLUGIN_ID && payload.topic === topic) {
          listener(payload.data)
        }
      }),
    slots: {
      registerSettingsSection: () => () => {},
      registerAccountSubTab: () => () => {},
      registerPlayerDockAction: () => () => {},
      registerChatHeaderAction: () => () => {},
      registerPlayerOverlay: () => () => {},
      registerFollowingProvider: () => () => {},
      registerGiftProvider: () => () => {},
      registerGiftExtension: () => () => {},
    },
    ui: {
      Icon,
      Segmented,
      Switch,
      ErrorText,
      ErrorDetailsButton,
      useErrorState,
      InlineConfirm,
      InlineConfirmButtons,
      ReadError,
      LaneLine,
      TaskFormButtons,
      startsOnSubmit,
      useSlidingIndicator,
      useRemembered,
      remember,
      useDouyu,
      douyuLive: {
        getSnapshot: douyuLiveStore.getSnapshot,
        subscribe: douyuLiveStore.subscribe,
        refresh: douyuLiveStore.refresh,
      },
      accountName,
      roomTaskStartBlock,
      colorForIndex,
      isDouyuActivityKind,
      readMessageSchedule,
      composeMessage,
      LOCAL_MESSAGE_TEMPLATES,
      isMessageTooLongError: (err: unknown) => err instanceof MessageCompositionError && err.code === 'too-long',
      useTaskActions,
      displayError,
      errorDetails,
      resolveDouyuRoom: (input: string) => apiClient.resolveDouyuRoom(input),
      loginDouyuYuba: (id: string) => apiClient.loginDouyuYubaAccount(id),
      douyuTasksApi: {
        create: (input: Parameters<typeof apiClient.createDouyuTask>[0]) => apiClient.createDouyuTask(input),
        start: (id: string) => apiClient.startDouyuTask(id),
        pause: (id: string) => apiClient.pauseDouyuTask(id),
        remove: (id: string) => apiClient.removeDouyuTask(id),
        setPolicy: (id: string, policy: Parameters<typeof apiClient.setDouyuTaskPolicy>[1]) => apiClient.setDouyuTaskPolicy(id, policy),
        retainRoom: (room: string, retain: boolean) => apiClient.retainDouyuTaskRoom(room, retain),
        openRoom: (id: string) => apiClient.openDouyuTaskRoom(id),
        getActivityOptions: () => apiClient.feature('getDouyuActivityOptions', undefined),
        setActivityOptions: (next: unknown) => apiClient.feature('setDouyuActivityOptions', next as never),
      },
      motion: {
        applyScrollOffsets,
        canAnimateElement,
        cancelSlotGhost,
        cloneVisualSubtree,
        EASE_EXIT,
        EASE_OUT,
        scheduleSlotGhost,
      },
    },
  }
  setActivePluginContext(ctx)
  return () => { setActivePluginContext(null) }
}
