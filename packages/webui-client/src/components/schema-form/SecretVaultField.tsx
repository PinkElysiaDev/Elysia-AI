import { QueryClientContext } from '@tanstack/react-query'
import { Check, KeyRound, Lock, Plus, X } from 'lucide-react'
import { type JSX, useCallback, useContext, useEffect, useId, useMemo, useState } from 'react'
import { extractErrorMessage, STUDIO_TONE_CLASSES } from '../../lib/display-labels.ts'
import {
  type ControlPlaneRpcClient,
  invalidateStudioQueryKeys,
  STUDIO_QUERY_KEYS,
} from '../../lib/rpc-client.ts'
import {
  LunarDiamondDot,
  StudioButton,
  StudioInput,
  StudioSelect,
  useStudioToast,
} from '../ui/index.ts'
import { isPlainRecord, type SchemaFormNotifyFn } from './schema-types.ts'

const SECRET_REF_PATTERN = /^\$\{secret:([a-zA-Z0-9._-]+)\}$/
const VALID_SECRET_KEY_PATTERN = /^[a-zA-Z0-9._-]{1,64}$/
const NON_KEY_CHAR_PATTERN = /[^a-zA-Z0-9._-]+/g
const EDGE_UNDERSCORE_PATTERN = /^_+|_+$/g
const MAX_SECRET_KEY_LENGTH = 64
const NEW_KEY_OPTION = '__new__'
const MASKED_SECRET_SENTINEL = '***'
const DEFAULT_SECRET_KEY_NAME = 'api_key'
const DEFAULT_SECRET_PLACEHOLDER = 'sk-...'
const STATUS_DOT_SIZE_PX = 5
const INVALID_KEY_ERROR_MESSAGE = '密钥名称仅支持字母、数字、点、下划线与连字符（1~64 位）'
const EMPTY_SECRET_ERROR_MESSAGE = '请输入要保存的密钥内容'
const LOAD_KEYS_ERROR_FALLBACK = '读取已保存密钥列表失败'
const SAVE_SECRET_ERROR_FALLBACK = '保存密钥失败'
const SECRET_MUTATION_INVALIDATE_KEYS: readonly (readonly unknown[])[] = [
  STUDIO_QUERY_KEYS.secretsKeys,
  STUDIO_QUERY_KEYS.pluginDetailsAll,
]
const STATUS_BADGE_BASE_CLASS =
  'inline-flex h-9 items-center gap-1.5 px-3 text-xs font-medium rounded-[var(--studio-radius-sm)] border shrink-0 whitespace-nowrap'
const DRAWER_PANEL_CLASS =
  'p-3 rounded-[var(--studio-radius-sm)] border border-[var(--studio-accent-border)] bg-[var(--studio-surface-subtle)] space-y-2.5'
const DRAWER_FIELD_LABEL_CLASS = 'text-[11px] font-medium text-[var(--studio-ink-secondary)]'

/** Props accepted by {@link SecretVaultField}. */
export interface SecretVaultFieldProps {
  /** Current config value (typically a secret reference string or empty). */
  readonly value: unknown
  /** Callback writing the bound secret reference (or `undefined` when cleared) into config draft. */
  readonly onChange: (nextValue: string | undefined) => void
  /** Control plane RPC client targeting `secrets/listKeys` and `secrets/setKey`. */
  readonly rpcClient: ControlPlaneRpcClient
  /** Optional hint for the default Vault key name (from `.meta({ secretKeyHint })`). */
  readonly secretKeyHint?: string
  /** Optional entry ID + dotted field path used to build a readable fallback key suggestion. */
  readonly fallbackKeySeed?: string
  /** Optional placeholder shown when typing a new secret value. */
  readonly placeholder?: string
  /** Whether editing is disabled (read-only observer or `disabledWhen`). */
  readonly isDisabled?: boolean
  /** Whether the field is required (controls visibility of the clear button). */
  readonly isRequired?: boolean
  /** Optional notification callback. */
  readonly onNotify?: SchemaFormNotifyFn
}

function buildSecretReference(key: string): string {
  return `\${secret:${key}}`
}

interface ParsedSecretFieldState {
  readonly boundVaultKey: string | null
  readonly boundEnvKey: string | null
  readonly isMaskedPlaintext: boolean
  readonly isRawUnmaskedString: boolean
}

const EMPTY_SECRET_FIELD_STATE: ParsedSecretFieldState = {
  boundVaultKey: null,
  boundEnvKey: null,
  isMaskedPlaintext: false,
  isRawUnmaskedString: false,
}

