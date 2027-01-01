import {
  type Component,
  decodePrintableKey,
  type Focusable,
  Input,
  Key,
  matchesKey,
  type SelectItem,
  SelectList,
  truncateToWidth,
  type TuiMouseEvent,
  type TuiMouseEventResult,
  visibleWidth,
} from '@earendil-works/pi-tui'
import {
  listAvailableModels,
  type DiscoveredModel,
  type ListAvailableModelsOptions,
} from '@/adapters/models'
import {
  applyProfileThinkingLevel,
  AUTO_DETECT_HARNESSES,
  getProfileThinkingLevel,
  getThinkingLevelsForHarness,
  HARNESS_KINDS,
  isBuiltinHarnessName,
  requiresProfileCommand,
  type HarnessKind,
  type HarnessProfile,
} from '@/config/index'
import {
  buildAddProfileHits,
  buildEditProfileHits,
  buildModelPickerHits,
  buildModelPickerItems,
  buildProfileListHits,
  buildSingleInputHits,
  formatPoolInlineSummary,
  formatProfileInlineSummary,
  type HarnessPoolHit,
  renderAddProfileView,
  renderEditProfileView,
  renderModelPickerView,
  renderProfileListView,
  renderSingleInputView,
  type AddProfileField,
} from './harness-pool-view'
import {
  findHitAt,
  type HitSpan,
  isLeftClick,
  isWheelEvent,
  mouseHandled,
  positionInputCursorOnClick,
  sanitizeMouseResult,
} from './mouse-hit'
import { createExposureSelectTheme } from './settings-submenus'
import type { ExposureTheme, ZoneToken } from './theme'

export { formatPoolInlineSummary, formatProfileInlineSummary }

export const MODEL_PICKER_DEFAULT_VALUE = '__sprawl_cli_default__'
export const MODEL_PICKER_CUSTOM_VALUE = '__sprawl_custom_model__'

export type DiscoverModelsFn = (
  harness: HarnessKind,
  options?: ListAvailableModelsOptions,
) => Promise<readonly DiscoveredModel[]>

export interface HarnessPoolSubmenuResult {
  readonly profiles: Readonly<Record<string, HarnessProfile>>
  readonly activePool: readonly string[]
}

export interface HarnessPoolSubmenuOptions {
  readonly profiles: Readonly<Record<string, HarnessProfile>>
  readonly activePool: readonly string[]
  readonly detectedHarnesses: readonly string[]
  readonly theme: ExposureTheme
  readonly bgToken?: ZoneToken
  readonly discoverModels?: DiscoverModelsFn
  readonly signal?: AbortSignal
  readonly onAsyncUpdate?: () => void
  readonly onDone: (result: HarnessPoolSubmenuResult) => void
}

type SubmenuMode = 'list' | 'edit' | 'model-picker' | 'custom-model' | 'custom-thinking' | 'add'

type ProfileConfigField = 'model' | 'thinking'
const PROFILE_CONFIG_FIELDS: readonly ProfileConfigField[] = ['model', 'thinking']
const ADD_PROFILE_FIELDS_DEFAULT: readonly AddProfileField[] = ['name', 'harness']
const ADD_PROFILE_FIELDS_COMMAND: readonly AddProfileField[] = ['name', 'harness', 'command']

function nextUniqueProfileName(base: string, existing: Readonly<Record<string, unknown>>): string {
  const root = base.replace(/-\d+$/, '')
  let suffix = 2
  let candidate = `${root}-${String(suffix)}`
  while (Object.hasOwn(existing, candidate)) {
    suffix += 1
    candidate = `${root}-${String(suffix)}`
  }
  return candidate
}

export class HarnessPoolSubmenu implements Component, Focusable {
  readonly capturesViewportInput = true
  private readonly theme: ExposureTheme
  private readonly bgToken: ZoneToken
  private readonly detectedSet: ReadonlySet<string>
  private readonly discoverModels: DiscoverModelsFn
  private readonly onAsyncUpdate: (() => void) | undefined
  private readonly onDone: (result: HarnessPoolSubmenuResult) => void

  private profiles: Record<string, HarnessProfile>
  private activePool: string[]
  private orderedNames: string[]
  private selectedIndex = 0
  private mode: SubmenuMode = 'list'
  private notice: string | undefined
  private noticeIsError = false

  private editingProfileName: string | undefined
  private editFieldIndex = 0

  private readonly discoveredByKey = new Map<string, readonly DiscoveredModel[]>()
  private readonly loadingKeys = new Set<string>()
  private readonly parentSignal: AbortSignal | undefined
  private readonly discoveryAbortController = new AbortController()
  private readonly onParentAbort: () => void
  private disposed = false

  private readonly modelFilterInput: Input
  private modelSelectList: SelectList | undefined
  private readonly customModelInput: Input
  private readonly customThinkingInput: Input

