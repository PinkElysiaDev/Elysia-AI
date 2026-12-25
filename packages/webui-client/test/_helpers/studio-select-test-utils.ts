import { fireEvent } from '@testing-library/react'
import { STUDIO_PORTAL_MENU_SELECTOR } from '../../src/components/ui/StudioOverlay.tsx'

const ARIA_EXPANDED_ATTR = 'aria-expanded'
const ARIA_CONTROLS_ATTR = 'aria-controls'
const OPTION_VALUE_ATTR = 'data-value'
const OPTION_ROLE_SELECTOR = '[role="option"]'

/** Option descriptor extracted from an opened {@link StudioSelect} popover. */
export interface StudioSelectTestOption {
  readonly value: string
  readonly label: string
}

function queryListboxOptions(listbox: HTMLElement): readonly HTMLElement[] {
  return Array.from(listbox.querySelectorAll<HTMLElement>(OPTION_ROLE_SELECTOR))
}

function ensureMenuListbox(trigger: HTMLElement): HTMLElement {
  if (trigger.getAttribute(ARIA_EXPANDED_ATTR) !== 'true') {
    fireEvent.click(trigger)
  }
  const controlsId = trigger.getAttribute(ARIA_CONTROLS_ATTR)
  const controlledListbox = controlsId !== null ? document.getElementById(controlsId) : null
  if (controlledListbox !== null) return controlledListbox

  const portalMenu = document.querySelector<HTMLElement>(STUDIO_PORTAL_MENU_SELECTOR)
  if (portalMenu === null) {
    throw new Error('StudioSelect portal menu did not open after clicking trigger')
  }
  return portalMenu
}

/**
 * Open a {@link StudioSelect} combobox trigger and click the option whose `data-value` matches `value`.
 *
 * @param trigger - Combobox `<button role="combobox">` element.
 * @param value - Expected `data-value` attribute of the target option.
 */
export function selectStudioOption(trigger: HTMLElement, value: string): void {
  const listbox = ensureMenuListbox(trigger)
  const options = queryListboxOptions(listbox)
  const matchedOption = options.find((option) => option.getAttribute(OPTION_VALUE_ATTR) === value)
  if (matchedOption === undefined) {
    const availableValues = options
      .map((option) => option.getAttribute(OPTION_VALUE_ATTR))
      .join(', ')
    throw new Error(
      `StudioSelect option "${value}" not found. Available values: [${availableValues}]`,
    )
  }
  fireEvent.click(matchedOption)
}

/**
 * Open a {@link StudioSelect} combobox trigger, read all rendered options, and close the menu via Escape.
 *
 * @param trigger - Combobox `<button role="combobox">` element.
 * @returns Array of option `{ value, label }` entries in display order.
 */
export function readStudioSelectOptions(trigger: HTMLElement): StudioSelectTestOption[] {
  const isInitiallyClosed = trigger.getAttribute(ARIA_EXPANDED_ATTR) !== 'true'
  const listbox = ensureMenuListbox(trigger)
  const options = queryListboxOptions(listbox).map((option) => ({
    value: option.getAttribute(OPTION_VALUE_ATTR) ?? '',
    label: option.textContent ?? '',
  }))
  if (isInitiallyClosed) {
    fireEvent.keyDown(trigger, { key: 'Escape' })
  }
  return options
}