function hasConfiguredSecretValue(fieldState: ParsedSecretFieldState): boolean {
  return (
    fieldState.boundVaultKey !== null ||
    fieldState.boundEnvKey !== null ||
    fieldState.isMaskedPlaintext ||
    fieldState.isRawUnmaskedString
  )
}

function parseSecretFieldState(value: unknown): ParsedSecretFieldState {
  if (isPlainRecord(value) && value.masked === true) {
    if (value.source === 'secret' && typeof value.ref === 'string') {
      return { ...EMPTY_SECRET_FIELD_STATE, boundVaultKey: value.ref }
    }
    if (value.source === 'env' && typeof value.ref === 'string') {
      return { ...EMPTY_SECRET_FIELD_STATE, boundEnvKey: value.ref }
    }
    return { ...EMPTY_SECRET_FIELD_STATE, isMaskedPlaintext: true }
  }
  if (typeof value === 'string') {
    const trimmed = value.trim()
    const match = SECRET_REF_PATTERN.exec(trimmed)
    if (match?.[1]) {
      return { ...EMPTY_SECRET_FIELD_STATE, boundVaultKey: match[1] }
    }
    if (trimmed.length > 0) {
      return {
        ...EMPTY_SECRET_FIELD_STATE,
        isMaskedPlaintext: trimmed === MASKED_SECRET_SENTINEL,
        isRawUnmaskedString: trimmed !== MASKED_SECRET_SENTINEL,
      }
    }
  }
  return EMPTY_SECRET_FIELD_STATE
}

function suggestVaultKeyName(hint: string | undefined, seed: string | undefined): string {
  const baseName = hint?.trim() || seed?.trim() || DEFAULT_SECRET_KEY_NAME
  const candidate = baseName
    .replace(NON_KEY_CHAR_PATTERN, '_')
    .replace(EDGE_UNDERSCORE_PATTERN, '')
    .toLowerCase()
  return candidate.length > 0 ? candidate.slice(0, MAX_SECRET_KEY_LENGTH) : DEFAULT_SECRET_KEY_NAME
}

function SecretStatusBadge(props: {
  readonly fieldState: ParsedSecretFieldState
  readonly isBoundKeyInVault: boolean
  readonly isLoadingKeys: boolean
}): JSX.Element {
  const { fieldState, isBoundKeyInVault, isLoadingKeys } = props
  if (fieldState.boundVaultKey !== null) {
    const isResolved = isBoundKeyInVault || isLoadingKeys
    return (
      <span
        title={fieldState.boundVaultKey}
        className={`${STATUS_BADGE_BASE_CLASS} ${
          isResolved ? STUDIO_TONE_CLASSES.ok : STUDIO_TONE_CLASSES.warn
        }`}
      >
        <LunarDiamondDot tone={isResolved ? 'ok' : 'warn'} sizePx={STATUS_DOT_SIZE_PX} />
        <span>已加密保存</span>
        {!isResolved ? <span className="text-[11px]">（密钥库未录入）</span> : null}
      </span>
    )
  }
  if (fieldState.boundEnvKey !== null) {
    return (
      <span
        title={fieldState.boundEnvKey}
        className={`${STATUS_BADGE_BASE_CLASS} ${STUDIO_TONE_CLASSES.info}`}
      >
        <LunarDiamondDot tone="accent" sizePx={STATUS_DOT_SIZE_PX} />
        <span>环境变量：{fieldState.boundEnvKey}</span>
      </span>
    )
  }
  if (fieldState.isMaskedPlaintext) {
    return (
      <span className={`${STATUS_BADGE_BASE_CLASS} ${STUDIO_TONE_CLASSES.ok}`}>
        <Lock className="w-3.5 h-3.5 shrink-0" />
        <span>已加密保存</span>
      </span>
    )
  }
  if (fieldState.isRawUnmaskedString) {
    return (
      <span className={`${STATUS_BADGE_BASE_CLASS} ${STUDIO_TONE_CLASSES.warn}`}>
        <Lock className="w-3.5 h-3.5 shrink-0" />
        <span>当前为明文，建议改用加密存储</span>
      </span>
    )
  }
  return (
    <span className={`${STATUS_BADGE_BASE_CLASS} ${STUDIO_TONE_CLASSES.muted}`}>
      <KeyRound className="w-3.5 h-3.5 shrink-0" />
      <span>尚未配置密钥</span>
    </span>
  )
}