  private addFieldIndex = 0
  private addHarnessIndex = 0
  private readonly addNameInput: Input
  private readonly addCommandInput: Input
  private addError: string | undefined

  private isFocused = false
  private hitSpans: readonly HitSpan<HarnessPoolHit>[] = []
  private modelListRowCount = 0
  private cachedWidth: number | undefined
  private cachedLines: readonly string[] | undefined

  constructor(options: HarnessPoolSubmenuOptions) {
    this.theme = options.theme
    this.bgToken = options.bgToken ?? 'Z4'
    this.detectedSet = new Set(options.detectedHarnesses)
    this.discoverModels = options.discoverModels ?? listAvailableModels
    this.parentSignal = options.signal
    this.onParentAbort = () => {
      this.dispose()
    }
    if (this.parentSignal !== undefined) {
      if (this.parentSignal.aborted) {
        this.disposed = true
        this.discoveryAbortController.abort()
      } else {
        this.parentSignal.addEventListener('abort', this.onParentAbort, { once: true })
      }
    }
    this.onAsyncUpdate = options.onAsyncUpdate
    this.onDone = options.onDone

    this.profiles = { ...options.profiles }
    for (const harness of AUTO_DETECT_HARNESSES) {
      if (!Object.hasOwn(this.profiles, harness)) {
        this.profiles[harness] = { name: harness, harness }
      }
    }
    this.activePool = [...options.activePool]
    this.orderedNames = this.buildOrderedNames()

    const makeInput = (placeholder: string): Input =>
      new Input({
        prompt: '▸ ',
        placeholder,
        placeholderStyle: (text: string) => options.theme.style(text, 'Z7'),
      })

    this.modelFilterInput = makeInput('type to filter models…')
    this.customModelInput = makeInput('e.g. claude-opus-5-5-high or provider/model')
    this.customThinkingInput = makeInput('e.g. high or custom SPRAWL_EFFORT value')
    this.addNameInput = makeInput('e.g. agy-opus')
    this.addCommandInput = makeInput('e.g. ./scripts/agent.sh or my-acp-agent')
  }

  get focused(): boolean {
    return this.isFocused
  }

  set focused(value: boolean) {
    if (this.isFocused === value) {
      return
    }
    this.isFocused = value
    this.syncInputFocus()
    this.invalidate()
  }

  getMode(): SubmenuMode {
    return this.mode
  }

  isEditingProfile(): boolean {
    return this.mode !== 'list'
  }

  getActivePool(): readonly string[] {
    return [...this.activePool]
  }

  getProfiles(): Readonly<Record<string, HarnessProfile>> {
    return { ...this.profiles }
  }

  getNotice(): string | undefined {
    return this.notice
  }

  dispose(): void {
    if (this.disposed) {
      return
    }
    this.disposed = true
    if (this.parentSignal !== undefined) {
      this.parentSignal.removeEventListener('abort', this.onParentAbort)
    }
    this.discoveryAbortController.abort()
    this.loadingKeys.clear()
  }

  private buildOrderedNames(): string[] {
    const customNames = Object.keys(this.profiles).filter((name) => !isBuiltinHarnessName(name))
    const detectedBuiltins = AUTO_DETECT_HARNESSES.filter((h) => this.detectedSet.has(h))
    const undetectedBuiltins = AUTO_DETECT_HARNESSES.filter((h) => !this.detectedSet.has(h))
    return [...customNames, ...detectedBuiltins, ...undetectedBuiltins]
  }

  private discoveryKey(profile: Pick<HarnessProfile, 'harness' | 'command'>): string {
    return `${profile.harness}:${profile.command ?? ''}`
  }

  private ensureModelsDiscovered(profile: HarnessProfile): void {
    if (this.disposed || this.discoveryAbortController.signal.aborted) {
      return
    }
    const key = this.discoveryKey(profile)
    if (this.discoveredByKey.has(key) || this.loadingKeys.has(key)) {
      return
    }
    this.loadingKeys.add(key)
    const opts: ListAvailableModelsOptions = {
      ...(profile.command !== undefined ? { command: profile.command } : {}),
      signal: this.discoveryAbortController.signal,
    }
    void this.discoverModels(profile.harness, opts)
      .then((models) => {
        if (this.disposed || this.discoveryAbortController.signal.aborted) {
          return
        }
        this.loadingKeys.delete(key)
        this.discoveredByKey.set(key, models)
        if (this.mode === 'model-picker' && this.editingProfileName !== undefined) {
          const active = this.profiles[this.editingProfileName]
          if (active && this.discoveryKey(active) === key) {
            this.rebuildModelSelectList(active, this.modelFilterInput.getValue())
          }
        }
        this.invalidate()
        this.onAsyncUpdate?.()
      })
      .catch(() => {
        if (this.disposed || this.discoveryAbortController.signal.aborted) {
          return
        }
        this.loadingKeys.delete(key)
        this.discoveredByKey.set(key, [])
        this.invalidate()
        this.onAsyncUpdate?.()
      })
  }

