import { Check, KeyRound, Lock, Plus, ShieldCheck, X } from 'lucide-react'
import { type JSX, useCallback, useEffect, useId, useMemo, useState } from 'react'
import type { ControlPlaneRpcClient } from '../../lib/rpc-client.ts'
import type { SchemaFormNotifyFn } from './schema-types.ts'

const SECRET_REF_PATTERN = /^\$\{secret:([a-zA-Z0-9._-]+)\}$/
const VALID_SECRET_KEY_PATTERN = /^[a-zA-Z0-9._-]{1,64}$/
const NON_KEY_CHAR_PATTERN = /[^a-zA-Z0-9._-]+/g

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

function parseSecretFieldState(value: unknown): ParsedSecretFieldState {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const record = value as Readonly<Record<string, unknown>>
    if (record.masked === true) {
      if (record.source === 'secret' && typeof record.ref === 'string') {
        return {
          boundVaultKey: record.ref,
          boundEnvKey: null,
          isMaskedPlaintext: false,
          isRawUnmaskedString: false,
        }
      }
      if (record.source === 'env' && typeof record.ref === 'string') {
        return {
          boundVaultKey: null,
          boundEnvKey: record.ref,
          isMaskedPlaintext: false,
          isRawUnmaskedString: false,
        }
      }
      return {
        boundVaultKey: null,
        boundEnvKey: null,
        isMaskedPlaintext: true,
        isRawUnmaskedString: false,
      }
    }
  }
  if (typeof value === 'string') {
    const trimmed = value.trim()
    const match = SECRET_REF_PATTERN.exec(trimmed)
    if (match?.[1]) {
      return {
        boundVaultKey: match[1],
        boundEnvKey: null,
        isMaskedPlaintext: false,
        isRawUnmaskedString: false,
      }
    }
    if (trimmed.length > 0) {
      return {
        boundVaultKey: null,
        boundEnvKey: null,
        isMaskedPlaintext: trimmed === '***',
        isRawUnmaskedString: trimmed !== '***',
      }
    }
  }
  return {
    boundVaultKey: null,
    boundEnvKey: null,
    isMaskedPlaintext: false,
    isRawUnmaskedString: false,
  }
}

function suggestVaultKeyName(hint: string | undefined, seed: string | undefined): string {
  const candidate = (hint && hint.trim().length > 0 ? hint : (seed ?? 'api_key'))
    .trim()
    .replace(NON_KEY_CHAR_PATTERN, '_')
    .replace(/^_+|_+$/g, '')
    .toLowerCase()
  return candidate.length > 0 ? candidate.slice(0, 64) : 'api_key'
}

/**
 * First-class Vault secret field widget.
 *
 * Operators select an existing key from `data/secrets.json` or write a new secret straight
 * into the encrypted Vault via `secrets/setKey` — only storing a safe secret reference inside
 * `elysia.config.json` with zero plaintext credential persistence.
 */