function SecretWriteDrawer(props: {
  readonly availableKeys: readonly string[]
  readonly selectedWriteTarget: string
  readonly draftKeyName: string
  readonly draftSecretValue: string
  readonly placeholder?: string
  readonly errorMessage: string | null
  readonly isSaving: boolean
  readonly onWriteTargetChange: (nextTarget: string) => void
  readonly onDraftKeyNameChange: (nextKeyName: string) => void
  readonly onDraftSecretValueChange: (nextSecretValue: string) => void
  readonly onCancel: () => void
  readonly onSave: () => void
}): JSX.Element {
  const keySelectId = useId()
  const keyInputId = useId()
  const secretInputId = useId()

  return (
    <div className={DRAWER_PANEL_CLASS}>
      <div className="space-y-1.5">
        <label htmlFor={keySelectId} className="block space-y-1">
          <span className={DRAWER_FIELD_LABEL_CLASS}>密钥名称</span>
          <StudioSelect
            id={keySelectId}
            size="sm"
            aria-label="目标密钥名称"
            value={props.selectedWriteTarget}
            onChange={(event) => props.onWriteTargetChange(event.target.value)}
          >
            {props.availableKeys.map((vaultKey) => (
              <option key={vaultKey} value={vaultKey}>
                更新：{vaultKey}
              </option>
            ))}
            <option value={NEW_KEY_OPTION}>新建密钥…</option>
          </StudioSelect>
        </label>
        {props.selectedWriteTarget === NEW_KEY_OPTION ? (
          <StudioInput
            id={keyInputId}
            type="text"
            size="sm"
            isMono
            aria-label="新密钥名称"
            value={props.draftKeyName}
            onChange={(event) => props.onDraftKeyNameChange(event.target.value)}
            placeholder="例如 openai_api_key"
          />
        ) : null}
      </div>
      <label htmlFor={secretInputId} className="block space-y-1">
        <span className={DRAWER_FIELD_LABEL_CLASS}>密钥内容</span>
        <StudioInput
          id={secretInputId}
          type="password"
          size="sm"
          isMono
          autoComplete="new-password"
          value={props.draftSecretValue}
          onChange={(event) => props.onDraftSecretValueChange(event.target.value)}
          placeholder={props.placeholder ?? DEFAULT_SECRET_PLACEHOLDER}
        />
      </label>
      {props.errorMessage !== null ? (
        <p role="alert" className="text-xs text-[var(--studio-danger)]">
          {props.errorMessage}
        </p>
      ) : null}
      <div className="flex items-center justify-end gap-2">
        <StudioButton
          variant="secondary"
          size="sm"
          disabled={props.isSaving}
          onClick={props.onCancel}
        >
          取消
        </StudioButton>
        <StudioButton
          variant="primary"
          size="sm"
          icon={Check}
          isLoading={props.isSaving}
          onClick={props.onSave}
        >
          {props.isSaving ? '保存中...' : '存入密钥库并绑定'}
        </StudioButton>
      </div>
    </div>
  )
}

/**
 * Encrypted secret field widget allowing operators to pick an existing saved secret
 * or store a new secret into the encrypted vault without persisting plaintext in config.
 */