  private syncInputFocus(): void {
    const activeAddField = this.getActiveAddField()
    this.modelFilterInput.focused = this.isFocused && this.mode === 'model-picker'
    this.customModelInput.focused = this.isFocused && this.mode === 'custom-model'
    this.customThinkingInput.focused = this.isFocused && this.mode === 'custom-thinking'
    this.addNameInput.focused = this.isFocused && this.mode === 'add' && activeAddField === 'name'
    this.addCommandInput.focused =
      this.isFocused && this.mode === 'add' && activeAddField === 'command'
  }

  private getEditingProfile(): HarnessProfile | undefined {
    return this.editingProfileName !== undefined
      ? this.profiles[this.editingProfileName]
      : undefined
  }

  private openProfileEditor(name: string): void {
    const profile = this.profiles[name]
    if (!profile) {
      return
    }
    this.editingProfileName = name
    this.editFieldIndex = 0
    this.mode = 'edit'
    this.notice = undefined
    this.noticeIsError = false
    this.ensureModelsDiscovered(profile)
    this.syncInputFocus()
    this.invalidate()
  }

  private openModelPicker(profile: HarnessProfile): void {
    this.mode = 'model-picker'
    this.modelFilterInput.setValue('')
    this.ensureModelsDiscovered(profile)
    this.rebuildModelSelectList(profile, '')
    this.syncInputFocus()
    this.invalidate()
  }

  private rebuildModelSelectList(profile: HarnessProfile, rawFilter: string): void {
    const filter = rawFilter.trim().toLowerCase()
    const discovered = this.discoveredByKey.get(this.discoveryKey(profile)) ?? []
    const items = buildModelPickerItems({
      profile,
      discovered,
      rawFilter,
      defaultValue: MODEL_PICKER_DEFAULT_VALUE,
      customValue: MODEL_PICKER_CUSTOM_VALUE,
    })

    const selectTheme = createExposureSelectTheme(this.theme, () => this.isFocused)
    const list = new SelectList(items, 7, selectTheme, {
      minPrimaryColumnWidth: 20,
      maxPrimaryColumnWidth: 34,
      truncatePrimary: ({ text, maxWidth }) => truncateToWidth(text, maxWidth, '…', false),
    })

    if (filter.length === 0) {
      const targetValue = profile.model ?? MODEL_PICKER_DEFAULT_VALUE
      const matchedIdx = items.findIndex((item) => item.value === targetValue)
      if (matchedIdx >= 0) {
        list.setSelectedIndex(matchedIdx)
      }
    }

    list.onSelect = (item) => {
      this.applySelectedModelItem(item)
    }
    list.onCancel = () => {
      this.mode = 'edit'
      this.syncInputFocus()
      this.invalidate()
    }

    this.modelSelectList = list
  }

  private applySelectedModelItem(item: SelectItem): void {
    const profile = this.getEditingProfile()
    if (!profile) {
      this.mode = 'list'
      this.syncInputFocus()
      this.invalidate()
      return
    }

    if (item.value === MODEL_PICKER_CUSTOM_VALUE) {
      const filterSeed = this.modelFilterInput.getValue().trim()
      this.customModelInput.setValue(filterSeed.length > 0 ? filterSeed : (profile.model ?? ''))
      this.mode = 'custom-model'
      this.syncInputFocus()
      this.invalidate()
      return
    }

    const { model: _prev, ...rest } = profile
    this.profiles[profile.name] =
      item.value === MODEL_PICKER_DEFAULT_VALUE ? rest : { ...rest, model: item.value }
    this.mode = 'edit'
    this.syncInputFocus()
    this.invalidate()
  }

  private commitCustomModel(): void {
    const profile = this.getEditingProfile()
    if (profile) {
      const value = this.customModelInput.getValue().trim()
      const { model: _prev, ...rest } = profile
      this.profiles[profile.name] = value.length > 0 ? { ...rest, model: value } : rest
    }
    this.mode = 'edit'
    this.syncInputFocus()
    this.invalidate()
  }

  private commitCustomThinking(): void {
    const profile = this.getEditingProfile()
    if (profile) {
      const value = this.customThinkingInput.getValue().trim()
      this.profiles[profile.name] = applyProfileThinkingLevel(profile, value)
    }
    this.mode = 'edit'
    this.syncInputFocus()
    this.invalidate()
  }

