/**
 * Shared motion grammar for Elysia Studio: "taut-thread poise, feather-fall settle".
 *
 * Every spring is critically damped (no rubbery overshoot) so controls respond with unhurried
 * aristocratic poise and come to rest silently. Components must take curves from here instead
 * of inlining their own numbers, and fall back to {@link INSTANT_TRANSITION} under reduced motion.
 */

import type { Transition, Variants } from 'motion/react'
import { flushSync } from 'react-dom'

type CubicBezier = [number, number, number, number]

const REDUCED_MOTION_QUERY = '(prefers-reduced-motion: reduce)'
const FEATHER_SETTLE_SECONDS = 0.28
const PAGE_TRANSITION_SECONDS = 0.22
const PAGE_EXIT_SECONDS = 0.1
const PAGE_TRANSITION_TRAVEL_PX = 6
const VEIL_EXIT_SECONDS = 0.15
const LABEL_FADE_SECONDS = 0.16
const TAB_PANE_TRAVEL_PX = 6
const TAB_PANE_EXIT_TRAVEL_PX = -3
const LIST_ITEM_TRAVEL_PX = 8
const LIST_ITEM_EXIT_TRAVEL_PX = -4
const LIST_STAGGER_SECONDS = 0.045
const MODAL_TRAVEL_PX = 8
const MODAL_EXIT_TRAVEL_PX = 4
const MODAL_ENTER_SCALE = 0.984
const MODAL_EXIT_SCALE = 0.988
const MODAL_ENTER_BLUR = 'blur(6px)'
const MODAL_SETTLED_BLUR = 'blur(0px)'
const MODAL_EXIT_BLUR = 'blur(4px)'
const SLIDE_OVER_HIDDEN_X = '100%'
const SLIDE_OVER_HIDDEN_OPACITY = 0.6
const TOAST_TRAVEL_PX = 12
const TOAST_EXIT_TRAVEL_PX = 24

/** Long silken deceleration used for arrivals (pages, panes, cards). */
export const EASE_LUNAR_OUT: CubicBezier = [0.22, 1, 0.36, 1]
/** Snappier deceleration used for hover washes and small state flips. */
export const EASE_TAUT_OUT: CubicBezier = [0.16, 1, 0.3, 1]
/** Accelerating curve used only for exits so surfaces dissolve rather than drift. */
export const EASE_VEIL_IN: CubicBezier = [0.32, 0, 0.67, 0]

/** Frictionless glide for shared-layout indicators (nav veil, tab underline, segment key). */
export const SPRING_GOSSAMER_GLIDE: Transition = {
  type: 'spring',
  stiffness: 330,
  damping: 35,
  mass: 0.85,
}

/** Tactile spring for switch thumbs and slider detents. */
export const SPRING_SWITCH_THUMB: Transition = {
  type: 'spring',
  stiffness: 460,
  damping: 34,
  mass: 0.65,
}

/** Wing-unfold spring for width/offset changes (sidebar rail, drawers, banners). */
export const SPRING_WING_UNFOLD: Transition = {
  type: 'spring',
  stiffness: 275,
  damping: 32,
  mass: 0.92,
}

/** Veil spring for modal panels materialising out of lunar mist. */
export const SPRING_VEIL_MODAL: Transition = {
  type: 'spring',
  stiffness: 380,
  damping: 36,
  mass: 0.8,
}

/** Feather-fall tween for page/pane cross-dissolves and list item arrival. */
export const TRANSITION_FEATHER_SETTLE: Transition = {
  duration: FEATHER_SETTLE_SECONDS,
  ease: EASE_LUNAR_OUT,
}

/** Quick label cross-fade used while the sidebar rail changes width. */
export const TRANSITION_LABEL_FADE: Transition = {
  duration: LABEL_FADE_SECONDS,
  ease: EASE_TAUT_OUT,
}

/** Zero-duration transition applied when the operator prefers reduced motion. */
export const INSTANT_TRANSITION: Transition = { duration: 0 }

/** Quick accelerating exit transition used when drawers, panes, and overlays dissolve. */
export const VEIL_EXIT_TRANSITION: Transition = { duration: VEIL_EXIT_SECONDS, ease: EASE_VEIL_IN }

/** Route-level arrival for top-level pages and plugin workbenches. */
export const PAGE_TRANSITION_VARIANTS: Variants = {
  hidden: { opacity: 0, y: PAGE_TRANSITION_TRAVEL_PX },
  visible: {
    opacity: 1,
    y: 0,
    transition: { duration: PAGE_TRANSITION_SECONDS, ease: EASE_LUNAR_OUT },
  },
  exit: {
    opacity: 0,
    transition: { duration: PAGE_EXIT_SECONDS, ease: EASE_VEIL_IN },
  },
}

