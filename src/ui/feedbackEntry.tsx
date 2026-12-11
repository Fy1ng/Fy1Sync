import { createContext, useContext } from 'react'
import type { FeedbackTrigger } from '../app/feedbackReport'

export type { FeedbackTrigger }

export type OpenFeedbackFn = (trigger?: FeedbackTrigger) => void

const FeedbackEntryContext = createContext<OpenFeedbackFn | null>(null)

export function FeedbackEntryProvider({
  onOpenFeedback,
  children,
}: {
  onOpenFeedback: OpenFeedbackFn | null
  children: React.ReactNode
}): React.ReactNode {
  return (
    <FeedbackEntryContext.Provider value={onOpenFeedback}>
      {children}
    </FeedbackEntryContext.Provider>
  )
}

export function useFeedbackEntry(): OpenFeedbackFn | null {
  return useContext(FeedbackEntryContext)
}