  private cycleEditingThinking(delta: 1 | -1): void {
    const profile = this.getEditingProfile()
    if (!profile) {
      return
    }
    const levels = getThinkingLevelsForHarness(profile.harness)
    const current = getProfileThinkingLevel(profile) ?? 'default'
    const currentIdx = levels.indexOf(current)
    const nextIdx =
      currentIdx === -1
        ? delta > 0
          ? 0
          : levels.length - 1
        : (currentIdx + delta + levels.length) % levels.length
    const nextLevel = levels[nextIdx] ?? 'default'
    this.profiles[profile.name] = applyProfileThinkingLevel(profile, nextLevel)
    this.invalidate()
  }

  private openAddProfile(): void {
    const selectedName = this.orderedNames[this.selectedIndex]
    const selectedProfile = selectedName !== undefined ? this.profiles[selectedName] : undefined
    const initialHarness = selectedProfile?.harness ?? 'agy'
    this.addHarnessIndex = Math.max(0, HARNESS_KINDS.indexOf(initialHarness))
    this.addFieldIndex = 0
    this.addError = undefined
    this.addNameInput.setValue('')
    this.addCommandInput.setValue('')
    this.mode = 'add'
    this.syncInputFocus()
    this.invalidate()
  }

  private getAddHarness(): HarnessKind {
    return HARNESS_KINDS[this.addHarnessIndex] ?? 'agy'
  }

  private getAddFields(): readonly AddProfileField[] {
    return requiresProfileCommand(this.getAddHarness())
      ? ADD_PROFILE_FIELDS_COMMAND
      : ADD_PROFILE_FIELDS_DEFAULT
  }

  private getActiveAddField(): AddProfileField {
    const fields = this.getAddFields()
    return fields[this.addFieldIndex] ?? 'name'
  }

  private commitAddProfile(): void {
    const name = this.addNameInput.getValue().trim()
    const harness = this.getAddHarness()
    const command = this.addCommandInput.getValue().trim()

    if (name.length === 0) {
      this.addError = 'Profile name cannot be empty.'
      this.invalidate()
      return
    }
    if (/[\s=]/.test(name)) {
      this.addError = 'Profile name cannot contain spaces or "=". '
      this.invalidate()
      return
    }
    if (Object.hasOwn(this.profiles, name)) {
      this.addError = `Profile "${name}" already exists.`
      this.invalidate()
      return
    }
    const needsCommand = requiresProfileCommand(harness)
    if (needsCommand && command.length === 0) {
      this.addError = `${harness === 'acp' ? 'ACP' : 'Shell'} harness profiles require a command.`
      this.invalidate()
      return
    }

    this.profiles[name] = {
      name,
      harness,
      ...(needsCommand ? { command } : {}),
    }
    this.activePool.push(name)
    this.orderedNames = this.buildOrderedNames()
    const newIndex = this.orderedNames.indexOf(name)
    if (newIndex >= 0) {
      this.selectedIndex = newIndex
    }
    this.notice = `Added profile "${name}" [${harness}] — press [e] to pick model & thinking.`
    this.noticeIsError = false
    this.addError = undefined
    this.mode = 'list'
    this.syncInputFocus()
    this.invalidate()
  }

  private duplicateSelectedProfile(): void {
    const name = this.orderedNames[this.selectedIndex]
    const source = name !== undefined ? this.profiles[name] : undefined
    if (!source) {
      return
    }
    const cloneName = nextUniqueProfileName(source.name, this.profiles)
    this.profiles[cloneName] = {
      ...source,
      name: cloneName,
      ...(source.extraArgs !== undefined ? { extraArgs: [...source.extraArgs] } : {}),
    }
    this.activePool.push(cloneName)
    this.orderedNames = this.buildOrderedNames()
    const newIndex = this.orderedNames.indexOf(cloneName)
    if (newIndex >= 0) {
      this.selectedIndex = newIndex
    }
    this.notice = `Duplicated "${source.name}" → "${cloneName}" (press [e] to customize).`
    this.noticeIsError = false
    this.invalidate()
  }

  private deleteSelectedProfile(): void {
    const name = this.orderedNames[this.selectedIndex]
    if (!name) {
      return
    }
    if (isBuiltinHarnessName(name)) {
      this.notice = `Built-in profile "${name}" cannot be deleted (press Space to toggle off).`
      this.noticeIsError = true
      this.invalidate()
      return
    }
    const isActive = this.activePool.includes(name)
    if (isActive && this.activePool.length <= 1) {
      this.notice = 'Cannot delete the only active profile; activate another profile first.'
      this.noticeIsError = true
      this.invalidate()
      return
    }

    delete this.profiles[name]
    this.activePool = this.activePool.filter((entry) => entry !== name)
    this.orderedNames = this.buildOrderedNames()
    this.selectedIndex = Math.min(this.selectedIndex, Math.max(0, this.orderedNames.length - 1))
    this.notice = `Deleted profile "${name}".`
    this.noticeIsError = false
    this.invalidate()
  }