export function SecretVaultField(props: SecretVaultFieldProps): JSX.Element {
  const selectId = useId()
  const keyInputId = useId()
  const secretInputId = useId()

  const fieldState = useMemo(() => parseSecretFieldState(props.value), [props.value])
  const boundKey = fieldState.boundVaultKey
  const hasAnyValue =
    boundKey !== null ||
    fieldState.boundEnvKey !== null ||
    fieldState.isMaskedPlaintext ||
    fieldState.isRawUnmaskedString

  const [availableKeys, setAvailableKeys] = useState<readonly string[]>([])
  const [isLoadingKeys, setIsLoadingKeys] = useState(false)
  const [isWritingNew, setIsWritingNew] = useState(false)
  const [draftKeyName, setDraftKeyName] = useState(() =>
    suggestVaultKeyName(props.secretKeyHint, props.fallbackKeySeed),
  )
  const [draftSecretValue, setDraftSecretValue] = useState('')
  const [isSaving, setIsSaving] = useState(false)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)

  const refreshKeys = useCallback(async () => {
    setIsLoadingKeys(true)
    try {
      const response = await props.rpcClient.call('secrets/listKeys', {})
      setAvailableKeys(response.keys)
    } catch {
      // Keep current list on transient observer/network failure.
    } finally {
      setIsLoadingKeys(false)
    }
  }, [props.rpcClient])

  useEffect(() => {
    void refreshKeys()
  }, [refreshKeys])

  const isBoundKeyInVault = boundKey !== null && availableKeys.includes(boundKey)

  const handleOpenCreateDrawer = (): void => {
    setErrorMessage(null)
    setDraftKeyName(boundKey ?? suggestVaultKeyName(props.secretKeyHint, props.fallbackKeySeed))
    setDraftSecretValue('')
    setIsWritingNew(true)
  }

  const handleSaveSecret = async (): Promise<void> => {
    const normalizedKey = draftKeyName.trim()
    if (!VALID_SECRET_KEY_PATTERN.test(normalizedKey)) {
      setErrorMessage('密钥名仅支持字母、数字、点、下划线与连字符（1~64 位）')
      return
    }
    if (draftSecretValue.length === 0) {
      setErrorMessage('请输入要存入密钥库的真实密钥值')
      return
    }

    setIsSaving(true)
    setErrorMessage(null)
    try {
      await props.rpcClient.call('secrets/setKey', {
        key: normalizedKey,
        value: draftSecretValue,
      })
      const refValue = buildSecretReference(normalizedKey)
      props.onChange(refValue)
      setDraftSecretValue('')
      setIsWritingNew(false)
      setAvailableKeys((prev) =>
        prev.includes(normalizedKey) ? prev : [...prev, normalizedKey].sort(),
      )
      props.onNotify?.(`密钥已安全写入密钥库，并绑定引用 ${refValue}`, 'success')
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : '写入密钥库失败'
      setErrorMessage(msg)
      props.onNotify?.(msg, 'error')
    } finally {
      setIsSaving(false)
    }
  }

  return (
    <div className="space-y-2" data-schema-widget="secret">
      <div className="flex flex-wrap items-center gap-2">
        {boundKey !== null ? (
          <span
            className={`inline-flex items-center gap-1.5 px-2.5 py-1 text-xs rounded border studio-mono ${
              isBoundKeyInVault || isLoadingKeys
                ? 'border-[var(--studio-ok-border)] bg-[var(--studio-ok-soft)] text-[var(--studio-ok)]'
                : 'border-[var(--studio-warn-border)] bg-[var(--studio-warn-soft)] text-[var(--studio-warn)]'
            }`}
          >
            <ShieldCheck className="w-3.5 h-3.5 shrink-0" />
            <span>{buildSecretReference(boundKey)}</span>
            {!isLoadingKeys && !isBoundKeyInVault ? (
              <span className="font-sans text-[11px]">（密钥库未录入）</span>
            ) : null}
          </span>
        ) : fieldState.boundEnvKey !== null ? (
          <span className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs rounded border border-[var(--studio-info-border)] bg-[var(--studio-info-soft)] text-[var(--studio-info)] studio-mono">
            <ShieldCheck className="w-3.5 h-3.5 shrink-0" />
            <span>{`\${env:${fieldState.boundEnvKey}}`}</span>
          </span>
        ) : fieldState.isMaskedPlaintext ? (
          <span className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs rounded border border-[var(--studio-ok-border)] bg-[var(--studio-ok-soft)] text-[var(--studio-ok)]">
            <Lock className="w-3.5 h-3.5 shrink-0" />
            <span>已配置内联密钥（已掩码保护）</span>
          </span>
        ) : fieldState.isRawUnmaskedString ? (
          <span className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs rounded border border-[var(--studio-warn-border)] bg-[var(--studio-warn-soft)] text-[var(--studio-warn)]">
            <Lock className="w-3.5 h-3.5 shrink-0" />
            <span>当前为明文值，建议改为密钥库引用</span>
          </span>
        ) : (
          <span className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs rounded border border-[var(--studio-hairline)] bg-[var(--studio-surface-subtle)] text-[var(--studio-ink-muted)]">
            <KeyRound className="w-3.5 h-3.5 shrink-0" />
            <span>尚未绑定密钥</span>
          </span>
        )}

        <select
          id={selectId}
          aria-label="选择已有密钥库键名"
          disabled={props.isDisabled || isLoadingKeys}
          value={boundKey ?? ''}
          onChange={(event) => {
            const selected = event.target.value
            props.onChange(selected.length > 0 ? buildSecretReference(selected) : undefined)
          }}
          className="h-8 px-2.5 text-xs rounded border border-[var(--studio-hairline)] bg-[var(--studio-surface)] text-[var(--studio-ink-primary)] focus:outline-none focus:border-[var(--studio-accent)] disabled:opacity-50"
        >
          <option value="">
            {availableKeys.length > 0 ? '选择已有密钥...' : '密钥库暂无条目'}
          </option>
          {availableKeys.map((key) => (
            <option key={key} value={key}>
              {key}
            </option>
          ))}
        </select>

        {!props.isDisabled ? (
          <button
            type="button"
            onClick={handleOpenCreateDrawer}
            className="inline-flex items-center gap-1 h-8 px-2.5 text-xs font-medium rounded border border-[var(--studio-hairline-strong)] bg-[var(--studio-surface)] text-[var(--studio-ink-primary)] hover:bg-[var(--studio-surface-hover)] cursor-pointer"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>{boundKey ? '更新密钥值' : '录入新密钥'}</span>
          </button>
        ) : null}

        {!props.isDisabled && !props.isRequired && hasAnyValue ? (
          <button
            type="button"
            onClick={() => props.onChange(undefined)}
            className="inline-flex items-center gap-1 h-8 px-2 text-xs rounded text-[var(--studio-ink-muted)] hover:text-[var(--studio-danger)] hover:bg-[var(--studio-danger-soft)] cursor-pointer"
            title="清除密钥绑定"
          >
            <X className="w-3.5 h-3.5" />
            <span>清除</span>
          </button>
        ) : null}
      </div>

      {isWritingNew ? (
        <div className="p-3 rounded border border-[var(--studio-accent)] bg-[var(--studio-surface-subtle)] space-y-2.5">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
            <label htmlFor={keyInputId} className="block space-y-1">
              <span className="text-[11px] font-medium text-[var(--studio-ink-secondary)]">
                密钥库键名（Vault Key）
              </span>
              <input
                id={keyInputId}
                type="text"
                value={draftKeyName}
                onChange={(event) => setDraftKeyName(event.target.value)}
                placeholder="例如 openai_api_key"
                className="w-full h-8 px-2.5 text-xs studio-mono rounded border border-[var(--studio-hairline)] bg-[var(--studio-surface)] text-[var(--studio-ink-primary)] focus:outline-none focus:border-[var(--studio-accent)]"
              />
            </label>
            <label htmlFor={secretInputId} className="block space-y-1">
              <span className="text-[11px] font-medium text-[var(--studio-ink-secondary)]">
                密钥明文（仅写入本地加密密钥库，不落盘配置文件）
              </span>
              <input
                id={secretInputId}
                type="password"
                autoComplete="new-password"
                value={draftSecretValue}
                onChange={(event) => setDraftSecretValue(event.target.value)}
                placeholder={props.placeholder ?? 'sk-...'}
                className="w-full h-8 px-2.5 text-xs studio-mono rounded border border-[var(--studio-hairline)] bg-[var(--studio-surface)] text-[var(--studio-ink-primary)] focus:outline-none focus:border-[var(--studio-accent)]"
              />
            </label>
          </div>
          {errorMessage !== null ? (
            <p className="text-xs text-[var(--studio-danger)]">{errorMessage}</p>
          ) : null}
          <div className="flex items-center justify-end gap-2">
            <button
              type="button"
              disabled={isSaving}
              onClick={() => {
                setIsWritingNew(false)
                setDraftSecretValue('')
                setErrorMessage(null)
              }}
              className="h-7 px-2.5 text-xs rounded border border-[var(--studio-hairline)] bg-[var(--studio-surface)] text-[var(--studio-ink-secondary)] hover:bg-[var(--studio-surface-hover)] cursor-pointer"
            >
              取消
            </button>
            <button
              type="button"
              disabled={isSaving}
              onClick={() => void handleSaveSecret()}
              className="inline-flex items-center gap-1 h-7 px-3 text-xs font-medium rounded bg-[var(--studio-accent)] text-white hover:opacity-90 disabled:opacity-50 cursor-pointer"
            >
              <Check className="w-3.5 h-3.5" />
              <span>{isSaving ? '写入中...' : '存入密钥库并绑定'}</span>
            </button>
          </div>
        </div>
      ) : null}
    </div>
  )
}
