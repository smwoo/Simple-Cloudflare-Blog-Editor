import type { ContextMenuParams, MenuItemConstructorOptions } from 'electron'

/** Suggestions come best first; past a handful they are noise. */
const MAX_SUGGESTIONS = 6

interface SpellingActions {
  replace(word: string): void
  learn(word: string): void
}

/**
 * The right-click menu. Chromium underlines misspelled words by itself, but
 * Electron ships no menu to fix them with. Returns an empty list when there is
 * nothing useful to offer, in which case no menu should open.
 */
export function contextMenuTemplate(
  params: Pick<
    ContextMenuParams,
    'misspelledWord' | 'dictionarySuggestions' | 'isEditable' | 'selectionText' | 'editFlags'
  >,
  actions: SpellingActions,
): MenuItemConstructorOptions[] {
  const { misspelledWord, dictionarySuggestions, isEditable, selectionText, editFlags } = params
  const items: MenuItemConstructorOptions[] = []

  if (isEditable && misspelledWord) {
    for (const word of dictionarySuggestions.slice(0, MAX_SUGGESTIONS)) {
      items.push({ label: word, click: () => actions.replace(word) })
    }
    if (!dictionarySuggestions.length) items.push({ label: 'No suggestions', enabled: false })
    items.push(
      { type: 'separator' },
      { label: 'Add to dictionary', click: () => actions.learn(misspelledWord) },
      { type: 'separator' },
    )
  }

  if (isEditable) {
    items.push(
      { role: 'cut', enabled: editFlags.canCut },
      { role: 'copy', enabled: editFlags.canCopy },
      { role: 'paste', enabled: editFlags.canPaste },
      { type: 'separator' },
      { role: 'selectAll', enabled: editFlags.canSelectAll },
    )
  } else if (selectionText.trim()) {
    items.push({ role: 'copy', enabled: editFlags.canCopy })
  }
  return items
}