  private toggleSelected(): void {
    const name = this.orderedNames[this.selectedIndex]
    if (!name) {
      return
    }
    const idx = this.activePool.indexOf(name)
    if (idx !== -1) {
      if (this.activePool.length <= 1) {
        this.notice = 'At least one harness profile must remain active.'
        this.noticeIsError = true
        this.invalidate()
        return
      }
      this.activePool.splice(idx, 1)
      this.notice = undefined
      this.noticeIsError = false
    } else {
      this.activePool.push(name)
      this.notice = undefined
      this.noticeIsError = false
    }
    this.invalidate()
  }

  private handleEditInput(data: string): void {
    const profile = this.getEditingProfile()
    if (!profile) {
      this.mode = 'list'
      this.syncInputFocus()
      this.invalidate()
      return
    }

    if (matchesKey(data, Key.escape)) {
      this.notice = `Updated profile "${profile.name}".`
      this.noticeIsError = false
      this.editingProfileName = undefined
      this.mode = 'list'
      this.syncInputFocus()
      this.invalidate()
      return
    }

    const printable = decodePrintableKey(data) ?? data
    if (matchesKey(data, Key.tab) || matchesKey(data, Key.down) || printable === 'j') {
      this.editFieldIndex = (this.editFieldIndex + 1) % PROFILE_CONFIG_FIELDS.length
      this.invalidate()
      return
    }
    if (matchesKey(data, Key.shift('tab')) || matchesKey(data, Key.up) || printable === 'k') {
      this.editFieldIndex =
        (this.editFieldIndex - 1 + PROFILE_CONFIG_FIELDS.length) % PROFILE_CONFIG_FIELDS.length
      this.invalidate()
      return
    }

    const field = PROFILE_CONFIG_FIELDS[this.editFieldIndex] ?? 'model'
    if (field === 'model') {
      if (matchesKey(data, Key.enter) || matchesKey(data, Key.space)) {
        this.openModelPicker(profile)
      }
      return
    }

    if (matchesKey(data, Key.right) || matchesKey(data, Key.space) || matchesKey(data, Key.enter)) {
      this.cycleEditingThinking(1)
      return
    }
    if (matchesKey(data, Key.left)) {
      this.cycleEditingThinking(-1)
      return
    }
    if (requiresProfileCommand(profile.harness) && printable === 'c') {
      this.customThinkingInput.setValue(getProfileThinkingLevel(profile) ?? '')
      this.mode = 'custom-thinking'
      this.syncInputFocus()
      this.invalidate()
    }
  }

  private handleModelPickerInput(data: string): void {
    const profile = this.getEditingProfile()
    if (!profile) {
      this.mode = 'list'
      this.syncInputFocus()
      this.invalidate()
      return
    }

    if (matchesKey(data, Key.escape)) {
      this.mode = 'edit'
      this.syncInputFocus()
      this.invalidate()
      return
    }
    if (
      matchesKey(data, Key.up) ||
      matchesKey(data, Key.down) ||
      matchesKey(data, Key.pageUp) ||
      matchesKey(data, Key.pageDown)
    ) {
      this.modelSelectList?.handleInput(data)
      this.invalidate()
      return
    }
    if (matchesKey(data, Key.enter)) {
      const selected = this.modelSelectList?.getSelectedItem()
      if (selected) {
        this.applySelectedModelItem(selected)
      }
      return
    }

    const prevFilter = this.modelFilterInput.getValue()
    this.modelFilterInput.handleInput(data)
    const nextFilter = this.modelFilterInput.getValue()
    if (nextFilter !== prevFilter) {
      this.rebuildModelSelectList(profile, nextFilter)
    }
    this.invalidate()
  }

  private handleCustomModelInput(data: string): void {
    if (matchesKey(data, Key.escape)) {
      this.mode = 'model-picker'
      this.syncInputFocus()
      this.invalidate()
      return
    }
    if (matchesKey(data, Key.enter)) {
      this.commitCustomModel()
      return
    }
    this.customModelInput.handleInput(data)
    this.invalidate()
  }

  private handleCustomThinkingInput(data: string): void {
    if (matchesKey(data, Key.escape)) {
      this.mode = 'edit'
      this.syncInputFocus()
      this.invalidate()
      return
    }
    if (matchesKey(data, Key.enter)) {
      this.commitCustomThinking()
      return
    }
    this.customThinkingInput.handleInput(data)
    this.invalidate()
  }