export function SecretVaultField(props: SecretVaultFieldProps): JSX.Element {
  const selectId = useId()
  const toast = useStudioToast()
  // Read QueryClient optionally so standalone unit tests without QueryClientProvider keep working.
  const queryClient = useContext(QueryClientContext)

  const fieldState = useMemo(() => parseSecretFieldState(props.value), [props.value])
  const boundKey = fieldState.boundVaultKey
  const hasAnyValue = hasConfiguredSecretValue(fieldState)

  const [availableKeys, setAvailableKeys] = useState<readonly string[]>([])
  const [isLoadingKeys, setIsLoadingKeys] = useState(false)
  const [isWritingNew, setIsWritingNew] = useState(false)
  const [selectedWriteTarget, setSelectedWriteTarget] = useState<string>(NEW_KEY_OPTION)
  const [draftKeyName, setDraftKeyName] = useState(() =>
    suggestVaultKeyName(props.secretKeyHint, props.fallbackKeySeed),
  )
  const [draftSecretValue, setDraftSecretValue] = useState('')
  const [isSaving, setIsSaving] = useState(false)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)

  const notifyFeedback = useCallback(
    (tone: 'success' | 'error', message: string): void => {
      toast({ tone, message })
      props.onNotify?.(message, tone)
    },
    [props.onNotify, toast],
  )

  const refreshKeys = useCallback(async () => {
    setIsLoadingKeys(true)
    try {
      const response = await props.rpcClient.call('secrets/listKeys', {})
      setAvailableKeys(response.keys)
    } catch (error: unknown) {
      notifyFeedback('error', extractErrorMessage(error, LOAD_KEYS_ERROR_FALLBACK))
    } finally {
      setIsLoadingKeys(false)
    }
  }, [notifyFeedback, props.rpcClient])

  useEffect(() => {
    void refreshKeys()
  }, [refreshKeys])

  const isBoundKeyInVault = boundKey !== null && availableKeys.includes(boundKey)

  const handleOpenCreateDrawer = (): void => {
    setErrorMessage(null)
    if (boundKey !== null && isBoundKeyInVault) {
      setSelectedWriteTarget(boundKey)
      setDraftKeyName(boundKey)
    } else {
      setSelectedWriteTarget(NEW_KEY_OPTION)
      setDraftKeyName(boundKey ?? suggestVaultKeyName(props.secretKeyHint, props.fallbackKeySeed))
    }
    setDraftSecretValue('')
    setIsWritingNew(true)
  }

  const handleCloseCreateDrawer = (): void => {
    setIsWritingNew(false)
    setDraftSecretValue('')
    setErrorMessage(null)
  }

  const handleSaveSecret = async (): Promise<void> => {
    const rawTargetKey = selectedWriteTarget === NEW_KEY_OPTION ? draftKeyName : selectedWriteTarget
    const normalizedKey = rawTargetKey.trim()
    if (!VALID_SECRET_KEY_PATTERN.test(normalizedKey)) {
      setErrorMessage(INVALID_KEY_ERROR_MESSAGE)
      return
    }
    if (draftSecretValue.length === 0) {
      setErrorMessage(EMPTY_SECRET_ERROR_MESSAGE)
      return
    }

    setIsSaving(true)
    setErrorMessage(null)
    try {
      await props.rpcClient.call('secrets/setKey', {
        key: normalizedKey,
        value: draftSecretValue,
      })
      invalidateStudioQueryKeys(queryClient, SECRET_MUTATION_INVALIDATE_KEYS)
      const secretReference = buildSecretReference(normalizedKey)
      props.onChange(secretReference)
      setDraftSecretValue('')
      setIsWritingNew(false)
      setAvailableKeys((previousKeys) =>
        previousKeys.includes(normalizedKey)
          ? previousKeys
          : [...previousKeys, normalizedKey].sort(),
      )
      notifyFeedback('success', `已加密保存密钥「${normalizedKey}」`)
    } catch (error: unknown) {
      const message = extractErrorMessage(error, SAVE_SECRET_ERROR_FALLBACK)
      setErrorMessage(message)
      notifyFeedback('error', message)
    } finally {
      setIsSaving(false)
    }
  }

  return (
    <div className="space-y-2" data-schema-widget="secret">
      <div className="flex flex-wrap items-center gap-2">
        <SecretStatusBadge
          fieldState={fieldState}
          isBoundKeyInVault={isBoundKeyInVault}
          isLoadingKeys={isLoadingKeys}
        />

        <StudioSelect
          id={selectId}
          size="md"
          aria-label="选择已有密钥库键名"
          disabled={props.isDisabled || isLoadingKeys}
          value={boundKey ?? ''}
          onChange={(event) => {
            const selectedKey = event.target.value
            props.onChange(selectedKey.length > 0 ? buildSecretReference(selectedKey) : undefined)
          }}
          wrapperClassName="w-auto min-w-[148px]"
          className="text-xs"
        >
          <option value="">{availableKeys.length > 0 ? '选择已有密钥...' : '暂无已存密钥'}</option>
          {availableKeys.map((vaultKey) => (
            <option key={vaultKey} value={vaultKey}>
              {vaultKey}
            </option>
          ))}
        </StudioSelect>

        {!props.isDisabled ? (
          <StudioButton
            variant="secondary"
            size="md"
            icon={Plus}
            className="text-xs"
            onClick={handleOpenCreateDrawer}
          >
            {hasAnyValue ? '更换' : '录入新密钥'}
          </StudioButton>
        ) : null}

        {!props.isDisabled && !props.isRequired && hasAnyValue ? (
          <StudioButton
            variant="danger-ghost"
            size="md"
            icon={X}
            title="清除密钥绑定"
            className="text-xs"
            onClick={() => props.onChange(undefined)}
          >
            清除
          </StudioButton>
        ) : null}
      </div>

      {isWritingNew ? (
        <SecretWriteDrawer
          availableKeys={availableKeys}
          selectedWriteTarget={selectedWriteTarget}
          draftKeyName={draftKeyName}
          draftSecretValue={draftSecretValue}
          placeholder={props.placeholder}
          errorMessage={errorMessage}
          isSaving={isSaving}
          onWriteTargetChange={setSelectedWriteTarget}
          onDraftKeyNameChange={setDraftKeyName}
          onDraftSecretValueChange={setDraftSecretValue}
          onCancel={handleCloseCreateDrawer}
          onSave={() => void handleSaveSecret()}
        />
      ) : null}
    </div>
  )
}
