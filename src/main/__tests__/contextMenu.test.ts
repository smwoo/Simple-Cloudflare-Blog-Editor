import { describe, it, expect, vi } from 'vitest'
import { contextMenuTemplate } from '../contextMenu.js'

const editFlags = {
  canUndo: true,
  canRedo: false,
  canCut: true,
  canCopy: true,
  canPaste: true,
  canDelete: true,
  canSelectAll: true,
  canEditRichly: true,
}
const base = {
  misspelledWord: '',
  dictionarySuggestions: [] as string[],
  isEditable: true,
  selectionText: '',
  editFlags,
}
const actions = () => ({ replace: vi.fn(), learn: vi.fn() })
const names = (items: ReturnType<typeof contextMenuTemplate>) =>
  items.filter((i) => i.type !== 'separator').map((i) => i.label ?? i.role)

describe('contextMenuTemplate', () => {
  it('puts suggestions first and replaces with the one clicked', () => {
    const a = actions()
    const items = contextMenuTemplate(
      { ...base, misspelledWord: 'teh', dictionarySuggestions: ['the', 'ten'] },
      a,
    )
    expect(names(items)).toEqual(['the', 'ten', 'Add to dictionary', 'cut', 'copy', 'paste', 'selectAll'])
    ;(items[1].click as () => void)()
    expect(a.replace).toHaveBeenCalledWith('ten')
  })

  it('says so when there are no suggestions, and can still learn the word', () => {
    const a = actions()
    const items = contextMenuTemplate({ ...base, misspelledWord: 'zxqv' }, a)
    expect(items[0]).toMatchObject({ label: 'No suggestions', enabled: false })
    ;(items.find((i) => i.label === 'Add to dictionary')!.click as () => void)()
    expect(a.learn).toHaveBeenCalledWith('zxqv')
  })

  it('has only editing commands on a correctly spelled word', () => {
    expect(names(contextMenuTemplate(base, actions()))).toEqual(['cut', 'copy', 'paste', 'selectAll'])
  })

  it('offers copy on selected plain text, and nothing elsewhere', () => {
    expect(names(contextMenuTemplate({ ...base, isEditable: false, selectionText: 'hi' }, actions()))).toEqual(['copy'])
    expect(contextMenuTemplate({ ...base, isEditable: false }, actions())).toEqual([])
  })
})