  private handleAddInput(data: string): void {
    if (matchesKey(data, Key.escape)) {
      this.addError = undefined
      this.mode = 'list'
      this.syncInputFocus()
      this.invalidate()
      return
    }

    const fields = this.getAddFields()
    if (matchesKey(data, Key.tab) || matchesKey(data, Key.down)) {
      this.addFieldIndex = (this.addFieldIndex + 1) % fields.length
      this.syncInputFocus()
      this.invalidate()
      return
    }
    if (matchesKey(data, Key.shift('tab')) || matchesKey(data, Key.up)) {
      this.addFieldIndex = (this.addFieldIndex - 1 + fields.length) % fields.length
      this.syncInputFocus()
      this.invalidate()
      return
    }

    const activeField = this.getActiveAddField()
    if (activeField === 'harness') {
      if (matchesKey(data, Key.right) || matchesKey(data, Key.space)) {
        this.addHarnessIndex = (this.addHarnessIndex + 1) % HARNESS_KINDS.length
        this.addFieldIndex = Math.min(this.addFieldIndex, this.getAddFields().length - 1)
        this.addError = undefined
        this.invalidate()
        return
      }
      if (matchesKey(data, Key.left)) {
        this.addHarnessIndex =
          (this.addHarnessIndex - 1 + HARNESS_KINDS.length) % HARNESS_KINDS.length
        this.addFieldIndex = Math.min(this.addFieldIndex, this.getAddFields().length - 1)
        this.addError = undefined
        this.invalidate()
        return
      }
      if (matchesKey(data, Key.enter)) {
        this.commitAddProfile()
      }
      return
    }

    if (matchesKey(data, Key.enter)) {
      this.commitAddProfile()
      return
    }

    this.addError = undefined
    if (activeField === 'name') {
      this.addNameInput.handleInput(data)
    } else if (activeField === 'command') {
      this.addCommandInput.handleInput(data)
    }
    this.invalidate()
  }

  handleInput(data: string): void {
    switch (this.mode) {
      case 'edit':
        this.handleEditInput(data)
        return
      case 'model-picker':
        this.handleModelPickerInput(data)
        return
      case 'custom-model':
        this.handleCustomModelInput(data)
        return
      case 'custom-thinking':
        this.handleCustomThinkingInput(data)
        return
      case 'add':
        this.handleAddInput(data)
        return
      case 'list':
        break
    }

    if (matchesKey(data, Key.escape)) {
      this.dispose()
      this.onDone({
        profiles: { ...this.profiles },
        activePool: [...this.activePool],
      })
      return
    }
    if (matchesKey(data, Key.up) || matchesKey(data, 'k')) {
      this.selectedIndex =
        this.selectedIndex === 0 ? this.orderedNames.length - 1 : this.selectedIndex - 1
      this.invalidate()
      return
    }
    if (matchesKey(data, Key.down) || matchesKey(data, 'j')) {
      this.selectedIndex = (this.selectedIndex + 1) % Math.max(1, this.orderedNames.length)
      this.invalidate()
      return
    }
    if (matchesKey(data, Key.space) || matchesKey(data, Key.enter)) {
      this.toggleSelected()
      return
    }
    if (matchesKey(data, Key.backspace) || matchesKey(data, Key.delete)) {
      this.deleteSelectedProfile()
      return
    }

    const printable = decodePrintableKey(data) ?? data
    if (printable === 'e') {
      const name = this.orderedNames[this.selectedIndex]
      if (name) {
        this.openProfileEditor(name)
      }
      return
    }
    if (printable === 'a') {
      this.openAddProfile()
      return
    }
    if (printable === 'c') {
      this.duplicateSelectedProfile()
      return
    }
    if (printable === 'd') {
      this.deleteSelectedProfile()
    }
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (isWheelEvent(event)) {
      if (this.mode === 'model-picker' && this.modelSelectList) {
        const res = this.modelSelectList.handleMouse({
          ...event,
          y: Math.max(0, event.y - 3),
        })
        if (res) {
          this.invalidate()
          return sanitizeMouseResult(res)
        }
      }
      if (this.mode === 'list' && this.orderedNames.length > 0) {
        const delta = (event.wheelDelta ?? 0) < 0 ? -1 : 1
        const next = Math.max(0, Math.min(this.orderedNames.length - 1, this.selectedIndex + delta))
        if (next !== this.selectedIndex) {
          this.selectedIndex = next
          this.invalidate()
          return mouseHandled(true)
        }
        return mouseHandled(false)
      }
      return undefined
    }

    if (!isLeftClick(event)) {
      return undefined
    }

    if (
      this.mode === 'model-picker' &&
      this.modelSelectList &&
      event.y >= 3 &&
      event.y < 3 + this.modelListRowCount
    ) {
      const res = this.modelSelectList.handleMouse({ ...event, y: event.y - 3 })
      if (res) {
        this.invalidate()
        return sanitizeMouseResult(res)
      }
    }

    const hit = findHitAt(this.hitSpans, event.x, event.y)
    if (!hit) {
      return undefined
    }
    return this.applyMouseHit(hit, event)
  }