/** Pane swap inside tab strips and wizard stages. */
export const TAB_PANE_VARIANTS: Variants = {
  hidden: { opacity: 0, y: TAB_PANE_TRAVEL_PX },
  visible: { opacity: 1, y: 0, transition: TRANSITION_FEATHER_SETTLE },
  exit: { opacity: 0, y: TAB_PANE_EXIT_TRAVEL_PX, transition: VEIL_EXIT_TRANSITION },
}

/** Container orchestrating gentle sequential entrance for card/row lists. */
export const STAGGER_LIST_VARIANTS: Variants = {
  hidden: {},
  visible: {
    transition: {
      staggerChildren: LIST_STAGGER_SECONDS,
    },
  },
}

/** Individual card or row entering within a {@link STAGGER_LIST_VARIANTS} container. */
export const LIST_ITEM_VARIANTS: Variants = {
  hidden: { opacity: 0, y: LIST_ITEM_TRAVEL_PX },
  visible: { opacity: 1, y: 0, transition: TRANSITION_FEATHER_SETTLE },
  exit: { opacity: 0, y: LIST_ITEM_EXIT_TRAVEL_PX, transition: VEIL_EXIT_TRANSITION },
}

/** Dimmed backdrop behind modals and slide-overs. */
export const MODAL_BACKDROP_VARIANTS: Variants = {
  hidden: { opacity: 0, transition: VEIL_EXIT_TRANSITION },
  visible: { opacity: 1, transition: TRANSITION_FEATHER_SETTLE },
}

/** Centered modal panel: rises a few pixels out of a soft blur. */
export const MODAL_PANEL_VARIANTS: Variants = {
  hidden: { opacity: 0, scale: MODAL_ENTER_SCALE, y: MODAL_TRAVEL_PX, filter: MODAL_ENTER_BLUR },
  visible: {
    opacity: 1,
    scale: 1,
    y: 0,
    filter: MODAL_SETTLED_BLUR,
    transition: SPRING_VEIL_MODAL,
  },
  exit: {
    opacity: 0,
    scale: MODAL_EXIT_SCALE,
    y: MODAL_EXIT_TRAVEL_PX,
    filter: MODAL_EXIT_BLUR,
    transition: VEIL_EXIT_TRANSITION,
  },
}

/** Right-edge slide-over drawer. */
export const SLIDE_OVER_VARIANTS: Variants = {
  hidden: {
    x: SLIDE_OVER_HIDDEN_X,
    opacity: SLIDE_OVER_HIDDEN_OPACITY,
    transition: VEIL_EXIT_TRANSITION,
  },
  visible: { x: 0, opacity: 1, transition: SPRING_WING_UNFOLD },
}

/** Toast arrival from the bottom-right corner. */
export const TOAST_VARIANTS: Variants = {
  hidden: { opacity: 0, y: TOAST_TRAVEL_PX, scale: MODAL_ENTER_SCALE },
  visible: { opacity: 1, y: 0, scale: 1, transition: SPRING_VEIL_MODAL },
  exit: { opacity: 0, x: TOAST_EXIT_TRAVEL_PX, transition: VEIL_EXIT_TRANSITION },
}

/**
 * Resolve the transition to use for a component honouring the reduced-motion preference.
 *
 * @param isReducedMotion - Value returned by `useReducedMotion()`.
 * @param transition - Preferred transition when motion is allowed.
 * @returns `transition`, or {@link INSTANT_TRANSITION} when motion should be suppressed.
 */
export function pickTransition(
  isReducedMotion: boolean | null,
  transition: Transition,
): Transition {
  return isReducedMotion === true ? INSTANT_TRANSITION : transition
}

type ViewTransitionDocument = Document & {
  startViewTransition?: (update: () => void) => unknown
}

/**
 * Apply a theme change wrapped in a native View Transition so day and night cross-dissolve.
 * Falls back to an immediate update when the API is missing or motion is reduced.
 *
 * @param applyTheme - Synchronous state update that flips `data-theme`.
 */
export function runThemeViewTransition(applyTheme: () => void): void {
  const viewTransitionDocument = document as ViewTransitionDocument
  const startViewTransition = viewTransitionDocument.startViewTransition?.bind(document)
  if (startViewTransition === undefined || window.matchMedia(REDUCED_MOTION_QUERY).matches) {
    applyTheme()
    return
  }
  startViewTransition(() => flushSync(applyTheme))
}