  private applyMouseHit(hit: HarnessPoolHit, event: TuiMouseEvent): TuiMouseEventResult {
    switch (hit.kind) {
      case 'profile-toggle':
        this.selectedIndex = hit.index
        this.toggleSelected()
        break
      case 'profile-row': {
        const alreadySelected = this.selectedIndex === hit.index
        this.selectedIndex = hit.index
        if (alreadySelected) {
          this.toggleSelected()
        } else {
          this.invalidate()
        }
        break
      }
      case 'list-action':
        if (hit.action === 'toggle') {
          this.toggleSelected()
        } else if (hit.action === 'edit') {
          const name = this.orderedNames[this.selectedIndex]
          if (name) {
            this.openProfileEditor(name)
          }
        } else if (hit.action === 'add') {
          this.openAddProfile()
        } else if (hit.action === 'clone') {
          this.duplicateSelectedProfile()
        } else if (hit.action === 'delete') {
          this.deleteSelectedProfile()
        } else {
          this.dispose()
          this.onDone({ profiles: { ...this.profiles }, activePool: [...this.activePool] })
        }
        break
      case 'edit-field': {
        const profile = this.getEditingProfile()
        const targetIdx = hit.field === 'model' ? 0 : 1
        const wasActive = this.editFieldIndex === targetIdx
        this.editFieldIndex = targetIdx
        if (wasActive && profile) {
          if (hit.field === 'model') {
            this.openModelPicker(profile)
          } else {
            this.cycleEditingThinking(1)
          }
        } else {
          this.invalidate()
        }
        break
      }
      case 'edit-action': {
        const profile = this.getEditingProfile()
        if (hit.action === 'pick-model' && profile) {
          this.editFieldIndex = 0
          this.openModelPicker(profile)
        } else if (hit.action === 'cycle-thinking') {
          this.editFieldIndex = 1
          this.cycleEditingThinking(1)
        } else if (
          hit.action === 'custom-thinking' &&
          profile &&
          requiresProfileCommand(profile.harness)
        ) {
          this.editFieldIndex = 1
          this.customThinkingInput.setValue(getProfileThinkingLevel(profile) ?? '')
          this.mode = 'custom-thinking'
          this.syncInputFocus()
          this.invalidate()
        } else if (hit.action === 'toggle-field') {
          this.editFieldIndex = (this.editFieldIndex + 1) % PROFILE_CONFIG_FIELDS.length
          this.invalidate()
        } else if (hit.action === 'back') {
          this.handleEditInput('\u001b')
        }
        break
      }
      case 'thinking-chip': {
        const profile = this.getEditingProfile()
        if (profile) {
          this.editFieldIndex = 1
          this.profiles[profile.name] = applyProfileThinkingLevel(profile, hit.level)
          this.invalidate()
        }
        break
      }
      case 'model-filter':
        positionInputCursorOnClick(this.modelFilterInput, event, 9)
        this.invalidate()
        break
      case 'model-action':
        if (hit.action === 'choose') {
          const selected = this.modelSelectList?.getSelectedItem()
          if (selected) {
            this.applySelectedModelItem(selected)
          }
        } else {
          this.mode = 'edit'
          this.syncInputFocus()
          this.invalidate()
        }
        break
      case 'single-input':
        positionInputCursorOnClick(
          this.mode === 'custom-model' ? this.customModelInput : this.customThinkingInput,
          event,
          2,
        )
        this.invalidate()
        break
      case 'single-action':
        if (hit.action === 'apply') {
          if (this.mode === 'custom-model') {
            this.commitCustomModel()
          } else {
            this.commitCustomThinking()
          }
        } else {
          this.mode = this.mode === 'custom-model' ? 'model-picker' : 'edit'
          this.syncInputFocus()
          this.invalidate()
        }
        break
      case 'add-field': {
        const idx = this.getAddFields().indexOf(hit.field)
        if (idx >= 0) {
          this.addFieldIndex = idx
          this.syncInputFocus()
          if (hit.field === 'name') {
            positionInputCursorOnClick(this.addNameInput, event, 12)
          } else if (hit.field === 'command') {
            positionInputCursorOnClick(this.addCommandInput, event, 12)
          }
          this.invalidate()
        }
        break
      }
      case 'add-harness-chip': {
        const hIdx = HARNESS_KINDS.indexOf(hit.harness)
        if (hIdx >= 0) {
          this.addFieldIndex = 1
          this.addHarnessIndex = hIdx
          this.addError = undefined
          this.syncInputFocus()
          this.invalidate()
        }
        break
      }
      case 'add-action':
        if (hit.action === 'next-field') {
          this.addFieldIndex = (this.addFieldIndex + 1) % this.getAddFields().length
          this.syncInputFocus()
          this.invalidate()
        } else if (hit.action === 'cycle-harness') {
          this.addFieldIndex = 1
          this.addHarnessIndex = (this.addHarnessIndex + 1) % HARNESS_KINDS.length
          this.addError = undefined
          this.syncInputFocus()
          this.invalidate()
        } else if (hit.action === 'create') {
          this.commitAddProfile()
        } else {
          this.addError = undefined
          this.mode = 'list'
          this.syncInputFocus()
          this.invalidate()
        }
        break
    }
    return mouseHandled()
  }

  invalidate(): void {
    this.cachedWidth = undefined
    this.cachedLines = undefined
    this.modelFilterInput.invalidate()
    this.modelSelectList?.invalidate()
    this.customModelInput.invalidate()
    this.customThinkingInput.invalidate()
    this.addNameInput.invalidate()
    this.addCommandInput.invalidate()
  }

  render(width: number): readonly string[] {
    const safeWidth = Math.max(1, Math.floor(width))
    if (this.cachedLines !== undefined && this.cachedWidth === safeWidth) {
      return this.cachedLines
    }

    const profile = this.getEditingProfile()
    this.modelListRowCount = 0
    let lines: string[]
    let hits: HitSpan<HarnessPoolHit>[] = []
    switch (this.mode) {
      case 'edit':
        lines = profile
          ? renderEditProfileView({
              theme: this.theme,
              bg: this.bgToken,
              safeWidth,
              isFocused: this.isFocused,
              profile,
              editFieldIndex: this.editFieldIndex,
              isLoadingModels: this.loadingKeys.has(this.discoveryKey(profile)),
            })
          : [this.theme.paintLine('', safeWidth, this.bgToken)]
        if (profile) {
          hits = buildEditProfileHits(lines, profile.harness, safeWidth, this.editFieldIndex)
        }
        break
      case 'model-picker':
        lines = profile
          ? renderModelPickerView({
              theme: this.theme,
              bg: this.bgToken,
              safeWidth,
              isFocused: this.isFocused,
              profile,
              isLoadingModels: this.loadingKeys.has(this.discoveryKey(profile)),
              discoveredCount: this.discoveredByKey.get(this.discoveryKey(profile))?.length ?? 0,
              filterInput: this.modelFilterInput,
              selectList: this.modelSelectList,
            })
          : [this.theme.paintLine('', safeWidth, this.bgToken)]
        if (profile) {
          this.modelListRowCount = Math.max(0, lines.length - 5)
          hits = buildModelPickerHits(lines, safeWidth)
        }
        break
      case 'custom-model':
        lines = renderSingleInputView({
          theme: this.theme,
          bg: this.bgToken,
          safeWidth,
          isFocused: this.isFocused,
          title: `CUSTOM MODEL · ${profile?.name ?? ''}`,
          subtitle: 'Enter any model ID (leave empty for CLI default).',
          input: this.customModelInput,
        })
        hits = buildSingleInputHits(lines, safeWidth)
        break
      case 'custom-thinking':
        lines = renderSingleInputView({
          theme: this.theme,
          bg: this.bgToken,
          safeWidth,
          isFocused: this.isFocused,
          title: `CUSTOM EFFORT · ${profile?.name ?? ''}`,
          subtitle: 'Enter a custom SPRAWL_EFFORT value (leave empty for default).',
          input: this.customThinkingInput,
        })
        hits = buildSingleInputHits(lines, safeWidth)
        break
      case 'add':
        lines = renderAddProfileView({
          theme: this.theme,
          bg: this.bgToken,
          safeWidth,
          isFocused: this.isFocused,
          activeField: this.getActiveAddField(),
          harness: this.getAddHarness(),
          nameInput: this.addNameInput,
          commandInput: this.addCommandInput,
          errorMessage: this.addError,
        })
        hits = buildAddProfileHits(lines, this.getAddHarness(), safeWidth)
        break
      case 'list':
      default:
        lines = renderProfileListView({
          theme: this.theme,
          bg: this.bgToken,
          safeWidth,
          isFocused: this.isFocused,
          orderedNames: this.orderedNames,
          profiles: this.profiles,
          activePool: this.activePool,
          detectedSet: this.detectedSet,
          selectedIndex: this.selectedIndex,
          notice: this.notice,
          noticeIsError: this.noticeIsError,
        })
        hits = buildProfileListHits(lines, this.orderedNames.length, safeWidth)
        break
    }

    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]
      if (line !== undefined && visibleWidth(line) > safeWidth) {
        lines[i] = this.theme.paintLine(line, safeWidth, this.bgToken)
      }
    }

    this.hitSpans = hits
    this.cachedWidth = safeWidth
    this.cachedLines = lines
    return lines
  }
}
